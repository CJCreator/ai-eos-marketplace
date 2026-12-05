import { buildCatalog, evidenceProblem, freshness, impactEnabled, latestByCheck, listEvidence, scopeCovers, verificationMode } from '../lib/checks.mjs';
import { anyOverlap, matchAny } from '../lib/glob.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { treeFingerprint } from '../lib/fingerprint.mjs';
import { loadConfig } from '../lib/config.mjs';
import { recoveryLevel, resolveModel } from '../lib/models.mjs';
import { loadPlan, taskById } from '../lib/plan.mjs';
import { loadRecovery } from '../lib/recovery.mjs';
import { dispatchPrompt } from '../lib/packet.mjs';
import { changedFiles, taskFiles } from '../lib/review.mjs';
import { validateReport } from '../lib/reports.mjs';
import { loadState, setTaskState, taskState } from '../lib/state.mjs';
import { loadReport } from '../lib/trace.mjs';
import { reconcileSpeculative, supersedeSpeculative } from '../lib/speculative.mjs';
import { loadLocks, removeLock } from '../lib/locks.mjs';
import { appendEvent } from '../lib/events.mjs';
import { latestSnapshot, restoreTaskSnapshot, undoRevert, updateSnapshot } from '../lib/snapshot.mjs';
import { lastWriteInfo, loadTouched } from '../lib/touched.mjs';
import { testSpecFor, testsFor } from '../lib/testmap.mjs';
import { noteAndLogPartial } from './lock.mjs';

// States the orchestrator may set by hand. VERIFIED only via `task done`; REPORTED only via report capture.
const MANUAL = ['READY', 'BLOCKED', 'PENDING'];

export async function run({ root, args, flags, out }) {
  const [sub, taskId, target] = args;
  if (!sub || !taskId) throw new UsageError('Usage: aieos task packet|show|done <TASK> · aieos task revert <TASK> [--dry-run] [--undo] · aieos task set <TASK> <STATE> --reason <text>');
  const { plan } = loadPlan(root);
  const task = taskById(plan, taskId);
  if (!task) throw new RuleError(`Unknown task ${taskId}`);
  const state = loadState(root);

  if (sub === 'packet') {
    const { config } = loadConfig(root);
    const { packet, prompt, packet_delivery: delivery } = dispatchPrompt(root, task, { config });
    const { model, reason } = resolveModel(config, { agent: task.agent, task, recoveryLevel: recoveryLevel(loadRecovery(root), taskId, state) });
    // Plain output is the packet only (an agent runs this itself after a pointer prompt; inline delivery passes it verbatim
    // as the prompt); the model, and the prompt a dispatch would hand the agent, are in --json.
    out.print(packet, { task_id: taskId, agent: task.agent, model, model_reason: reason, packet, prompt, packet_delivery: delivery });
    return 0;
  }
  if (sub === 'show') {
    const data = { task, state: state.tasks[taskId] || { state: 'PENDING' }, report: loadReport(root, taskId) };
    out.print(JSON.stringify(data, null, 2), data);
    return 0;
  }
  if (sub === 'set') {
    if (!MANUAL.includes(target)) {
      throw new UsageError(`task set accepts ${MANUAL.join(', ')}. VERIFIED comes from \`aieos task done\`; REPORTED from the agent's report.`);
    }
    if (!flags.reason || flags.reason === true) throw new UsageError('--reason <text> is required');
    try {
      setTaskState(root, taskId, target, { actor: 'orchestrator', reason: String(flags.reason) });
    } catch (err) {
      throw new RuleError(err.message);
    }
    // READY / PENDING mean "not running": the task's lock goes with it (as `aieos lock release <T>` does), so no lock is
    // left on a task that is not IN_PROGRESS and a later `lock acquire` starts it afresh, with every precondition
    // (docs/invariants.md INV-12). A BLOCKED task keeps its lock as a zombie until `lock sweep` / the next dispatch.
    let released = false;
    if (target !== 'BLOCKED' && loadLocks(root).locks.some((l) => l.task_id === taskId)) {
      released = removeLock(root, taskId);
      if (released) supersedeSpeculative(root, taskId);
    }
    const note = target === 'BLOCKED' || released ? noteAndLogPartial(root, taskId, `task set ${target}`) : null;
    out.print(`${taskId} -> ${target}${released ? ' (lock released)' : ''}${note ? `\n${note}` : ''}`, { ok: true, task_id: taskId, state: target, ...(released ? { lock_released: true } : {}), ...(note ? { partial_work: note } : {}) });
    return 0;
  }
  if (sub === 'revert') return revertTask({ root, taskId, state, flags, out });
  if (sub === 'done') {
    const done = markTaskDone(root, taskId, { task, state });
    if (done.already) {
      out.print(`${taskId} is already VERIFIED`, { ok: true, task_id: taskId, state: done.state });
      return 0;
    }
    out.print(`✓ ${taskId} VERIFIED (${done.labels.join(', ') || 'waiver'})`, { ok: true, task_id: taskId, evidence: done.evidence, concurrent_evidence: done.concurrent_evidence, paths_evidence: done.paths_evidence, scoped_evidence: done.scoped_evidence });
    return 0;
  }
  throw new UsageError(`Unknown subcommand "${sub}"`);
}

/**
 * The core of `aieos task done`: verify a REPORTED task against its captured report and fresh PASS evidence, then set it
 * VERIFIED. Throws the same RuleError (`<id> cannot be verified` with the unmet conditions as details) as the CLI.
 * `aieos tasks settle` (lib/settle.mjs) calls it for every task whose checks passed, so every precondition stays
 * identical: dependencies VERIFIED, report valid and `completed`, evidence that started after the task's last write (lib/touched.mjs) and fresh.
 *
 * `task` and `state` may be passed when the caller already loaded them (settle reloads state per task: an earlier
 * done in the same pass can satisfy a later task's dependency). `reasonPrefix` is put before the recorded reason
 * ("settle: evidence EV-0004").
 * Returns { already: true, state } for a task that is VERIFIED already, else
 * { already: false, task_id, evidence, concurrent_evidence, paths_evidence, scoped_evidence, labels } (`labels`: each
 * evidence id with how it counts: scoped / paths / concurrent).
 */
export function markTaskDone(root, taskId, { actor = 'orchestrator', task = null, state = null, reasonPrefix = '' } = {}) {
  if (!task) {
    const { plan } = loadPlan(root);
    task = taskById(plan, taskId);
    if (!task) throw new RuleError(`Unknown task ${taskId}`);
  }
  state ??= loadState(root);
  const current = taskState(state, taskId);
  if (current === 'VERIFIED') return { already: true, state: current };
  const unmet = [];
  if (current !== 'REPORTED') unmet.push(`${taskId} is ${current}; it must be REPORTED by its agent first`);
  // A speculative start (1.9) is verified only after every dependency is.
  for (const dep of task.depends_on || []) if (taskState(state, dep) !== 'VERIFIED') unmet.push(`Dependency ${dep} is ${taskState(state, dep)}; a speculative start is verified only after its dependencies`);
  const report = loadReport(root, taskId);
  if (!report) {
    unmet.push(`No captured agent report for ${taskId}`);
  } else {
    const { _captured: captured, ...body } = report;
    const errors = validateReport(body, captured?.agent_type);
    if (errors.length) unmet.push(`Report invalid: ${errors.slice(0, 3).join('; ')}`);
    if (body.status !== 'completed') unmet.push(`Report status is "${body.status}"; only "completed" can be verified`);
  }
  const latest = latestByCheck(listEvidence(root));
  const catalog = buildCatalog(root);
  const ctx = {};
  const impact = impactEnabled(root);
  let touched;
  // The task's changed files: its report's created/modified files plus changed files inside its ownership.
  const taskChanged = () => (touched ??= taskFiles(root, task, changedFiles(root) || []));
  // Write-time freshness (task verification only; the completion and release gates keep whole-tree evidence): a PASS must
  // start after the task's last write, not after its report was captured. Writes are those attributed to the task
  // (lib/touched.mjs: never a check command's); when the touched log may have dropped some, the report time stands in.
  let lastWrite;
  const lastWriteOf = () => (lastWrite ??= lastWriteInfo(root, task, taskChanged(), { entries: loadTouched(root).entries || [], state, report }));
  const rolling = verificationMode(root) === 'rolling';
  const scopedCache = new Map();
  // Rolling verification: a PASS taken while other tasks held locks attests to everything outside their owned
  // files. It stays valid while nothing outside that ownership changed, and only for a task that was not itself
  // among the excluded ones (its own files must have been under test).
  const scopedCurrent = (e) => {
    if (!rolling || !e.scoped_fingerprint || !Array.isArray(e.excluded_owned) || !e.excluded_owned.length) return false;
    if ((e.concurrent_tasks || []).includes(taskId)) return false;
    if (anyOverlap(task.files_owned || [], e.excluded_owned, { anchored: true })) return false;
    const key = JSON.stringify(e.excluded_owned);
    if (!scopedCache.has(key)) scopedCache.set(key, treeFingerprint(root, { exclude: e.excluded_owned }));
    return scopedCache.get(key) === e.scoped_fingerprint;
  };
  // A scoped PASS (`check run --files`) counts when its files cover every changed file of the task that the
  // check's paths match (all of the task's changed files when the check declares no paths).
  // A mapped scope (`check run --for-task`) covers a changed file when the run recorded it in scope.covers, or when one of
  // the scoped test files is a test for it by the same naming convention (the coverage_map command is not re-run here).
  const specs = new Map();
  const mappedCovers = (check, e, file) => {
    if ((e.scope.covers || []).includes(file)) return true;
    if (!specs.has(check.check_id)) specs.set(check.check_id, testSpecFor(root, check.check_id));
    const scoped = e.scope.files || [];
    return testsFor(root, specs.get(check.check_id), [file], { coverage: false }).tests.some((t) => scoped.includes(t));
  };
  const scopeGap = (check, e) => {
    if (!impact) return 'impact checks are disabled (impact.enabled false); run it without --files';
    const files = taskChanged();
    if (!files.length) return `the changed files of ${taskId} are unknown (no report files, no git changes); run it without --files`;
    const relevant = check?.paths?.length ? files.filter((f) => matchAny(f, check.paths, { anchored: true })) : files;
    const missing = e.scope.coverage === 'mapped' ? relevant.filter((f) => !mappedCovers(check, e, f)) : relevant.filter((f) => !scopeCovers(e.scope.files || [], f));
    return missing.length ? `its files do not cover ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` (+${missing.length - 5} more)` : ''}` : null;
  };
  const evidence = [];
  const concurrentEvidence = [];
  const pathsEvidence = [];
  const scopedEvidence = [];
  for (const v of task.validation) {
    const e = latest.get(v.check_id);
    const check = catalog.get(v.check_id);
    if (!e) {
      unmet.push(`${v.check_id} has not been run (aieos check run ${v.check_id})`);
    } else if (e.verdict !== 'PASS') {
      unmet.push(`${v.check_id} latest verdict is ${e.verdict} (${e.evidence_id})`);
    } else if (lastWriteOf().at && Date.parse(e.started_at) < Date.parse(lastWriteOf().at)) {
      const w = lastWriteOf();
      unmet.push(`${v.check_id} PASS ${e.evidence_id} started before ${w.fallback ? `the report of ${taskId} (${w.at}; its write times are ${{ cap: 'unreliable: the touched log is at its size cap and may have dropped entries', missing: 'incomplete: a changed file no longer exists and no write records its removal', unknown: 'unknown' }[w.fallback]}, so the report time is used)` : `the last change to ${taskId}'s files (${w.at})`}; re-run it`);
    } else {
      const gap = e.scope ? scopeGap(check, e) : null;
      const problem = evidenceProblem(root, e);
      const fresh = problem ? null : freshness(root, check, e, ctx);
      if (problem) {
        unmet.push(`${v.check_id} PASS ${e.evidence_id} is not accepted: ${problem}; re-run it`);
      } else if (gap) {
        unmet.push(`${v.check_id} scoped PASS ${e.evidence_id} does not count: ${gap}`);
      } else if (fresh) {
        evidence.push(e.evidence_id);
        if (fresh === 'paths') pathsEvidence.push(e.evidence_id);
      } else if (scopedCurrent(e)) {
        evidence.push(e.evidence_id);
        concurrentEvidence.push(e.evidence_id);
      } else {
        unmet.push(`${v.check_id} PASS ${e.evidence_id} is stale (code changed since); re-run it`);
      }
      if (!gap && e.scope && evidence.includes(e.evidence_id)) scopedEvidence.push(e.evidence_id);
    }
  }
  if (unmet.length) throw new RuleError(`${taskId} cannot be verified`, unmet);
  const label = (id) => [id, scopedEvidence.includes(id) && 'scoped', pathsEvidence.includes(id) && 'paths', concurrentEvidence.includes(id) && 'concurrent'].filter(Boolean).join(' ');
  const labels = evidence.map(label);
  setTaskState(root, taskId, 'VERIFIED', {
    actor,
    reason: `${reasonPrefix}${task.validation.length ? `evidence ${labels.join(', ')}` : `validation waived: ${task.validation_waiver}`}`,
  });
  reconcileSpeculative(root); // confirms speculative starts whose dependencies are now all VERIFIED
  return { already: false, task_id: taskId, evidence, concurrent_evidence: concurrentEvidence, paths_evidence: pathsEvidence, scoped_evidence: scopedEvidence, labels };
}

const REVERTABLE = ['FAILED', 'BLOCKED', 'READY'];

/**
 * `aieos task revert <TASK> [--dry-run] [--undo]`: put the files a task left behind back to what they were when it was
 * dispatched (lib/snapshot.mjs). Explicit only: nothing calls it on a failure, because a re-dispatch often wants the partial
 * work. Refused while the task holds a lock, or is IN_PROGRESS, REPORTED or VERIFIED. It changes the working tree, never the
 * git index, and first saves what it overwrites so `--undo` can bring it back. Paths it never touches are listed as refused.
 */
function revertTask({ root, taskId, state, flags, out }) {
  const dryRun = Boolean(flags['dry-run']);
  const undo = Boolean(flags.undo);
  const current = taskState(state, taskId);
  const locks = loadLocks(root).locks;
  if (locks.some((l) => l.task_id === taskId)) throw new RuleError(`${taskId} holds a lock (its agent may still be writing); release it first (aieos lock release ${taskId})`);
  const entry = latestSnapshot(root, taskId, undo ? ['reverted'] : ['ended', 'running']);
  if (!entry) {
    throw new RuleError(undo
      ? `${taskId} has no revert to undo`
      : `${taskId} has no snapshot to revert to (it was locked before per-task snapshots existed, or its snapshot was dropped by a speculative cancel)`);
  }
  if (!REVERTABLE.includes(current)) throw new RuleError(`${taskId} is ${current}; \`task revert\` applies to ${REVERTABLE.join(', ')} tasks only (a REPORTED or VERIFIED task's work is kept)`);
  const otherLocks = locks.filter((l) => l.task_id !== taskId);
  const result = undo
    ? undoRevert(root, entry, { otherLocks, dryRun })
    : restoreTaskSnapshot(root, entry, { otherLocks, touched: loadTouched(root).entries, dryRun });
  const changed = result.restored.length + result.deleted.length;
  if (!dryRun && !undo && changed) {
    updateSnapshot(root, entry.id, { status: 'reverted', revert: { at: new Date().toISOString(), saved: result.saved, after: result.after } });
  } else if (!dryRun && undo) {
    updateSnapshot(root, entry.id, { status: 'ended', revert: null });
  }
  if (!dryRun && changed) {
    appendEvent(root, 'revert', { task_id: taskId, action: undo ? 'undo' : 'revert', restored: result.restored.length, deleted: result.deleted.length, refused: result.refused.map((r) => r.path), snapshot_id: entry.id });
  }
  const head = undo ? `Undid the revert of ${taskId}` : `Revert of ${taskId}`;
  const lines = [
    `${dryRun ? 'Dry run: ' : ''}${head}: ${result.restored.length} file(s) ${dryRun ? 'would be ' : ''}${undo ? 'put back' : 'restored'}, ${result.deleted.length} ${undo ? '' : 'created '}file(s) ${dryRun ? 'would be ' : ''}deleted, ${result.unchanged} unchanged${dryRun ? ' (nothing was changed)' : ''}`,
    ...result.restored.map((p) => `  restore ${p}`),
    ...result.deleted.map((p) => `  delete  ${p}`),
    ...result.refused.map((r) => `  REFUSED ${r.path}: ${r.reason}`),
    ...result.mismatched.map((p) => `  NOT RESTORED exactly: ${p}`),
  ];
  if (entry.partial && !undo) lines.push(`The snapshot is incomplete (${entry.partial_reason}); the paths it could not save are refused.`);
  if (!dryRun && !undo && changed) lines.push(`The overwritten work is saved: \`aieos task revert ${taskId} --undo\` brings it back. The git index was not touched.`);
  if (!dryRun && !undo && !changed) lines.push('Nothing to revert.');
  const ok = !result.refused.length && !result.mismatched.length;
  out.print(lines.join('\n'), { ok, task_id: taskId, dry_run: dryRun, undo, snapshot_id: entry.id, partial: Boolean(entry.partial), restored: result.restored, deleted: result.deleted, unchanged: result.unchanged, refused: result.refused, mismatched: result.mismatched });
  return dryRun || ok ? 0 : 1;
}
