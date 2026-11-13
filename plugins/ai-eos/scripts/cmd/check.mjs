import { spawn } from 'node:child_process';
import { buildCatalog, checkAffected, concurrentMessage, evidenceProblem, freshness, latestByCheck, latestForIntegration, listEvidence, recordVerdict, RECORDABLE, renderChecks, reusedCheckEvent, runCheck } from '../lib/checks.mjs';
import { loadConfig } from '../lib/config.mjs';
import { loadPlan, taskById } from '../lib/plan.mjs';
import { changedFiles, taskFiles } from '../lib/review.mjs';
import { aieosScript } from '../lib/paths.mjs';
import { resolveParallelChecks } from '../lib/parallelism.mjs';
import { loadRecovery } from '../lib/recovery.mjs';
import { loadState } from '../lib/state.mjs';
import { CATEGORIES } from '../lib/config.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { nowIso, readJson, updateJson } from '../lib/io.mjs';
import { workspace } from '../lib/paths.mjs';
import { runCheckWithRecovery } from '../lib/recovery.mjs';
import { validateWith } from '../lib/schema.mjs';
import { matchAny } from '../lib/glob.mjs';
import { lastWriteInfo, loadTouched } from '../lib/touched.mjs';
import { testSpecFor, testsFor } from '../lib/testmap.mjs';

const ID = /^CHK-[A-Z0-9][A-Z0-9-]{1,40}$/;

export async function run({ root, args, flags, out }) {
  const [sub = 'list', checkId] = args;

  if (sub === 'list') {
    const catalog = buildCatalog(root);
    const latest = latestByCheck(listEvidence(root));
    const rows = [...catalog.values()].map((c) => ({ ...c, latest: latest.get(c.check_id) || null }));
    out.print(
      rows.map((c) => `${c.check_id} [${c.category}${c.mandatory ? ', mandatory' : ''}] ${c.latest ? `${c.latest.verdict} ${c.latest.evidence_id}` : 'NOT RUN'} — ${c.command}`).join('\n') || 'No checks defined.',
      { checks: rows },
    );
    return 0;
  }

  if (sub === 'affected') {
    const data = affected(root, flags);
    const lines = [
      `Changed files: ${data.changed_files === null ? 'unknown (not a git repository; every check is affected)' : data.changed_files.length}`,
      `Affected (${data.affected.length}): ${data.affected.join(' ') || '—'}`,
      `Unaffected (${data.unaffected.length}): ${data.unaffected.map((u) => `${u.check_id}${u.reusable_evidence ? ` (reuse ${u.reusable_evidence})` : ' (no fresh PASS)'}`).join(', ') || '—'}`,
    ];
    out.print(lines.join('\n'), data);
    return 0;
  }

  if (sub === 'run' && flags['for-task'] !== undefined) {
    // Scoped to one task: the test files that map to the task's changed files (lib/testmap.mjs). Refused with the
    // uncovered files when any remains; the orchestrator then runs the full command.
    if (!checkId || flags['for-task'] === true) throw new UsageError('Usage: aieos check run <CHK-ID> --for-task <TASK>');
    if (flags.files !== undefined) throw new UsageError('--for-task and --files both scope a run: use one');
    if (flags['if-stale']) throw new UsageError('--if-stale never reuses scoped evidence; drop one of --for-task / --if-stale');
    const check = buildCatalog(root).get(checkId);
    if (!check) throw new RuleError(`Unknown check ${checkId}`);
    if (!check.scoped_command) throw new RuleError(`${checkId} has no scoped_command; a scoped run is refused (run it without --for-task)`);
    if (loadRecovery(root).items.some((i) => i.check_id === checkId && i.status === 'OPEN')) {
      throw new RuleError(`${checkId} has an open recovery item: correction attempts run the full command (drop --for-task)`);
    }
    const { plan } = loadPlan(root);
    const task = taskById(plan, String(flags['for-task']));
    if (!task) throw new RuleError(`Unknown task ${flags['for-task']}`);
    const changed = taskFiles(root, task, changedFiles(root) || []);
    const relevant = check.paths?.length ? changed.filter((f) => matchAny(f, check.paths, { anchored: true })) : changed;
    if (!relevant.length) throw new RuleError(`No changed file of ${task.task_id} falls under ${checkId}; run it without --for-task`);
    const mapping = testsFor(root, testSpecFor(root, checkId), relevant);
    if (mapping.uncovered.length) {
      const shown = mapping.uncovered.slice(0, 5).join(', ');
      throw new RuleError(`${checkId} cannot run for ${task.task_id} as a scoped run: no test covers ${shown}${mapping.uncovered.length > 5 ? ` (+${mapping.uncovered.length - 5} more)` : ''}. Run it without --for-task (the full command)`, mapping.uncovered);
    }
    if (!mapping.tests.length) throw new RuleError(`${checkId} maps no test file for ${task.task_id}; run it without --for-task`);
    let e;
    try {
      e = runCheck(root, checkId, { files: mapping.tests, scopeExtra: { coverage: 'mapped', covers: mapping.covers, mapped_by: mapping.mapped_by } });
    } catch (err) {
      throw new RuleError(err.message);
    }
    const lines = [
      `${e.verdict === 'PASS' ? '✓' : '✗'} ${e.check_id} ${e.verdict} (scoped to ${task.task_id}: ${mapping.tests.length} test file${mapping.tests.length === 1 ? '' : 's'})${e.concurrent ? ' (concurrent)' : ''} — ${e.actual_result}`,
      `  evidence: ${e.evidence_id} · log: ${e.log_path}`,
      `  mapped by ${mapping.mapped_by}; scoped evidence counts for \`aieos task done\` only; the completion and release gates need the full command`,
    ];
    if (e.concurrent) lines.push(`  ${concurrentMessage(e)}`);
    if (e.verdict !== 'PASS' && e.failure_details) lines.push('  failure (tail):', ...e.failure_details.split('\n').slice(-15).map((l) => `    ${l}`));
    out.print(lines.join('\n'), { evidence: e, scoped: true, for_task: task.task_id, tests: mapping.tests, covers: mapping.covers, mapped_by: mapping.mapped_by, recovery: null, concurrent: Boolean(e.concurrent) });
    return e.verdict === 'PASS' ? 0 : 1;
  }

  if (sub === 'run' && flags.files !== undefined) {
    if (!checkId || flags.files === true) throw new UsageError('Usage: aieos check run <CHK-ID> --files a,b');
    if (flags['if-stale']) throw new UsageError('--if-stale never reuses scoped evidence; drop one of --files / --if-stale');
    const check = buildCatalog(root).get(checkId);
    if (!check) throw new RuleError(`Unknown check ${checkId}`);
    if (!check.scoped_command) throw new RuleError(`${checkId} has no scoped_command; a scoped run is refused (run it without --files)`);
    if (loadRecovery(root).items.some((i) => i.check_id === checkId && i.status === 'OPEN')) {
      throw new RuleError(`${checkId} has an open recovery item: correction attempts run the full command (drop --files)`);
    }
    let e;
    try {
      e = runCheck(root, checkId, { files: String(flags.files).split(',') });
    } catch (err) {
      throw new RuleError(err.message);
    }
    const lines = [
      `${e.verdict === 'PASS' ? '✓' : '✗'} ${e.check_id} ${e.verdict} (scoped: ${e.scope.files.length} file${e.scope.files.length === 1 ? '' : 's'})${e.concurrent ? ' (concurrent)' : ''} — ${e.actual_result}`,
      `  evidence: ${e.evidence_id} · log: ${e.log_path}`,
      '  scoped evidence counts for `aieos task done` only; integration runs the full command',
    ];
    if (e.concurrent) lines.push(`  ${concurrentMessage(e)}`);
    if (e.verdict !== 'PASS' && e.failure_details) lines.push('  failure (tail):', ...e.failure_details.split('\n').slice(-15).map((l) => `    ${l}`));
    out.print(lines.join('\n'), { evidence: e, scoped: true, recovery: null, concurrent: Boolean(e.concurrent) });
    return e.verdict === 'PASS' ? 0 : 1;
  }

  if (sub === 'run') {
    if (!checkId) throw new UsageError('Usage: aieos check run <CHK-ID> [--if-stale | --files a,b | --for-task T]');
    if (flags['if-stale']) {
      const reuse = reusablePass(root, checkId);
      if (reuse) {
        reusedCheckEvent(root, reuse.evidence);
        out.print(
          `✓ ${checkId} PASS — reused ${reuse.evidence.evidence_id} (${reuse.fresh === 'paths' ? 'files under its paths' : 'code'} unchanged since it ran at ${reuse.evidence.finished_at})\n  evidence: ${reuse.evidence.evidence_id} · log: ${reuse.evidence.log_path}`,
          { evidence: reuse.evidence, reused: true, fresh_by: reuse.fresh, recovery: null },
        );
        return 0;
      }
    }
    let result;
    try {
      result = runCheckWithRecovery(root, checkId);
    } catch (err) {
      if (err instanceof RuleError) throw err;
      throw new RuleError(err.message);
    }
    const { evidence: e, recovery } = result;
    const concurrent = Boolean(e.concurrent);
    const lines = [
      `${e.verdict === 'PASS' ? '✓' : '✗'} ${e.check_id} ${e.verdict}${concurrent ? ' (concurrent)' : ''} — ${e.actual_result}`,
      `  evidence: ${e.evidence_id} · log: ${e.log_path}`,
    ];
    if (concurrent) lines.push(`  ${concurrentMessage(e)}`);
    if (e.baseline) lines.push(`  known failures: ${e.known_failures.length}, new failures: ${e.new_failures.length} (baseline ${e.baseline.evidence_id}); the check still FAILS${e.new_failures.length ? '' : ' but needs no recovery item'}`);
    if (e.verdict !== 'PASS' && e.failure_details) lines.push('  failure (tail):', ...e.failure_details.split('\n').slice(-15).map((l) => `    ${l}`));
    if (recovery) {
      lines.push(concurrent
        ? `  recovery: ${recovery.id} unchanged (attempts ${recovery.attempts.length}/${recovery.max_attempts}, this run not counted)`
        : `  recovery: ${recovery.id} attempt ${recovery.attempts.length}/${recovery.max_attempts} → ${recovery.status}`);
    }
    out.print(lines.join('\n'), { evidence: e, recovery, concurrent, ...(concurrent ? { message: concurrentMessage(e) } : {}) });
    return e.verdict === 'PASS' ? 0 : 1;
  }

  if (sub === 'run-many') {
    // Several checks at once: each runs as its own `aieos check run` process (own evidence record),
    // up to `parallel_checks` at a time (--serial for one at a time). Exit 1 if any is not PASS.
    const ids = args.slice(1);
    if (!ids.length) throw new UsageError('Usage: aieos check run-many <CHK-ID>... [--if-stale] [--serial]');
    const catalog = buildCatalog(root);
    const unknown = ids.filter((id) => !catalog.has(id));
    if (unknown.length) throw new RuleError(`Unknown check(s): ${unknown.join(', ')}`);
    const { config } = loadConfig(root);
    const limit = flags.serial ? 1 : resolveParallelChecks(config.parallel_checks);
    const t0 = Date.now();
    // Checks marked serial (they write shared outputs such as a build directory) run one at a time
    // after the parallel batch, so they never overlap with anything.
    // A check with an open recovery item whose fix task has not reported yet (a pre-existing failure
    // recorded at planning time) is not re-run: that would burn a correction attempt for nothing.
    const stateNow = loadState(root);
    const openItems = loadRecovery(root).items.filter((i) => i.status === 'OPEN');
    const waiting = new Set(ids.filter((id) => openItems.some((i) => i.check_id === id && i.task_ids.length && i.task_ids.every((t) => ['PENDING', 'READY', 'IN_PROGRESS'].includes(stateNow.tasks?.[t]?.state || 'PENDING')))));
    const unique = [...new Set(ids)].filter((id) => !waiting.has(id));
    const parallelIds = unique.filter((id) => !catalog.get(id).serial);
    const serialIds = unique.filter((id) => catalog.get(id).serial);
    const results = [
      ...await runPool(parallelIds, limit, (id) => runChild(root, id, Boolean(flags['if-stale']))),
      ...await runPool(serialIds, 1, (id) => runChild(root, id, Boolean(flags['if-stale']))),
      ...[...waiting].map((id) => ({ id, json: null, stdout: '', stderr: `skipped: open recovery item; its fix task has not reported yet`, skipped: true })),
    ];
    renderChecks(root);
    const lines = results.map((r) => {
      const e = r.json?.evidence;
      if (r.skipped) return `… ${r.id} SKIPPED — ${r.stderr}`;
      if (!e) return `✗ ${r.id} ERROR — ${r.json?.error || (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' | ')}`;
      const head = `${e.verdict === 'PASS' ? '✓' : '✗'} ${r.id} ${e.verdict}${e.concurrent ? ' (concurrent)' : ''} ${r.json.reused ? `— reused ${e.evidence_id}` : `— ${e.evidence_id} (${Math.round(e.duration_ms / 100) / 10}s)`}`;
      const fail = e.verdict !== 'PASS' && e.failure_details ? `\n    ${e.failure_details.split('\n').slice(-8).join('\n    ')}` : '';
      const note = e.concurrent ? `\n    ${concurrentMessage(e)}` : '';
      const rec = e.concurrent ? '' : r.json.recovery ? `\n    recovery: ${r.json.recovery.id} attempt ${r.json.recovery.attempts.length}/${r.json.recovery.max_attempts} → ${r.json.recovery.status}` : '';
      return head + note + fail + rec;
    });
    const ok = results.filter((r) => !r.skipped).every((r) => r.json?.evidence?.verdict === 'PASS') && !results.some((r) => r.skipped);
    out.print(`${lines.join('\n')}\n${ok ? 'All PASS' : 'NOT ALL PASS'} (${results.length} checks, ${limit > 1 ? `up to ${limit} in parallel` : 'serial'}${serialIds.length ? `, ${serialIds.length} serial` : ''}, ${Math.round((Date.now() - t0) / 100) / 10}s)`, {
      ok, parallel: limit, results: results.map((r) => ({ check_id: r.id, verdict: r.skipped ? 'SKIPPED' : (r.json?.evidence?.verdict ?? 'ERROR'), evidence_id: r.json?.evidence?.evidence_id ?? null, reused: Boolean(r.json?.reused), concurrent: Boolean(r.json?.evidence?.concurrent), attribution: r.json?.evidence?.attribution ?? null, attribution_reason: r.json?.evidence?.attribution_reason ?? null, recovery: r.json?.recovery ?? null, error: r.json?.evidence ? null : (r.json?.error || (r.stderr || r.stdout || '').trim().slice(-500)) })),
    });
    return ok ? 0 : 1;
  }

  if (sub === 'record') {
    if (!checkId) throw new UsageError('Usage: aieos check record <CHK-ID> --verdict "SKIPPED|NOT APPLICABLE|BLOCKED" --reason <text> [--category <c>]');
    const verdict = String(flags.verdict || '').toUpperCase().replace(/_/g, ' ');
    if (!RECORDABLE.includes(verdict)) throw new UsageError(`--verdict must be one of: ${RECORDABLE.join(', ')}`);
    if (!ID.test(checkId)) throw new UsageError('Check IDs look like CHK-UNIT or CHK-NODE-LINT');
    if (flags.category && !CATEGORIES.includes(flags.category)) throw new UsageError(`--category must be one of ${CATEGORIES.join(', ')}`);
    try {
      const e = recordVerdict(root, checkId, verdict, flags.reason === true ? '' : flags.reason, { category: flags.category, name: flags.name });
      out.print(`Recorded ${e.check_id} ${e.verdict} (${e.evidence_id}): ${e.reason}`, { evidence: e });
      return 0;
    } catch (err) {
      throw new RuleError(err.message);
    }
  }

  if (sub === 'baseline') {
    // Known failures: run the check now (ignoring any baseline it already has), refuse a PASS, and record the tests the
    // FAIL names as checks[].baseline in engineering/ai-eos.config.json. A baseline never turns a FAIL into a PASS: it
    // only keeps failures that predate the workflow from opening a recovery item and blocking tasks.
    if (!checkId) throw new UsageError('Usage: aieos check baseline <CHK-ID>');
    if (!ID.test(checkId)) throw new UsageError('Check IDs look like CHK-UNIT or CHK-NODE-LINT');
    const configPath = workspace(root).config;
    const before = readJson(configPath, null);
    if (before && validateWith('config', before).length) throw new RuleError('ai-eos.config.json is invalid: fix it before recording a baseline');
    if (!before?.checks?.some((c) => c.check_id === checkId)) {
      throw new RuleError(`${checkId} is not in engineering/ai-eos.config.json "checks": only a configured check takes a baseline`);
    }
    let e;
    try {
      e = runCheck(root, checkId, { ignoreBaseline: true });
    } catch (err) {
      throw new RuleError(err.message);
    }
    if (e.verdict === 'PASS') throw new RuleError(`${checkId} PASSES (${e.evidence_id}): there are no known failures to record`);
    if (e.verdict !== 'FAIL') throw new RuleError(`${checkId} is ${e.verdict} (${e.evidence_id}): only a FAIL can be recorded as known failures`);
    const failing = e.failure_signature?.tests || [];
    if (!failing.length) {
      throw new RuleError(`${checkId} FAIL (${e.evidence_id}) names no failing test in its output, so its failures cannot be recorded as known: fix the output or the check`);
    }
    const recordedAt = nowIso();
    updateJson(configPath, { schema_version: 1 }, (config) => {
      const target = (config.checks || []).find((c) => c.check_id === checkId);
      if (!target) throw new RuleError(`${checkId} was removed from ai-eos.config.json while the check ran`);
      target.baseline = { evidence_id: e.evidence_id, failing_tests: failing, recorded_at: recordedAt };
      const errors = validateWith('config', config);
      if (errors.length) throw new RuleError(`Refusing to write an invalid ai-eos.config.json: ${errors.join('; ')}`);
    });
    renderChecks(root);
    const shown = failing.slice(0, 20).map((t) => `  - ${t}`);
    const more = failing.length > 20 ? [`  … and ${failing.length - 20} more`] : [];
    out.print([
      `Baseline recorded for ${checkId} from ${e.evidence_id}: ${failing.length} known failing test(s).`,
      ...shown, ...more,
      `${checkId} still FAILS and a mandatory check still does not pass the gate. While only these tests fail, \`aieos recovery open\` is refused (they predate the workflow); a new failing test opens recovery as usual.`,
    ].join('\n'), { ok: true, check_id: checkId, evidence: e, failing_tests: failing });
    return 0;
  }

  if (sub === 'add') {
    // Adding checks only makes gates stricter, so it needs no approval; editing or removing
    // checks requires changing ai-eos.config.json by hand (a P2 change that prompts the human).
    const entry = {
      check_id: checkId,
      name: flags.name,
      command: flags.command,
      category: flags.category,
      mandatory: flags.mandatory === true || flags.mandatory === 'true',
    };
    if (flags.req) entry.requirement_ids = String(flags.req).split(',').map((s) => s.trim()).filter(Boolean);
    if (flags.timeout) entry.timeout_s = Number(flags.timeout);
    if (flags.serial === true || flags.serial === 'true') entry.serial = true;
    if (flags.paths && flags.paths !== true) entry.paths = String(flags.paths).split(',').map((s) => s.trim()).filter(Boolean);
    if (flags['scoped-command'] && flags['scoped-command'] !== true) entry.scoped_command = String(flags['scoped-command']);
    if (flags['test-glob'] && flags['test-glob'] !== true) entry.test_glob = String(flags['test-glob']).split(',').map((s) => s.trim()).filter(Boolean);
    if (flags['coverage-map'] && flags['coverage-map'] !== true) entry.coverage_map = String(flags['coverage-map']);
    const errors = validateWith('config', { schema_version: 1, checks: [entry] });
    if (errors.length) throw new UsageError(`Invalid check: ${errors.join('; ')}\nUsage: aieos check add <CHK-ID> --name <n> --command <cmd> --category <c> [--mandatory] [--req REQ-001,REQ-002] [--timeout <s>] [--serial] [--paths <glob,…>] [--scoped-command '<cmd> {files}'] [--test-glob <glob,…>] [--coverage-map '<cmd> {files}']`);
    updateJson(workspace(root).config, { schema_version: 1 }, (config) => {
      config.checks = config.checks || [];
      if (config.checks.some((c) => c.check_id === entry.check_id)) {
        throw new RuleError(`${entry.check_id} already exists in ai-eos.config.json (edit the file to change it)`);
      }
      config.checks.push(entry);
    });
    renderChecks(root);
    out.print(`Added ${entry.check_id} (${entry.category}${entry.mandatory ? ', mandatory' : ''}): ${entry.command}`, { ok: true, check: entry });
    return 0;
  }
  throw new UsageError('Usage: aieos check list | affected [--task T | --files a,b | --since-pass] | run <CHK> [--if-stale | --files a,b | --for-task T] | record <CHK> --verdict <V> --reason <R> | add <CHK> --name --command --category [--mandatory] | baseline <CHK>');
}

/**
 * The latest PASS of a check can stand in for a new run when nothing it attests to has changed:
 * a full (never scoped) run of the same command, fresh by the full-tree fingerprint or, with impact on, by the
 * fingerprint of the check's declared `paths` (never the rolling scoped one: reuse stays strict), no open recovery
 * item for it, and it started after the last write of every REPORTED task that uses it (task verification requires
 * evidence newer than the task's last write, lib/touched.mjs; this reuse is never a gate shortcut). Returns { evidence, fresh: 'full' | 'paths' } or null.
 */
export function reusablePass(root, checkId, { catalog, evidence, ctx = {}, recovery, state } = {}) {
  const check = (catalog ?? buildCatalog(root)).get(checkId);
  const e = latestForIntegration(evidence ?? listEvidence(root)).get(checkId);
  if (!check || !e || e.verdict !== 'PASS' || e.recorded_by !== 'aieos check run' || !e.tree_fingerprint || e.scope) return null;
  if (e.command !== check.command || evidenceProblem(root, e)) return null;
  if ((recovery ?? loadRecovery(root)).items.some((i) => i.check_id === checkId && i.status === 'OPEN')) return null;
  const st = state ?? loadState(root);
  // Write-time freshness: the PASS must start after the last write of every REPORTED task that uses the check.
  const reported = (check.task_ids || []).filter((id) => st.tasks?.[id]?.state === 'REPORTED');
  if (reported.length) {
    const { plan } = loadPlan(root);
    const entries = loadTouched(root).entries || [];
    const changed = changedFiles(root) || [];
    for (const id of reported) {
      const task = taskById(plan, id);
      if (!task) continue;
      const lw = lastWriteInfo(root, task, taskFiles(root, task, changed), { entries, state: st }).at;
      if (lw && Date.parse(e.started_at) < Date.parse(lw)) return null;
    }
  }
  const fresh = freshness(root, check, e, ctx);
  return fresh ? { evidence: e, fresh } : null;
}

/**
 * `check affected`: the catalog checks the changed files can affect (their `paths` match a changed file, or they
 * declare no `paths`), and the others with a reusable PASS when there is one. Changed files come from --files,
 * --task (its report's files plus changed files it owns) or the branch diff (default). --since-pass instead marks a
 * check affected unless its latest PASS is still reusable.
 */
export function affected(root, flags = {}) {
  const catalog = buildCatalog(root);
  const evidence = listEvidence(root);
  const recovery = loadRecovery(root);
  const state = loadState(root);
  const ctx = {};
  const reusable = (id) => reusablePass(root, id, { catalog, evidence, ctx, recovery, state })?.evidence.evidence_id ?? null;
  let changed;
  let taskIds = null;
  if (flags.files !== undefined && flags.files !== true) {
    changed = [...new Set(String(flags.files).split(',').map((f) => f.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))].sort();
  } else if (flags.task !== undefined) {
    if (flags.task === true) throw new UsageError('Usage: aieos check affected --task <TASK>');
    const { plan } = loadPlan(root);
    const task = taskById(plan, String(flags.task));
    if (!task) throw new RuleError(`Unknown task ${flags.task}`);
    changed = taskFiles(root, task, changedFiles(root) || []);
    taskIds = [task.task_id];
  } else {
    changed = changedFiles(root);
  }
  const ids = [...catalog.keys()].sort();
  const result = { affected: [], unaffected: [], changed_files: changed };
  for (const id of ids) {
    const check = catalog.get(id);
    let hit;
    if (flags['since-pass']) hit = !reusable(id);
    else hit = checkAffected(check, changed);
    if (hit) result.affected.push(id);
    else result.unaffected.push({ check_id: id, reusable_evidence: reusable(id) });
  }
  if (taskIds) result.task_id = taskIds[0];
  return result;
}

function runChild(root, id, ifStale) {
  return new Promise((resolve) => {
    const args = [aieosScript(), 'check', 'run', id, '--json', '--root', root, ...(ifStale ? ['--if-stale'] : [])];
    // The parent renders checks.md once after the batch; children skip their own render.
    const child = spawn(process.execPath, args, { cwd: root, windowsHide: true, env: { ...process.env, AIEOS_SKIP_RENDER: '1' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => resolve({ id, json: null, stdout, stderr: `${stderr}${err.message}` }));
    child.on('close', () => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* reported as ERROR */ }
      resolve({ id, json, stdout, stderr });
    });
  });
}

async function runPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
