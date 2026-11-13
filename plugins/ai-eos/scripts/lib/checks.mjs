// Quality-gate check catalog, execution and evidence.
// PASS/FAIL come only from a real command's exit code; logs are redacted and hashed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { activePolicy, park } from './autopilot.mjs';
import { attributionOf, classifyFailure, concurrentCanExplain, concurrentStreak } from './attribution.mjs';
import { loadConfig } from './config.mjs';
import { appendEvent } from './events.mjs';
import { failureSignature } from './failsig.mjs';
import { treeFingerprint } from './fingerprint.mjs';
import { diffSnapshots, treeSnapshot } from './integration.mjs';
import { recordCheckTouches } from './touched.mjs';
import { loadLocks } from './locks.mjs';
import { atomicWrite, atomicWriteJson, ensureDir, listFiles, nowIso, readJson, sha256File, withLock } from './io.mjs';
import { table, writeSection } from './markers.mjs';
import { matchAny } from './glob.mjs';
import { aieosScript, relToRoot, toPosix, workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';
import { refreshProgress } from './progress.mjs';
import { validateWith } from './schema.mjs';
import { redact } from './secrets.mjs';
import { loadState, taskState } from './state.mjs';

export const VERDICTS = ['PASS', 'FAIL', 'BLOCKED', 'SKIPPED', 'NOT APPLICABLE'];
export const RECORDABLE = ['BLOCKED', 'SKIPPED', 'NOT APPLICABLE'];
const DEFAULT_TIMEOUT_S = 600;

/** Merge config.checks and task validation entries into one catalog keyed by check_id. */
export function buildCatalog(root) {
  const { config } = loadConfig(root);
  const { plan } = loadPlan(root);
  const catalog = new Map();
  const add = (entry, source) => {
    const existing = catalog.get(entry.check_id);
    if (!existing) {
      catalog.set(entry.check_id, { ...entry, paths: entry.paths ? [...new Set(entry.paths)].sort() : undefined, sources: [source] });
      return;
    }
    existing.mandatory = existing.mandatory || entry.mandatory;
    existing.serial = existing.serial || entry.serial;
    existing.requirement_ids = [...new Set([...existing.requirement_ids, ...entry.requirement_ids])];
    existing.task_ids = [...new Set([...existing.task_ids, ...entry.task_ids])];
    // Impact: the union of every source's covered paths; the first scoped_command declared wins.
    if (entry.paths) existing.paths = [...new Set([...(existing.paths || []), ...entry.paths])].sort();
    if (!existing.scoped_command && entry.scoped_command) existing.scoped_command = entry.scoped_command;
    existing.sources.push(source);
  };
  for (const c of config.checks || []) {
    add({
      check_id: c.check_id, name: c.name, command: c.command, category: c.category,
      mandatory: Boolean(c.mandatory), requirement_ids: c.requirement_ids || [], task_ids: [],
      timeout_s: c.timeout_s || DEFAULT_TIMEOUT_S, serial: Boolean(c.serial),
      paths: impactPaths(c.paths), scoped_command: c.scoped_command || undefined,
    }, 'config');
  }
  for (const t of plan?.tasks || []) {
    for (const v of t.validation || []) {
      add({
        check_id: v.check_id, name: v.name, command: v.command, category: v.category,
        mandatory: true, requirement_ids: t.requirement_ids || [], task_ids: [t.task_id],
        timeout_s: v.timeout_s || DEFAULT_TIMEOUT_S, serial: Boolean(v.serial),
        paths: impactPaths(v.paths), scoped_command: v.scoped_command || undefined,
      }, t.task_id);
    }
  }
  for (const c of catalog.values()) {
    if (!c.paths) delete c.paths;
    if (!c.scoped_command) delete c.scoped_command;
  }
  return catalog;
}

function impactPaths(paths) {
  const list = (paths || []).map((p) => String(p).trim()).filter(Boolean);
  return list.length ? list : undefined;
}

/** `impact.enabled` (default true): path-scoped freshness and scoped runs. false = strict full-tree freshness. */
export function impactEnabled(root) {
  return loadConfig(root).config?.impact?.enabled !== false;
}

/** Scoped evidence (`check run --files`) only ever counts for `task done`. */
export const isScoped = (e) => Boolean(e?.scope);

/**
 * The evidence integration decisions (`--if-stale` reuse, `gate --complete`) look at per check: the latest full run,
 * unless a later scoped run did not PASS (a failure is never hidden behind an older PASS).
 */
export function latestForIntegration(evidence) {
  const latest = new Map();
  for (const e of evidence) {
    if (!isScoped(e) || e.verdict !== 'PASS') latest.set(e.check_id, e);
  }
  return latest;
}

/**
 * Freshness judge for PASS evidence, shared by `--if-stale`, `task done` and the gate. Returns how it is fresh:
 * 'full' (the full tree fingerprint matches), 'paths' (impact on, the check declares `paths`, the evidence recorded a
 * paths_fingerprint for the same path set and it still matches) or null (stale). `ctx` caches fingerprints:
 * { fingerprint, impact, cache: Map, fullOnly }. With `fullOnly` only the full-tree match counts (the completion and
 * release gates): a check's own `paths` can never vouch for the rest of the tree there.
 */
export function freshness(root, check, e, ctx = {}) {
  if (!e?.tree_fingerprint) return null;
  ctx.fingerprint ??= treeFingerprint(root);
  if (e.tree_fingerprint === ctx.fingerprint) return 'full';
  if (ctx.fullOnly) return null;
  ctx.impact ??= impactEnabled(root);
  if (!ctx.impact || !check?.paths?.length || !e.paths_fingerprint || !Array.isArray(e.paths)) return null;
  if (JSON.stringify([...e.paths].sort()) !== JSON.stringify(check.paths)) return null;
  ctx.cache ??= new Map();
  const key = JSON.stringify(check.paths);
  if (!ctx.cache.has(key)) ctx.cache.set(key, treeFingerprint(root, { include: check.paths }));
  return ctx.cache.get(key) === e.paths_fingerprint ? 'paths' : null;
}

/** Do changed files touch a check? A check without `paths` is affected by everything. */
export function checkAffected(check, changedFiles) {
  if (!check.paths?.length || changedFiles === null) return true;
  return changedFiles.some((f) => matchAny(f, check.paths, { anchored: true }));
}

// Characters a file argument may carry: it is wrapped in double quotes, which is safe for POSIX sh, cmd.exe and
// PowerShell only when none of " $ ` \ % ! or control characters occur.
// eslint-disable-next-line no-control-regex -- control characters are the point of this pattern
const UNSAFE_FILE = /["$`\\%!\r\n\t\0\x01-\x1f\x7f]/;

/**
 * Validate `--files` for a scoped run: relative, inside the project root, no characters the shells cannot quote.
 * Returns the normalized POSIX paths; throws with a message on the first bad one.
 */
export function normalizeScopeFiles(root, files) {
  const out = [];
  for (const raw of files) {
    const f = toPosix(String(raw).trim());
    if (!f) continue;
    if (UNSAFE_FILE.test(f)) throw new Error(`--files: "${f}" contains characters that cannot be quoted safely for every shell`);
    if (path.isAbsolute(f) || /^[A-Za-z]:/.test(f) || f.startsWith('/')) throw new Error(`--files: "${f}" must be relative to the project root`);
    if (f.startsWith('-')) throw new Error(`--files: "${f}" must not start with "-"`);
    const rel = path.posix.normalize(f.replace(/^\.\//, ''));
    if (rel === '.' || rel === '..' || rel.startsWith('../') || rel.split('/').includes('..')) {
      throw new Error(`--files: "${f}" is outside the project root`);
    }
    if (relToRoot(rel, root) === null) throw new Error(`--files: "${f}" is outside the project root`);
    out.push(rel.replace(/\/$/, ''));
  }
  if (!out.length) throw new Error('--files needs at least one file');
  return [...new Set(out)];
}

/** Substitute quoted files into a scoped command's {files} placeholder. */
export function scopedCommandFor(check, files) {
  const quoted = files.map((f) => `"${f}"`).join(' ');
  return String(check.scoped_command).split('{files}').join(quoted);
}

/** Does a scoped run's file list cover a file (exact path, or a listed directory containing it)? */
export function scopeCovers(scopeFiles, file) {
  return scopeFiles.some((s) => s === file || file.startsWith(`${s.replace(/\/$/, '')}/`));
}

// Parsed evidence records by file, reused while the file's size, mtime and inode are unchanged (stat is far cheaper
// than reading and parsing every EV file on every call). A file that differs in any of the three is re-read.
const evidenceCache = new Map();

export function listEvidence(root) {
  const ws = workspace(root);
  const files = listFiles(ws.evidence)
    .filter((f) => /^EV-\d{4,}\.json$/.test(f))
    .sort((a, b) => Number(a.slice(3, -5)) - Number(b.slice(3, -5)));
  const out = [];
  for (const f of files) {
    const p = `${ws.evidence}/${f}`;
    let st;
    try { st = fs.statSync(p); } catch { evidenceCache.delete(p); continue; }
    const key = `${st.size}:${st.mtimeMs}:${st.ino}`;
    let hit = evidenceCache.get(p);
    if (!hit || hit.key !== key) {
      hit = { key, record: readJson(p) };
      evidenceCache.set(p, hit);
    }
    if (hit.record) out.push(hit.record);
  }
  return out;
}

/** The marker `recordHumanWaiver` writes; `check record` can never produce it. */
export const WAIVER_SOURCE = 'UserPromptExpansion';

/** Is this a human waiver of a category (written only through the developer's /ai-eos:decide)? */
export function isHumanWaiver(e) {
  return e?.verdict === 'NOT APPLICABLE' && e.recorded_by === 'aieos human waiver' && e.waived_by?.source === WAIVER_SOURCE
    && typeof e.waived_by.approver === 'string' && e.waived_by.approver.length > 0;
}

/**
 * Why a PASS record cannot be trusted as evidence, or null when it can. A PASS counts only when `aieos check run`
 * wrote it, it carries the tree fingerprint it was taken against and, when its log is on disk, the log still hashes
 * to the recorded sha256 (logs are git-ignored, so a missing log is tolerated; a modified one is not).
 */
export function evidenceProblem(root, e) {
  if (e.recorded_by !== 'aieos check run') return `it was not recorded by \`aieos check run\` (recorded_by: ${e.recorded_by})`;
  if (!e.tree_fingerprint) return 'it has no tree fingerprint';
  if (e.log_path && e.log_sha256) {
    const logPath = path.join(root, e.log_path);
    if (fs.existsSync(logPath)) {
      let actual = null;
      try { actual = sha256File(logPath); } catch { /* unreadable counts as a mismatch */ }
      if (actual !== e.log_sha256) return `its log ${e.log_path} does not match the recorded sha256 (modified after the run)`;
    }
  }
  return null;
}

export function latestByCheck(evidence) {
  const latest = new Map();
  for (const e of evidence) latest.set(e.check_id, e);
  return latest;
}

function reserveEvidenceId(root) {
  const ws = workspace(root);
  ensureDir(ws.evidence);
  return withLock(`${ws.evidence}/.sequence.lock`, () => {
    const ids = listFiles(ws.evidence)
      .map((f) => /^EV-(\d{4,})\.(json|reserved)$/.exec(f))
      .filter(Boolean)
      .map((m) => Number(m[1]));
    const next = (ids.length ? Math.max(...ids) : 0) + 1;
    const id = `EV-${String(next).padStart(4, '0')}`;
    fs.writeFileSync(`${ws.evidence}/${id}.reserved`, nowIso());
    return id;
  });
}

function writeEvidence(root, record) {
  const errors = validateWith('evidence', record);
  if (errors.length) throw new Error(`Refusing to write invalid evidence ${record.evidence_id}: ${errors.join('; ')}`);
  const ws = workspace(root);
  atomicWriteJson(`${ws.evidence}/${record.evidence_id}.json`, record);
  try { fs.unlinkSync(`${ws.evidence}/${record.evidence_id}.reserved`); } catch { /* already gone */ }
}

// Variables that change how test runners behave when inherited from a parent process.
// NODE_TEST_CONTEXT makes `node --test` skip every file and exit 0: a silent false PASS.
const LEAKY_ENV = ['NODE_TEST_CONTEXT', 'JEST_WORKER_ID', 'VITEST', 'VITEST_WORKER_ID', 'PYTEST_CURRENT_TEST', 'CLAUDE_PROJECT_DIR', 'CLAUDE_PLUGIN_ROOT', 'AIEOS_SKIP_RENDER'];

/**
 * Built-in checks are written as "aieos <args>" in shared config so they work on every
 * developer's machine; expand to this installation's CLI at run time.
 */
export function expandCommand(command) {
  return String(command).replace(/^aieos(?=\s|$)/, `node "${aieosScript()}"`);
}

export function checkEnv(base = process.env) {
  const env = { ...base, CI: base.CI || '1', NO_COLOR: '1', FORCE_COLOR: '0' };
  for (const key of LEAKY_ENV) delete env[key];
  // Python reuses __pycache__ bytecode when a source keeps its size and whole-second mtime, so an edit made in the
  // same second can run stale code (a false verdict). An empty per-run cache prefix forces compiling from source.
  env.PYTHONPYCACHEPREFIX = path.join(os.tmpdir(), `aieos-nopyc-${process.pid}-${Date.now()}`);
  env.PYTHONDONTWRITEBYTECODE = '1';
  return env;
}

/** Pick a POSIX shell when available so check commands behave the same on every OS. */
let cachedShell;
export function resolveShell(env = process.env) {
  if (cachedShell !== undefined) return cachedShell;
  if (process.platform !== 'win32') return (cachedShell = fs.existsSync('/bin/bash') ? '/bin/bash' : true);
  const candidates = [env.CLAUDE_CODE_GIT_BASH_PATH, env.SHELL && /^[A-Za-z]:.*bash(\.exe)?$/i.test(env.SHELL) ? env.SHELL : null];
  // Git for Windows layout: <root>/mingw64/libexec/git-core -> <root>/bin/bash.exe (covers per-user and Scoop installs).
  const exec = spawnSync('git', ['--exec-path'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (exec.status === 0) {
    const root = path.resolve(exec.stdout.trim(), '..', '..', '..');
    candidates.push(path.join(root, 'bin', 'bash.exe'), path.join(root, 'usr', 'bin', 'bash.exe'));
  }
  candidates.push('C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe');
  for (const c of candidates.filter(Boolean)) {
    // Never pick System32\bash.exe (the WSL launcher): it would run checks in another OS.
    if (fs.existsSync(c) && !/\\system32\\/i.test(c)) return (cachedShell = c);
  }
  return (cachedShell = true);
}

const SUMMARY_PATTERNS = [
  /^#\s*(?:tests|pass|fail)\s+\d+.*$/gim, // node:test TAP
  /^ℹ\s*(?:tests|pass|fail)\s+\d+.*$/gim, // node:test spec reporter
  /^Tests:\s+.*$/gim, // jest / vitest
  /^\s*Test Files\s+.*$/gim, // vitest
  /^=+\s*.*\b(?:passed|failed|error)\b.*=+$/gim, // pytest
  /^Ran \d+ tests? in .*$/gim, // unittest
  /^(?:OK|FAILED)(?: \(.*\))?$/gm, // unittest
  /^Tests run: \d+, Failures: \d+.*$/gim, // maven surefire
  /^(?:Passed|Failed)!\s+-\s+Failed:.*$/gim, // dotnet test
  /^(?:ok|FAIL)\s+\S+\s+[\d.]+s$/gm, // go test
];

export function summarize(output, exitCode, timedOut) {
  const found = [];
  for (const re of SUMMARY_PATTERNS) {
    for (const m of String(output).matchAll(re)) found.push(m[0].trim());
  }
  const status = timedOut ? 'timed out' : `exit code ${exitCode}`;
  if (found.length) return `${status}; ${[...new Set(found)].slice(-6).join(' · ')}`.slice(0, 600);
  const last = String(output).trim().split(/\r?\n/).filter((l) => l.trim()).slice(-2).join(' · ');
  return `${status}${last ? `; ${last}` : ''}`.slice(0, 600);
}

function tail(text, lines = 40, chars = 4000) {
  const t = String(text).trim().split(/\r?\n/).slice(-lines).join('\n');
  return t.length > chars ? t.slice(-chars) : t;
}

/**
 * Execute a catalog check and record evidence. Never throws for command failures;
 * a failing command is a FAIL verdict. Returns the evidence record.
 */
export function runCheck(root, checkId, opts = {}) {
  const first = executeCheck(root, checkId, opts);
  // A flaky result (same tree, a different failure) gets exactly one free retry, recorded as its own evidence with
  // flaky_retry set. The first result stays on record as flaky and counts as no attempt; the retry decides: a PASS
  // passes, a second failure on the same tree is real (classifyFailure never labels a retry flaky).
  if (first.attribution === 'flaky') return executeCheck(root, checkId, { ...opts, retry: first.evidence_id });
  return first;
}

/** Run one check command, classify a non-PASS and record the evidence. `retry` is the evidence id a free retry repeats. */
function executeCheck(root, checkId, { recoveryId = null, attempt = null, fingerprint, locks, files = null, ignoreBaseline = false, scopeExtra = null, retry = null } = {}) {
  const catalog = buildCatalog(root);
  const check = catalog.get(checkId);
  if (!check) throw new Error(`Unknown check ${checkId}. Define it in ai-eos.config.json "checks" or a task's "validation".`);
  // Scoped run (`--files`): the check's scoped_command with the quoted files substituted for {files}.
  let scopeFiles = null;
  if (files) {
    if (!check.scoped_command) throw new Error(`${checkId} has no scoped_command; run it without --files`);
    scopeFiles = normalizeScopeFiles(root, files);
  }
  const command = scopeFiles ? scopedCommandFor(check, scopeFiles) : check.command;
  const ws = workspace(root);
  // Tasks still running (holding a lock) when the run starts: their owned files may be half-edited.
  const concurrency = concurrentSnapshot(root, locks);
  // Fingerprint the code under test before running: artifacts the run creates must not matter.
  const testedFingerprint = fingerprint ?? treeFingerprint(root);
  const scopedFingerprint = concurrency.tasks.length ? treeFingerprint(root, { exclude: concurrency.owned }) : null;
  const pathsFingerprint = check.paths?.length ? treeFingerprint(root, { include: check.paths }) : null;
  const treeBefore = treeSnapshot(root);
  const evidenceId = reserveEvidenceId(root);
  const startedAt = nowIso();
  const t0 = Date.now();
  const shell = resolveShell();
  const result = spawnSync(expandCommand(command), {
    cwd: root,
    shell,
    encoding: 'utf8',
    timeout: (check.timeout_s || DEFAULT_TIMEOUT_S) * 1000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: checkEnv(),
  });
  const durationMs = Date.now() - t0;
  // Files the command itself changed (formatter, codegen, lockfile): attributed to the check, not left unreported.
  const mutated = diffSnapshots(treeBefore, treeSnapshot(root)).filter((f) => !f.startsWith('engineering/'));
  const finishedAt = nowIso();
  const timedOut = Boolean(result.error && result.error.code === 'ETIMEDOUT') || result.signal === 'SIGTERM';
  const spawnFailed = Boolean(result.error) && !timedOut;
  const stdout = redact(result.stdout || '');
  const stderr = redact(result.stderr || '');
  const exitCode = typeof result.status === 'number' ? result.status : null;

  let verdict;
  if (spawnFailed) verdict = 'BLOCKED';
  else if (timedOut) verdict = 'FAIL';
  else verdict = exitCode === 0 ? 'PASS' : 'FAIL';

  const combined = `${stdout}\n${stderr}`;
  // The tests a failing run names; a PASS carries an empty signature.
  const signature = verdict === 'PASS' ? null : failureSignature(spawnFailed ? result.error.message : combined, { command });
  // Known failures (a baseline recorded by `aieos check baseline`): a FAIL whose named tests are all in the baseline only
  // predates the workflow. It stays a FAIL, so no gate and no task verification accepts it; it opens no recovery item.
  const baseline = ignoreBaseline ? null : baselineOf(root, checkId);
  let known = null;
  let newFailures = null;
  if (baseline && signature && verdict === 'FAIL' && !timedOut && signature.tests.length) {
    known = signature.tests.filter((t) => baseline.failing_tests.includes(t));
    newFailures = signature.tests.filter((t) => !baseline.failing_tests.includes(t));
  }

  const logPath = `${ws.logs}/${evidenceId}.log`;
  ensureDir(ws.logs);
  const header = [
    `# AI-EOS evidence ${evidenceId}`,
    `check: ${check.check_id} (${check.name})`,
    `command: ${command}`,
    `cwd: ${root}`,
    `shell: ${shell === true ? 'default' : shell}`,
    `started: ${startedAt}`,
    `finished: ${finishedAt} (${durationMs} ms)`,
    `exit_code: ${exitCode}${timedOut ? ' (timed out)' : ''}${spawnFailed ? ` (spawn error: ${result.error.message})` : ''}`,
    `verdict: ${verdict}`,
    '',
    '## stdout',
    stdout,
    '',
    '## stderr',
    stderr,
    '',
  ].join('\n');
  atomicWrite(logPath, header);

  const record = {
    evidence_id: evidenceId,
    check_id: check.check_id,
    name: check.name,
    category: check.category,
    requirement_ids: check.requirement_ids,
    task_ids: check.task_ids,
    command,
    cwd: '.',
    verdict,
    exit_code: exitCode,
    timed_out: timedOut,
    actual_result: spawnFailed ? `could not start: ${result.error.message}` : summarize(combined, exitCode, timedOut),
    failure_details: verdict === 'PASS' ? null : tail(spawnFailed ? result.error.message : combined) || `exit code ${exitCode}`,
    log_path: `engineering/.ai-eos/evidence/logs/${evidenceId}.log`,
    log_sha256: sha256File(logPath),
    started_at: startedAt,
    finished_at: finishedAt,
    duration_ms: durationMs,
    recorded_by: 'aieos check run',
    recovery_id: recoveryId,
    attempt,
    tree_fingerprint: testedFingerprint,
    concurrent_tasks: concurrency.tasks,
    failure_signature: signature
      ? { tests: signature.tests, files: signature.files, hash: signature.hash }
      : { tests: [], files: [], hash: null },
  };
  if (known) {
    record.baseline = { evidence_id: baseline.evidence_id, recorded_at: baseline.recorded_at };
    record.known_failures = known;
    record.new_failures = newFailures;
    record.actual_result = newFailures.length
      ? `${record.actual_result} · new failures: ${newFailures.length} (baseline ${baseline.evidence_id})`
      : `${record.actual_result} · only known failures: ${known.length} (baseline ${baseline.evidence_id}); still FAIL`;
  }
  if (pathsFingerprint) {
    record.paths = check.paths;
    record.paths_fingerprint = pathsFingerprint;
  }
  if (mutated.length) {
    record.tree_mutated = mutated.slice(0, 200);
    // Tasks still running own their files: their own hook records explain those, so only the rest is the check's.
    const own = concurrency.owned || [];
    try { recordCheckTouches(root, mutated.filter((f) => !(own.length && matchAny(f, own, { anchored: true }))), { checkId: check.check_id }); } catch { /* attribution is best effort */ }
  }
  // scopeExtra: how `check run --for-task` mapped the files (coverage, covers, mapped_by); recorded with the scope.
  if (scopeFiles) record.scope = { files: scopeFiles, ...(scopeExtra || {}) };
  if (scopedFingerprint) {
    record.scoped_fingerprint = scopedFingerprint;
    record.excluded_owned = concurrency.owned;
  }
  // Attribution: a non-PASS is real, concurrent (running tasks may explain it), environmental or flaky. Only a real
  // failure counts as a recovery attempt and may open a recovery item; the verdict itself is never changed. Wave mode
  // (1.5.0) never tolerates a failure taken while tasks run. A check that declares `paths` can only be disturbed by
  // running tasks whose owned files overlap them: any other failure is real.
  if (verdict !== 'PASS') {
    const planTasks = loadPlan(root).plan?.tasks || [];
    const states = loadState(root);
    const c = classifyFailure({
      check,
      exec: { spawnFailed, output: combined },
      signature: signature?.hash ?? null,
      running: concurrency,
      owners: (file) => planTasks.filter((t) => matchAny(file, t.files_owned || [], ANCHORED)).map((t) => t.task_id),
      stateOf: (taskId) => taskState(states, taskId),
      tree: testedFingerprint,
      scopedFor: (exclude) => treeFingerprint(root, { exclude }),
      previous: latestRun(listEvidence(root), check.check_id),
      rolling: verificationMode(root) === 'rolling',
      retry: Boolean(retry),
    });
    record.attribution = c.attribution;
    record.attribution_reason = c.reason;
    if (c.attributed_tasks?.length) record.attributed_tasks = c.attributed_tasks;
    if (c.attribution === 'concurrent') record.concurrent = true;
    if (c.attribution !== 'real') record.attempt = null;
  }
  if (retry) {
    record.flaky_retry = true;
    record.retry_of = retry;
  }
  writeEvidence(root, record);
  if (process.env.AIEOS_SKIP_RENDER !== '1') renderChecks(root); // run-many renders once after its batch
  updateDispatchHold(root, record);
  parkEnvironment(root, check, record);
  checkEvent(root, record);
  return record;
}

/**
 * The `baseline` recorded for a configured check ({ evidence_id, failing_tests[], recorded_at }), or null. An invalid
 * config has no checks, so it has no baseline either.
 */
export function baselineOf(root, checkId) {
  const entry = loadConfig(root).config.checks?.find((c) => c.check_id === checkId);
  return entry?.baseline ?? null;
}

const ANCHORED = Object.freeze({ anchored: true });

/** The latest run of a check that did not PASS (FAIL or BLOCKED by the command, not a recorded verdict). */
function latestRun(evidence, checkId) {
  let last = null;
  for (const e of evidence) {
    if (e.check_id === checkId && e.recorded_by === 'aieos check run' && ['FAIL', 'BLOCKED'].includes(e.verdict)) last = e;
  }
  return last;
}

/** The dispatch hold file (see updateDispatchHold). */
export const holdPath = (root) => path.join(workspace(root).dot, 'dispatch-hold.json');

/**
 * The dispatch hold written when a check's concurrent FAILs reach settle.concurrent_fail_limit in a row:
 * { check_id, since, evidence_id, paths } (paths are the check's declared paths, [] when it has none), or null.
 * Dispatch reads it through activeHold, which releases it once nothing running can explain the check's failures.
 */
export function readHold(root) {
  const hold = readJson(holdPath(root), null);
  if (!hold?.check_id) return null;
  const check = buildCatalog(root).get(hold.check_id);
  return check ? { ...hold, paths: check.paths || [] } : null;
}

function concurrentFailLimit(root) {
  const limit = loadConfig(root).config?.settle?.concurrent_fail_limit;
  return Number.isInteger(limit) && limit >= 1 ? limit : 3;
}

/**
 * Dispatch hold bookkeeping, called after every recorded run. A PASS or a real result clears the hold. A concurrent
 * FAIL that completes `settle.concurrent_fail_limit` concurrent FAILs in a row since the check's last PASS writes it
 * (the check's paths decide which tasks it stops). Environment and flaky results leave it as it is.
 */
export function updateDispatchHold(root, record) {
  const attribution = attributionOf(record);
  if (record.verdict === 'PASS' || attribution === 'real') {
    try { fs.unlinkSync(holdPath(root)); } catch { /* no hold */ }
    return;
  }
  if (attribution !== 'concurrent') return;
  const streak = concurrentStreak(listEvidence(root), record.check_id);
  if (streak.count >= concurrentFailLimit(root)) {
    atomicWriteJson(holdPath(root), { check_id: record.check_id, since: streak.since, evidence_id: record.evidence_id });
  }
}

/**
 * Does the hold still apply? The hold exists to give the overlapping running tasks time to finish editing, so it is
 * released (file removed, null returned) as soon as no running task could explain the held check's failures: that is
 * the same rule that labels a failure concurrent. With nothing running the hold is gone, so it cannot deadlock dispatch.
 */
export function activeHold(root, locks) {
  const hold = readHold(root);
  if (!hold) return null;
  const check = buildCatalog(root).get(hold.check_id);
  if (concurrentCanExplain(check, concurrentSnapshot(root, locks))) return hold;
  try { fs.unlinkSync(holdPath(root)); } catch { /* already gone */ }
  return null;
}

/** An environment FAIL under a valid autopilot policy goes to the developer's inbox (it is not the code's fault). */
function parkEnvironment(root, check, record) {
  if (record.attribution !== 'environment' || !activePolicy(root)) return;
  const states = loadState(root);
  park(root, {
    kind: 'environment',
    summary: `${check.check_id} failed for an environment reason (${record.attribution_reason}); the code may be fine`,
    detail: { check_id: check.check_id, evidence_id: record.evidence_id, reason: record.attribution_reason, excerpt: String(record.failure_details || '').slice(-800) },
    options: ['fixed', 'leave'],
    blocks: (check.task_ids || []).filter((t) => taskState(states, t) === 'REPORTED'),
    key: `environment:${check.check_id}`,
  });
}

/** True when a FAIL names failing tests and every one is in the check's baseline (a failure that predates the workflow). */
export function onlyKnownFailures(evidence) {
  return Boolean(evidence && evidence.verdict === 'FAIL' && evidence.baseline && Array.isArray(evidence.new_failures)
    && evidence.new_failures.length === 0 && evidence.known_failures?.length);
}

/** `verification` config: "rolling" (default) or "wave" (1.5.0: whole-tree evidence only). */
export function verificationMode(root) {
  return loadConfig(root).config?.verification === 'wave' ? 'wave' : 'rolling';
}

/**
 * Running tasks (all locks) and the union of their owned globs. `locks` may be passed so a caller deciding
 * on the same snapshot (recovery) and the evidence agree.
 */
export function concurrentSnapshot(root, locks) {
  const list = (locks ?? loadLocks(root)).locks || [];
  const tasks = [...new Set(list.map((l) => l.task_id).filter(Boolean))].sort();
  const owned = [...new Set(list.flatMap((l) => l.files_owned || []))].sort();
  return { tasks, owned, entries: list.map((l) => ({ task_id: l.task_id, files_owned: l.files_owned || [] })) };
}

// The pure rule lives with the other attribution rules (lib/attribution.mjs); kept exported here for its callers.
export { concurrentCanExplain };

/** The message for a FAIL taken while other tasks were running. */
export function concurrentMessage(evidence) {
  return `${evidence.verdict} while ${(evidence.concurrent_tasks || []).join(', ')} ${evidence.concurrent_tasks?.length === 1 ? 'was' : 'were'} running: re-run after they report (no recovery attempt counted)`;
}

/** A verdict was recorded: log it and refresh the progress number (a task's own checks move it). */
function checkEvent(root, record, { reused = false } = {}) {
  appendEvent(root, 'check', {
    check_id: record.check_id, verdict: record.verdict, evidence_id: record.evidence_id, reused,
    duration_ms: record.duration_ms ?? 0, recovery_id: record.recovery_id ?? null, attempt: record.attempt ?? null,
    concurrent: Boolean(record.concurrent), concurrent_tasks: record.concurrent_tasks ?? [],
    attribution: record.attribution ?? null, flaky_retry: Boolean(record.flaky_retry),
  });
  if (!reused) refreshProgress(root);
}

/** `aieos check run --if-stale` reused a PASS instead of running the command. */
export function reusedCheckEvent(root, record) {
  checkEvent(root, record, { reused: true });
}

/** Register a non-executed verdict (SKIPPED / NOT APPLICABLE / BLOCKED) with a mandatory reason. */
export function recordVerdict(root, checkId, verdict, reason, { category, name } = {}) {
  return recordVerdictInternal(root, checkId, verdict, reason, { category, name });
}

/**
 * Only the developer may waive a mandatory category. `check record` (the model's path) refuses NOT APPLICABLE for a
 * category in config.mandatory_categories; the developer's `/ai-eos:decide waive <category> <reason>` goes through
 * recordHumanWaiver, whose record carries the waived_by marker the gate requires.
 */
function recordVerdictInternal(root, checkId, verdict, reason, { category, name, waiver = null } = {}) {
  if (!RECORDABLE.includes(verdict)) {
    throw new Error(`Only ${RECORDABLE.join(', ')} can be recorded; PASS/FAIL come exclusively from \`aieos check run\``);
  }
  if (!reason || String(reason).trim().length < 5) throw new Error('A reason (at least 5 characters) is required');
  const catalog = buildCatalog(root);
  const check = catalog.get(checkId);
  if (!check && !category) throw new Error(`${checkId} is not in the catalog; pass --category to record an ad-hoc verdict`);
  if (check?.mandatory && verdict === 'NOT APPLICABLE') {
    throw new Error(`${checkId} is mandatory; it cannot be NOT APPLICABLE. Remove it from the plan/config instead (requires re-approval).`);
  }
  const effectiveCategory = check?.category || category;
  if (verdict === 'NOT APPLICABLE' && !waiver && loadConfig(root).config.mandatory_categories.includes(effectiveCategory)) {
    throw new Error(`The "${effectiveCategory}" category is mandatory; only the developer may waive it. Park an inbox question (\`aieos inbox park\`) and ask the developer to type \`/ai-eos:decide waive ${effectiveCategory} <reason>\`.`);
  }
  const evidenceId = reserveEvidenceId(root);
  const at = nowIso();
  const record = {
    evidence_id: evidenceId,
    check_id: checkId,
    name: check?.name || name || checkId,
    category: check?.category || category,
    requirement_ids: check?.requirement_ids || [],
    task_ids: check?.task_ids || [],
    command: check?.command || null,
    cwd: '.',
    verdict,
    exit_code: null,
    timed_out: false,
    actual_result: `${verdict} (not executed)`,
    failure_details: verdict === 'BLOCKED' ? String(reason) : null,
    reason: String(reason),
    log_path: null,
    log_sha256: null,
    started_at: at,
    finished_at: at,
    duration_ms: 0,
    recorded_by: waiver ? 'aieos human waiver' : 'aieos check record',
    recovery_id: null,
    attempt: null,
    tree_fingerprint: null,
  };
  if (waiver) record.waived_by = waiver;
  writeEvidence(root, record);
  renderChecks(root);
  checkEvent(root, record);
  return record;
}

/**
 * Record the developer's waiver of a mandatory category (check id CHK-WAIVER-<CATEGORY>, verdict NOT APPLICABLE,
 * waived_by { source: 'UserPromptExpansion', approver, at, session_id }). Called only from the `/ai-eos:decide waive`
 * hook path; there is deliberately no CLI route to it. Returns the evidence record.
 */
export function recordHumanWaiver(root, category, reason, { approver, sessionId = null } = {}) {
  if (!approver || !String(approver).trim()) throw new Error('A human waiver needs an approver');
  const id = `CHK-WAIVER-${String(category).toUpperCase().replace(/[^A-Z0-9]+/g, '-')}`;
  const waiver = { source: WAIVER_SOURCE, approver: String(approver), at: nowIso(), session_id: sessionId ? String(sessionId) : null };
  return recordVerdictInternal(root, id, 'NOT APPLICABLE', reason, { category, name: `Waiver of the ${category} category`, waiver });
}

/** Regenerate checks.md from evidence files (the only source of rows). */
export function renderChecks(root) {
  // Parallel check runs render concurrently: serialize the read-modify-write of checks.md.
  return withLock(`${workspace(root).dot}/checks-md.lock`, () => renderChecksNow(root));
}

function renderChecksNow(root) {
  const evidence = listEvidence(root);
  const latest = latestByCheck(evidence);
  const catalog = buildCatalog(root);
  const ids = [...new Set([...catalog.keys(), ...latest.keys()])].sort();
  const summaryRows = ids.map((id) => {
    const c = catalog.get(id);
    const e = latest.get(id);
    return [
      id, c?.name || e?.name, c?.category || e?.category, c?.mandatory ? 'yes' : 'no',
      (e?.requirement_ids || c?.requirement_ids || []).join(', '), e?.verdict || 'NOT RUN',
      e?.evidence_id, e?.finished_at,
    ];
  });
  const historyRows = evidence.map((e) => [
    e.evidence_id, e.requirement_ids.join(', '), `${e.check_id} — ${e.name}`, e.command ? `\`${e.command}\`` : '—',
    e.verdict, e.actual_result, e.log_path, e.failure_details ? String(e.failure_details).slice(-160) : '—', e.finished_at,
  ]);
  const file = workspace(root).md('checks.md');
  writeSection(file, 'summary', summaryRows.length
    ? table(['Check', 'Name', 'Category', 'Mandatory', 'Requirements', 'Latest verdict', 'Evidence', 'At'], summaryRows)
    : '_No checks defined or recorded yet._');
  writeSection(file, 'history', historyRows.length
    ? table(['Evidence', 'Requirement IDs', 'Test', 'Command', 'Status', 'Actual result', 'Evidence location', 'Failure details', 'Timestamp'], historyRows)
    : '_No checks recorded yet._');
}
