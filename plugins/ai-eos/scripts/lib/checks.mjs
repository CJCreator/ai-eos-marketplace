// Quality-gate check catalog, execution and evidence.
// PASS/FAIL come only from a real command's exit code; logs are redacted and hashed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from './config.mjs';
import { appendEvent } from './events.mjs';
import { treeFingerprint } from './fingerprint.mjs';
import { loadLocks } from './locks.mjs';
import { atomicWrite, atomicWriteJson, ensureDir, listFiles, nowIso, readJson, sha256File, withLock } from './io.mjs';
import { table, writeSection } from './markers.mjs';
import { aieosScript, workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';
import { refreshProgress } from './progress.mjs';
import { validateWith } from './schema.mjs';
import { redact } from './secrets.mjs';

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
      catalog.set(entry.check_id, { ...entry, sources: [source] });
      return;
    }
    existing.mandatory = existing.mandatory || entry.mandatory;
    existing.serial = existing.serial || entry.serial;
    existing.requirement_ids = [...new Set([...existing.requirement_ids, ...entry.requirement_ids])];
    existing.task_ids = [...new Set([...existing.task_ids, ...entry.task_ids])];
    existing.sources.push(source);
  };
  for (const c of config.checks || []) {
    add({
      check_id: c.check_id, name: c.name, command: c.command, category: c.category,
      mandatory: Boolean(c.mandatory), requirement_ids: c.requirement_ids || [], task_ids: [],
      timeout_s: c.timeout_s || DEFAULT_TIMEOUT_S, serial: Boolean(c.serial),
    }, 'config');
  }
  for (const t of plan?.tasks || []) {
    for (const v of t.validation || []) {
      add({
        check_id: v.check_id, name: v.name, command: v.command, category: v.category,
        mandatory: true, requirement_ids: t.requirement_ids || [], task_ids: [t.task_id],
        timeout_s: v.timeout_s || DEFAULT_TIMEOUT_S, serial: Boolean(v.serial),
      }, t.task_id);
    }
  }
  return catalog;
}

export function listEvidence(root) {
  const ws = workspace(root);
  return listFiles(ws.evidence)
    .filter((f) => /^EV-\d{4,}\.json$/.test(f))
    .sort((a, b) => Number(a.slice(3, -5)) - Number(b.slice(3, -5)))
    .map((f) => readJson(`${ws.evidence}/${f}`))
    .filter(Boolean);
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
const LEAKY_ENV = ['NODE_TEST_CONTEXT', 'JEST_WORKER_ID', 'VITEST', 'VITEST_WORKER_ID', 'PYTEST_CURRENT_TEST', 'CLAUDE_PROJECT_DIR', 'CLAUDE_PLUGIN_ROOT'];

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
export function runCheck(root, checkId, { recoveryId = null, attempt = null, fingerprint, locks } = {}) {
  const catalog = buildCatalog(root);
  const check = catalog.get(checkId);
  if (!check) throw new Error(`Unknown check ${checkId}. Define it in ai-eos.config.json "checks" or a task's "validation".`);
  const ws = workspace(root);
  // Tasks still running (holding a lock) when the run starts: their owned files may be half-edited.
  const concurrency = concurrentSnapshot(root, locks);
  // Fingerprint the code under test before running: artifacts the run creates must not matter.
  const testedFingerprint = fingerprint ?? treeFingerprint(root);
  const scopedFingerprint = concurrency.tasks.length ? treeFingerprint(root, { exclude: concurrency.owned }) : null;
  const evidenceId = reserveEvidenceId(root);
  const startedAt = nowIso();
  const t0 = Date.now();
  const shell = resolveShell();
  const result = spawnSync(expandCommand(check.command), {
    cwd: root,
    shell,
    encoding: 'utf8',
    timeout: (check.timeout_s || DEFAULT_TIMEOUT_S) * 1000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: checkEnv(),
  });
  const durationMs = Date.now() - t0;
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

  const logPath = `${ws.logs}/${evidenceId}.log`;
  ensureDir(ws.logs);
  const header = [
    `# AI-EOS evidence ${evidenceId}`,
    `check: ${check.check_id} (${check.name})`,
    `command: ${check.command}`,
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

  const combined = `${stdout}\n${stderr}`;
  const record = {
    evidence_id: evidenceId,
    check_id: check.check_id,
    name: check.name,
    category: check.category,
    requirement_ids: check.requirement_ids,
    task_ids: check.task_ids,
    command: check.command,
    cwd: root,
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
  };
  if (scopedFingerprint) {
    record.scoped_fingerprint = scopedFingerprint;
    record.excluded_owned = concurrency.owned;
  }
  // Rolling verification: a failure seen while other agents were mid-edit may be theirs, not a real regression.
  // It is labelled concurrent and never counts as a recovery attempt (wave mode keeps 1.5.0 behaviour).
  if (verdict !== 'PASS' && concurrency.tasks.length && verificationMode(root) === 'rolling') {
    record.concurrent = true;
    record.attempt = null;
  }
  writeEvidence(root, record);
  renderChecks(root);
  checkEvent(root, record);
  return record;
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
  return { tasks, owned };
}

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
  });
  if (!reused) refreshProgress(root);
}

/** `aieos check run --if-stale` reused a PASS instead of running the command. */
export function reusedCheckEvent(root, record) {
  checkEvent(root, record, { reused: true });
}

/** Register a non-executed verdict (SKIPPED / NOT APPLICABLE / BLOCKED) with a mandatory reason. */
export function recordVerdict(root, checkId, verdict, reason, { category, name } = {}) {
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
    cwd: root,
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
    recorded_by: 'aieos check record',
    recovery_id: null,
    attempt: null,
    tree_fingerprint: null,
  };
  writeEvidence(root, record);
  renderChecks(root);
  checkEvent(root, record);
  return record;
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
