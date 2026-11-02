import { adhocAgentFor, loadReservations, releaseReservation, reserve } from '../lib/adhoc.mjs';
import { approvalStatus } from '../lib/approvals.mjs';
import { loadConfig } from '../lib/config.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { addLock, annotateLocks, loadLocks, removeLock } from '../lib/locks.mjs';
import { loadPlan, taskById } from '../lib/plan.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { speculativeDeps } from '../lib/schedule.mjs';
import { cancelSpeculativeTask, reconcileSpeculative, recordSpeculative, runningSpeculative, supersedeSpeculative } from '../lib/speculative.mjs';
import { loadState, setTaskState, setWorkflowState, taskState } from '../lib/state.mjs';

const RUNNABLE_WORKFLOW = ['READY', 'IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING'];
const LOCKABLE_TASK = ['PENDING', 'READY', 'FAILED', 'REPORTED', 'VERIFIED'];
const USAGE = 'Usage: aieos lock acquire|release <TASK> · aieos lock release <TASK> --reason speculative · aieos lock reserve <ID> --agent <type> · aieos lock release <ID> · aieos lock release --stale · aieos lock sweep · aieos lock list';

const restoreText = (r) => {
  const parts = [`${r.restore.restored.length} file(s) restored`, `${r.restore.deleted.length} created file(s) deleted`];
  if (r.restore.refused.length) parts.push(`REFUSED ${r.restore.refused.map((x) => `${x.path} (${x.reason})`).join(', ')}`);
  if (r.restore.mismatched.length) parts.push(`NOT RESTORED ${r.restore.mismatched.join(', ')} (the snapshot stays in engineering/.ai-eos/speculative/)`);
  return parts.join(', ');
};
const cancelText = (r) => (r.cancelled
  ? `Cancelled the speculative start of ${r.task_id}${r.restore ? `: ${restoreText(r)}` : ''}; ${r.task_id} is READY again (stop its agent if it still runs; its writes are no longer allowed)`
  : `${r.task_id}: ${r.skipped}`);

export async function run({ root, args, flags, out }) {
  const [sub, taskId] = args;
  const { config } = loadConfig(root);
  if (sub === 'list') {
    const locks = annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config });
    const overdueText = (l) => (l.overdue
      ? ` OVERDUE (running ${l.elapsed_minutes}m, estimate ${Math.round(l.estimate_ms / 60000)}m × ${config.overdue_factor}; look at the agent: if it is looping, stop it, release the lock and re-dispatch narrower or split the task)`
      : '');
    const reservations = loadReservations(root);
    const lockText = locks.map((l) => `${l.speculative ? '⚡' : ''}${l.task_id} ${l.agent_type} ${l.agent_id ? `bound ${l.agent_id}` : 'unclaimed'} idle ${l.idle_minutes}m${l.stale ? ' STALE (no activity; release with `aieos lock release --stale` if its agent never reported)' : ''}${overdueText(l)} owns ${l.files_owned.join(', ')}`).join('\n') || 'no active locks';
    // Ad-hoc reservations (analysts, planners, reviewers) are not file-ownership locks and take no parallel slot.
    const resText = reservations.length
      ? `\nReservations (ad-hoc, no file ownership):\n${reservations.map((r) => `${r.id} ${r.agent_type} ${r.agent_id ? `bound ${r.agent_id}` : 'unclaimed'} reserved ${r.reserved_at}`).join('\n')}`
      : '';
    out.print(lockText + resText, {
      locks, stale: locks.filter((l) => l.stale).map((l) => l.task_id), overdue: locks.filter((l) => l.overdue).map((l) => l.task_id), reservations,
    });
    return 0;
  }
  if (sub === 'release' && flags.stale && !taskId) {
    const stale = annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config }).filter((l) => l.stale);
    const released = [];
    for (const l of stale) {
      if (removeLock(root, l.task_id, { action: 'stale' })) {
        released.push(l.task_id);
        if (taskState(loadState(root), l.task_id) === 'IN_PROGRESS') setTaskState(root, l.task_id, 'READY', { actor: 'orchestrator', reason: `stale lock released after ${l.idle_minutes} minutes without activity` });
      }
    }
    out.print(released.length ? `Released stale locks: ${released.join(', ')} (tasks back to READY; re-dispatch them)` : 'No stale locks', { ok: true, released });
    return 0;
  }
  if (sub === 'sweep') {
    // Speculative starts (scheduling "speculative"): confirm the ones whose dependencies are VERIFIED, cancel the
    // ones whose dependency failed. Safe to run at any time; tasks dispatch runs it before each dispatch.
    const r = reconcileSpeculative(root);
    const text = [
      r.confirmed.length ? `Confirmed speculative starts: ${r.confirmed.join(', ')}` : '',
      ...r.cancelled.map(cancelText),
    ].filter(Boolean).join('\n') || 'No speculative start to confirm or cancel';
    out.print(text, { ok: true, ...r });
    return 0;
  }
  if (sub === 'reserve') {
    if (!taskId || !flags.agent || flags.agent === true) throw new UsageError(USAGE);
    let planTask = false;
    try { planTask = Boolean(taskById(loadPlan(root).plan, taskId)); } catch { planTask = false; }
    if (planTask || loadLocks(root).locks.some((l) => l.task_id === taskId)) throw new RuleError(`${taskId} is a plan task; reserve a different ID`);
    let reservation;
    try {
      reservation = reserve(root, taskId, String(flags.agent));
    } catch (err) {
      throw new RuleError(`Cannot reserve ${taskId}: ${err.message}`);
    }
    out.print(`Reserved ${taskId} for ${reservation.agent_type}; its first action must be \`aieos claim ${taskId}\``, { ok: true, reservation });
    return 0;
  }
  if (!taskId || !['acquire', 'release'].includes(sub)) throw new UsageError(USAGE);
  if (sub === 'release' && loadReservations(root).some((r) => r.id === taskId)) {
    const removed = releaseReservation(root, taskId);
    out.print(removed ? `Released reservation ${taskId}` : `${taskId} was not reserved`, { ok: true, removed, reservation: true });
    return 0;
  }
  if (sub === 'release' && adhocAgentFor(taskId) && !loadLocks(root).locks.some((l) => l.task_id === taskId)) {
    let known = false;
    try { known = Boolean(taskById(loadPlan(root).plan, taskId)); } catch { known = false; }
    if (!known) {
      out.print(`${taskId} was not reserved`, { ok: true, removed: false, reservation: true });
      return 0;
    }
  }
  const { plan } = loadPlan(root);
  const task = taskById(plan, taskId);
  if (!task) throw new RuleError(`Unknown task ${taskId}`);

  if (sub === 'release' && flags.reason === 'speculative') {
    const r = cancelSpeculativeTask(root, taskId, { reason: 'speculative start cancelled by the orchestrator' });
    if (!r) throw new RuleError(`${taskId} has no running speculative start (\`aieos lock release ${taskId}\` releases an ordinary lock)`);
    out.print(cancelText(r), { ok: r.cancelled, ...r });
    return r.cancelled ? 0 : 1;
  }
  if (sub === 'release') {
    const removed = removeLock(root, taskId);
    // A plain release ends a speculative start without reverting anything: its record no longer applies.
    if (removed) supersedeSpeculative(root, taskId);
    const state = loadState(root);
    if (removed && taskState(state, taskId) === 'IN_PROGRESS') {
      setTaskState(root, taskId, 'READY', { actor: 'orchestrator', reason: 'lock released without a report' });
    }
    out.print(removed ? `Released ${taskId}` : `${taskId} was not locked`, { ok: true, removed });
    return 0;
  }

  const lock = acquireLock(root, task, { config });
  out.print(`Locked ${taskId} for ${lock.agent_type}: ${lock.files_owned.join(', ')}`, { ok: true, lock });
  return 0;
}

/**
 * Lock a task for execution after checking the workflow, approval, task state and dependencies. Under
 * `scheduling: "speculative"` dependencies that are REPORTED (one level deep, lib/schedule.mjs speculativeDeps)
 * are accepted too: the start is recorded (lib/speculative.mjs) so it can be undone if one of them fails.
 * Returns the lock (`lock.speculative.deps` set for a speculative start).
 */
export function acquireLock(root, task, { config = loadConfig(root).config } = {}) {
  syncApprovalState(root);
  const speculativeMode = config?.scheduling === 'speculative';
  // Settle earlier guesses first: a failed dependency frees its dependents' slots and files before this pick.
  if (speculativeMode) reconcileSpeculative(root);
  const state = loadState(root);
  const taskId = task.task_id;
  const unmet = [];
  if (!RUNNABLE_WORKFLOW.includes(state.state)) unmet.push(`Workflow is ${state.state}; tasks run only in ${RUNNABLE_WORKFLOW.join(', ')}`);
  if (config.require_plan_approval) {
    const approval = approvalStatus(root, 'plan');
    if (!approval.valid) unmet.push(`Plan approval: ${approval.reason}`);
  }
  const current = taskState(state, taskId);
  if (!LOCKABLE_TASK.includes(current)) unmet.push(`${taskId} is ${current}`);
  let speculative = null;
  const unverified = task.depends_on.filter((dep) => taskState(state, dep) !== 'VERIFIED');
  if (unverified.length && speculativeMode) {
    const spec = speculativeDeps(loadPlan(root).plan, state, task);
    if (spec.ok) speculative = spec.reported;
    else unmet.push(...spec.reasons);
  } else {
    for (const dep of unverified) unmet.push(`Dependency ${dep} is ${taskState(state, dep)}, not VERIFIED`);
  }
  if (unmet.length) throw new RuleError(`Cannot start ${taskId}`, unmet);
  if (speculative && loadLocks(root).locks.some((l) => l.task_id === taskId)) throw new RuleError(`${taskId} is already locked`);
  // Record before the lock exists, so the agent cannot write anything the record does not cover.
  if (speculative) recordSpeculative(root, task, speculative);
  else if (runningSpeculative(root, taskId)) supersedeSpeculative(root, taskId);
  let lock;
  try {
    lock = addLock(root, task, { speculative });
  } catch (err) {
    if (speculative) supersedeSpeculative(root, taskId);
    throw new RuleError(err.message);
  }
  setTaskState(root, taskId, 'IN_PROGRESS', { actor: 'orchestrator', reason: speculative ? `lock acquired speculatively (${speculative.join(', ')} REPORTED, not yet VERIFIED)` : 'lock acquired' });
  if (state.state === 'READY') setWorkflowState(root, 'IN_PROGRESS', { actor: 'orchestrator', reason: `${taskId} dispatched` });
  return lock;
}
