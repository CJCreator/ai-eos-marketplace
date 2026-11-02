import { adhocAgentFor, loadReservations, releaseReservation, reserve } from '../lib/adhoc.mjs';
import { approvalStatus } from '../lib/approvals.mjs';
import { loadConfig } from '../lib/config.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { addLock, annotateLocks, loadLocks, removeLock } from '../lib/locks.mjs';
import { loadPlan, taskById } from '../lib/plan.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { loadState, setTaskState, setWorkflowState, taskState } from '../lib/state.mjs';

const RUNNABLE_WORKFLOW = ['READY', 'IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING'];
const LOCKABLE_TASK = ['PENDING', 'READY', 'FAILED', 'REPORTED', 'VERIFIED'];
const USAGE = 'Usage: aieos lock acquire|release <TASK> · aieos lock reserve <ID> --agent <type> · aieos lock release <ID> · aieos lock release --stale · aieos lock list';

export async function run({ root, args, flags, out }) {
  const [sub, taskId] = args;
  const { config } = loadConfig(root);
  if (sub === 'list') {
    const locks = annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config });
    const overdueText = (l) => (l.overdue
      ? ` OVERDUE (running ${l.elapsed_minutes}m, estimate ${Math.round(l.estimate_ms / 60000)}m × ${config.overdue_factor}; look at the agent: if it is looping, stop it, release the lock and re-dispatch narrower or split the task)`
      : '');
    const reservations = loadReservations(root);
    const lockText = locks.map((l) => `${l.task_id} ${l.agent_type} ${l.agent_id ? `bound ${l.agent_id}` : 'unclaimed'} idle ${l.idle_minutes}m${l.stale ? ' STALE (no activity; release with `aieos lock release --stale` if its agent never reported)' : ''}${overdueText(l)} owns ${l.files_owned.join(', ')}`).join('\n') || 'no active locks';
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

  if (sub === 'release') {
    const removed = removeLock(root, taskId);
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

/** Lock a task for execution after checking the workflow, approval, task state and dependencies. */
export function acquireLock(root, task, { config = loadConfig(root).config } = {}) {
  syncApprovalState(root);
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
  for (const dep of task.depends_on) {
    const s = taskState(state, dep);
    if (s !== 'VERIFIED') unmet.push(`Dependency ${dep} is ${s}, not VERIFIED`);
  }
  if (unmet.length) throw new RuleError(`Cannot start ${taskId}`, unmet);
  let lock;
  try {
    lock = addLock(root, task);
  } catch (err) {
    throw new RuleError(err.message);
  }
  setTaskState(root, taskId, 'IN_PROGRESS', { actor: 'orchestrator', reason: 'lock acquired' });
  if (state.state === 'READY') setWorkflowState(root, 'IN_PROGRESS', { actor: 'orchestrator', reason: `${taskId} dispatched` });
  return lock;
}
