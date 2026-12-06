import { adhocAgentFor, loadReservations, releaseReservation, reserveMany } from '../lib/adhoc.mjs';
import { approvalStatus } from '../lib/approvals.mjs';
import { admit, agentFamily, countInUse, familyOf } from '../lib/capacity.mjs';
import { loadConfig } from '../lib/config.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { appendEvent } from '../lib/events.mjs';
import { freeBlockedTasks, loadInbox, parkedTasks, REFUSALS } from '../lib/inbox.mjs';
import { addLock, annotateLocks, loadLocks, removeLock } from '../lib/locks.mjs';
import { modelCaps, recoveryLevel, resolveModel } from '../lib/models.mjs';
import { loadPlan, taskById } from '../lib/plan.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { loadRecovery } from '../lib/recovery.mjs';
import { liveCurrentAgents, loadSession } from '../lib/resume.mjs';
import { speculativeDeps } from '../lib/schedule.mjs';
import { dropSnapshot, latestSnapshot, noteAndLogPartial, partialWorkNote, recordTaskSnapshot } from '../lib/snapshot.mjs';
import { cancelSpeculativeTask, reconcileSpeculative, recordSpeculative, runningSpeculative, supersedeSpeculative } from '../lib/speculative.mjs';
import { loadState, setTaskState, setWorkflowState, taskState } from '../lib/state.mjs';

// recordIntegrationBase (lib/integration.mjs, the integration gate): the tree at the first dispatch. Imported defensively:
// the module may not exist in an older install; a failure there never blocks a dispatch.
const recordIntegrationBase = await import('../lib/integration.mjs').then((m) => (typeof m.recordIntegrationBase === 'function' ? m.recordIntegrationBase : null)).catch(() => null);

const RUNNABLE_WORKFLOW = ['READY', 'IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING'];
const LOCKABLE_TASK = ['PENDING', 'READY', 'FAILED', 'REPORTED', 'VERIFIED'];
// A lock whose task already left IN_PROGRESS holds nothing alive: the agent reported or failed and a crash (or an old
// bug) kept the lock (lib/reports.mjs removes it after the state change). `lock sweep` and `tasks dispatch` drop it.
export const ZOMBIE_STATES = ['REPORTED', 'VERIFIED', 'FAILED', 'BLOCKED'];
// An unclaimed lock younger than this is an agent that is still starting; older ones are offered for relaunch.
const RELAUNCH_GRACE_MS = 60 * 1000;
const USAGE = 'Usage: aieos lock acquire|release <TASK> · aieos lock release <TASK> --reason speculative · aieos lock reserve <ID> --agent <type> [--model <family>] [--scope small] · aieos lock reserve --ids A,B,C --agent <type> [--model <family>] [--scope small] · aieos lock release <ID> · aieos lock release --stale · aieos lock sweep · aieos lock list';

/** Drop the locks of tasks that are REPORTED, VERIFIED, FAILED or BLOCKED. Returns [{ task_id, state, partial_work }]. */
export function sweepZombieLocks(root) {
  const state = loadState(root);
  const dropped = [];
  for (const l of loadLocks(root).locks) {
    const st = taskState(state, l.task_id);
    if (!ZOMBIE_STATES.includes(st)) continue;
    if (removeLock(root, l.task_id, { action: 'zombie' })) dropped.push({ task_id: l.task_id, state: st, partial_work: ['FAILED', 'BLOCKED'].includes(st) ? partialWorkNote(root, l.task_id) : null });
  }
  return dropped;
}

/**
 * Release the stale locks (no activity from the agent for `stale_lock_minutes`, as annotateLocks measures it) before a
 * dispatch, the way `lock release --stale` does: the lock goes through removeLock, an IN_PROGRESS task goes back to READY.
 * A lock whose agent is known to be alive in the current session (started in it, not stopped) is never released here,
 * however quiet: `aieos resume` and the agent's own report settle that one. Returns [{ task_id, idle_minutes, partial_work }].
 */
export function sweepStaleLocks(root, config, { now = Date.now() } = {}) {
  const alive = liveCurrentAgents(root);
  const stale = annotateLocks(root, { staleMinutes: config.stale_lock_minutes, now, config }).filter((l) => l.stale && !(l.agent_id && alive.has(l.agent_id)));
  const released = [];
  for (const l of stale) {
    if (!removeLock(root, l.task_id, { action: 'stale' })) continue;
    if (taskState(loadState(root), l.task_id) === 'IN_PROGRESS') {
      setTaskState(root, l.task_id, 'READY', { actor: 'orchestrator', reason: `stale lock released after ${l.idle_minutes} minutes without activity` });
    }
    released.push({ task_id: l.task_id, idle_minutes: l.idle_minutes, partial_work: noteAndLogPartial(root, l.task_id, 'stale lock released') ?? null });
  }
  return released;
}

/**
 * Locks of this session that were acquired but never claimed by an agent (the orchestrator stopped between `tasks
 * dispatch` and launching the Agent calls): unclaimed, IN_PROGRESS, past the grace period, and not from before the current
 * session started (`aieos resume` frees those). Returns the locks.
 */
export function unclaimedLocks(root, { now = Date.now(), graceMs = RELAUNCH_GRACE_MS } = {}) {
  const state = loadState(root);
  const session = loadSession(root);
  const startedAt = session ? Date.parse(session.process_started_at ?? session.started_at) : NaN;
  return loadLocks(root).locks.filter((l) => {
    if (l.agent_id || taskState(state, l.task_id) !== 'IN_PROGRESS') return false;
    const at = Date.parse(l.acquired_at);
    if (!Number.isFinite(at) || now - at < graceMs) return false;
    return !(Number.isFinite(startedAt) && at < startedAt);
  });
}

export { noteAndLogPartial };

const zombieText = (dropped) => dropped.map((d) => `Dropped the lock of ${d.task_id} (${d.state}: its agent is done)${d.partial_work ? `. ${d.partial_work}` : ''}`).join('\n');

const restoreText = (r) => {
  const parts = [`${r.restore.restored.length} file(s) restored`, `${r.restore.deleted.length} created file(s) deleted`];
  if (r.restore.refused.length) parts.push(`REFUSED ${r.restore.refused.map((x) => `${x.path} (${x.reason})`).join(', ')}`);
  if (r.restore.mismatched.length) parts.push(`NOT RESTORED ${r.restore.mismatched.join(', ')} (the snapshot stays in engineering/.ai-eos/speculative/)`);
  return parts.join(', ');
};
const cancelText = (r) => (r.cancelled
  ? `Cancelled the speculative start of ${r.task_id}${r.restore ? `: ${restoreText(r)}` : ''}; ${r.task_id} is READY again (stop its agent if it still runs; its writes are no longer allowed)`
  : `${r.task_id}: ${r.skipped}`);

/** The model family a running task lock counts as: the one recorded at dispatch, else its routing now (plan, state, recovery). */
function lockFamilies(root, config) {
  let plan = null;
  try { plan = loadPlan(root).plan; } catch { plan = null; }
  const state = loadState(root);
  const recovery = loadRecovery(root);
  return (lock) => {
    const task = taskById(plan, lock.task_id);
    return familyOf(resolveModel(config, { agent: task?.agent ?? lock.agent, task, recoveryLevel: recoveryLevel(recovery, lock.task_id, state) }).model);
  };
}

/** What is running now: { by_family, total } over the task locks and the ad-hoc reservations (`reservations` defaults to the stored ones). */
function ledgerOf(root, config, reservations = loadReservations(root)) {
  return countInUse({
    locks: loadLocks(root).locks,
    reservations,
    lockFamily: lockFamilies(root, config),
    reservationFamily: (r) => agentFamily(config, r.agent),
  });
}

const capacityView = (config, ledger) => ({ ceiling: config.max_parallel_agents, in_use: ledger.total, caps: modelCaps(config), by_family: ledger.by_family });

/** `--ids A,B,C` (or the one positional ID) as a de-duplicated list. */
function reserveIds(id, flags) {
  if (flags.ids !== undefined && (flags.ids === true || id)) throw new UsageError(USAGE);
  const list = flags.ids !== undefined ? String(flags.ids).split(/[\s,]+/) : [id];
  return [...new Set(list.map((x) => String(x || '').trim()).filter(Boolean))];
}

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
    // Ad-hoc reservations (analysts, planners, reviewers) are not file-ownership locks, but they count against the model caps and the ceiling.
    const resText = reservations.length
      ? `\nReservations (ad-hoc, no file ownership):\n${reservations.map((r) => `${r.id} ${r.agent_type} ${r.agent_id ? `bound ${r.agent_id}` : 'unclaimed'} reserved ${r.reserved_at}${r.model ? ` model ${r.model}${r.spilled_from ? ` (spilled from ${r.spilled_from})` : ''}` : ''}`).join('\n')}`
      : '';
    const ledger = ledgerOf(root, config, reservations);
    const capText = Object.keys(modelCaps(config)).length || ledger.total
      ? `\nCapacity: ${ledger.total} of ${config.max_parallel_agents} agents${Object.entries(modelCaps(config)).map(([f, c]) => `, ${f} ${ledger.by_family[f] || 0}/${c}`).join('')}`
      : '';
    out.print(lockText + resText + capText, {
      locks, stale: locks.filter((l) => l.stale).map((l) => l.task_id), overdue: locks.filter((l) => l.overdue).map((l) => l.task_id), reservations, capacity: capacityView(config, ledger),
    });
    return 0;
  }
  if (sub === 'release' && flags.stale && !taskId) {
    const stale = annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config }).filter((l) => l.stale);
    const released = [];
    const partial = {};
    for (const l of stale) {
      if (removeLock(root, l.task_id, { action: 'stale' })) {
        released.push(l.task_id);
        if (taskState(loadState(root), l.task_id) === 'IN_PROGRESS') setTaskState(root, l.task_id, 'READY', { actor: 'orchestrator', reason: `stale lock released after ${l.idle_minutes} minutes without activity` });
        const note = noteAndLogPartial(root, l.task_id, 'stale lock released');
        if (note) partial[l.task_id] = note;
      }
    }
    out.print(released.length ? `Released stale locks: ${released.join(', ')} (tasks back to READY; re-dispatch them)${Object.values(partial).map((n) => `\n${n}`).join('')}` : 'No stale locks', { ok: true, released, partial_work: partial });
    return 0;
  }
  if (sub === 'sweep') {
    // Speculative starts (scheduling "speculative"): confirm the ones whose dependencies are VERIFIED, cancel the
    // ones whose dependency failed. Safe to run at any time; tasks dispatch runs it before each dispatch.
    const r = reconcileSpeculative(root);
    // Zombie locks (REPORTED, VERIFIED, FAILED or BLOCKED task that still holds its lock: a crash between the state change and the release).
    const zombies = sweepZombieLocks(root);
    const text = [
      zombieText(zombies),
      r.confirmed.length ? `Confirmed speculative starts: ${r.confirmed.join(', ')}` : '',
      ...r.cancelled.map(cancelText),
    ].filter(Boolean).join('\n') || 'No speculative start to confirm or cancel and no zombie lock';
    out.print(text, { ok: true, ...r, zombies });
    return 0;
  }
  if (sub === 'reserve') {
    if (!flags.agent || flags.agent === true) throw new UsageError(USAGE);
    if (flags.model !== undefined && (flags.model === true || !String(flags.model).trim())) throw new UsageError(USAGE);
    if (flags.scope !== undefined && flags.scope !== 'small') throw new UsageError('--scope accepts only "small" (a small, non-sensitive review scope)');
    const batch = flags.ids !== undefined;
    const ids = reserveIds(taskId, flags);
    if (!ids.length) throw new UsageError(USAGE);
    let plan;
    try { plan = loadPlan(root).plan; } catch { plan = null; }
    const locked = new Set(loadLocks(root).locks.map((l) => l.task_id));
    for (const id of ids) {
      if (taskById(plan, id) || locked.has(id)) throw new RuleError(`${id} is a plan task; reserve a different ID`);
    }
    // Admission: the running task locks and the ad-hoc reservations count against the per-model caps and the
    // overall ceiling. An ID that finds its family full spills down when it may (lib/capacity.mjs) or is queued: it
    // creates no reservation, and the orchestrator reserves it again once a SubagentStop has freed capacity.
    const lockFamily = lockFamilies(root, config);
    const locks = loadLocks(root).locks;
    const request = { model: flags.model === undefined ? null : String(flags.model).trim(), scope: flags.scope === 'small' ? 'small' : null };
    let result;
    try {
      result = reserveMany(root, ids, String(flags.agent), ({ agent }, reservations) => {
        const ledger = countInUse({ locks, reservations, lockFamily, reservationFamily: (r) => agentFamily(config, r.agent) });
        return admit(ledger, { agent, ...request }, config);
      });
    } catch (err) {
      throw new RuleError(`Cannot reserve ${ids.join(', ')}: ${err.message}`);
    }
    const admitted = result.admitted.map((r) => ({ id: r.id, model: r.model ?? null, ...(r.spilled_from ? { spilled_from: r.spilled_from } : {}) }));
    const queued = result.queued;
    if (queued.length) {
      try { appendEvent(root, 'held_by_model', { tasks: queued.map((q) => ({ task_id: q.id, model: q.model ?? null, cap: q.cap ?? null, adhoc: true })), agent_type: String(flags.agent) }); } catch { /* observer only */ }
    }
    const ledger = ledgerOf(root, config);
    const launch = (a) => `${a.id}${a.model && a.model !== 'inherit' ? ` on model "${a.model}"` : ''}${a.spilled_from ? ` (spilled from ${a.spilled_from}: its family is full)` : ''}`;
    const queuedText = queued.length
      ? `Not reserved, queued (capacity): ${queued.map((q) => `${q.id} (${q.reason})`).join('; ')}. Run \`aieos lock reserve ${queued.length === 1 && !batch ? queued[0].id : `--ids ${queued.map((q) => q.id).join(',')}`} --agent ${String(flags.agent)}\` again after a running agent stops and frees capacity (SubagentStop); launch nothing for them until then.`
      : '';
    if (!batch) {
      const [reservation] = result.admitted;
      const text = reservation
        ? `Reserved ${taskId} for ${reservation.agent_type}; its first action must be \`aieos claim ${taskId}\`${reservation.model && reservation.model !== 'inherit' ? `. Launch it with model "${reservation.model}"${reservation.spilled_from ? ` (spilled from ${reservation.spilled_from}: its family is full)` : ''}` : ''}`
        : queuedText;
      out.print(text, { ok: true, reservation: reservation ?? null, admitted, queued, capacity: capacityView(config, ledger) });
      return 0;
    }
    const text = [
      admitted.length ? `Reserved ${admitted.length} of ${ids.length}: ${admitted.map(launch).join(', ')}. Each agent's first action must be \`aieos claim <ID>\`.` : '',
      queuedText,
    ].filter(Boolean).join('\n');
    out.print(text, { ok: true, admitted, queued, reservations: result.admitted, capacity: capacityView(config, ledger) });
    return 0;
  }
  if (!taskId || !['acquire', 'release'].includes(sub)) throw new UsageError(USAGE);
  if (sub === 'release' && loadReservations(root).some((r) => r.id === taskId)) {
    const removed = releaseReservation(root, taskId);
    out.print(removed ? `Released reservation ${taskId}` : `${taskId} was not reserved`, { ok: true, removed, reservation: true });
    return 0;
  }
  if (sub === 'release' && adhocAgentFor(taskId) && !loadLocks(root).locks.some((l) => l.task_id === taskId)) {
    let known;
    try { known = Boolean(taskById(loadPlan(root).plan, taskId)); } catch { known = false; }
    if (!known) {
      out.print(`${taskId} was not reserved`, { ok: true, removed: false, reservation: true });
      return 0;
    }
  }
  const { plan } = loadPlan(root);
  const task = taskById(plan, taskId);
  if (!task) throw new RuleError(`Unknown task ${taskId}`);

  // A BLOCKED task whose blocking item is already answered (and not refused) goes back to READY.
  if (sub === 'release' && taskState(loadState(root), taskId) === 'BLOCKED' && !parkedTasks(root)[taskId]) {
    const answered = loadInbox(root).items.filter((i) => i.status === 'answered' && (i.blocks || []).includes(taskId) && !REFUSALS.has(String(i.answer?.option || '').toLowerCase()));
    const freed = answered.length ? freeBlockedTasks(root, answered.at(-1)).freed : [];
    if (freed.length) {
      out.print(`Released ${taskId}: its blocking item ${answered.at(-1).id} is answered; back to READY`, { ok: true, removed: false, freed });
      return 0;
    }
  }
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
    const note = removed ? noteAndLogPartial(root, taskId, 'lock released') : null;
    out.print(removed ? `Released ${taskId}${note ? `\n${note}` : ''}` : `${taskId} was not locked`, { ok: true, removed, ...(note ? { partial_work: note } : {}) });
    return 0;
  }

  const lock = acquireLock(root, task, { config });
  out.print(`${lock.resumed ? 'Already locked, acquisition completed' : 'Locked'} ${taskId} for ${lock.agent_type}: ${lock.files_owned.join(', ')}`, { ok: true, lock });
  return 0;
}

/**
 * Lock a task for execution after checking the workflow, approval, task state and dependencies. Under
 * `scheduling: "speculative"` dependencies that are REPORTED (one level deep, lib/schedule.mjs speculativeDeps)
 * are accepted too: the start is recorded (lib/speculative.mjs) so it can be undone if one of them fails.
 * `model` (1.10.0): the model family the agent runs on (`tasks dispatch` passes its post-spill routing, `spilledFrom`
 * the family it was spilled down from); recorded on the lock so the per-model caps count the task against the family it
 * really uses. Without one the routing at this moment is recorded (a model that is no capped family records nothing).
 * Returns the lock (`lock.speculative.deps` set for a speculative start).
 */
export function acquireLock(root, task, { config = loadConfig(root).config, model, spilledFrom = null } = {}) {
  syncApprovalState(root);
  const speculativeMode = config?.scheduling === 'speculative';
  // Settle earlier guesses first: a failed dependency frees its dependents' slots and files before this pick.
  if (speculativeMode) reconcileSpeculative(root);
  const state = loadState(root);
  const taskId = task.task_id;
  // Re-entrant (a crash between the lock and the state change leaves a lock with the task still READY): a second call
  // finds the lock the first one wrote, checks the preconditions again, finishes what it did not, and returns it. (A
  // task already IN_PROGRESS with its lock is a plain "already locked": `tasks dispatch` offers it for relaunch.) A lock
  // of a task that is REPORTED, VERIFIED, FAILED or BLOCKED is a zombie and is dropped first, so the acquisition below
  // proceeds.
  const held = loadLocks(root).locks.find((l) => l.task_id === taskId);
  if (held && ZOMBIE_STATES.includes(taskState(state, taskId))) removeLock(root, taskId, { action: 'zombie' });
  const resuming = Boolean(held && !held.agent_id && ['PENDING', 'READY'].includes(taskState(state, taskId)));
  // The same preconditions for a fresh and a re-entrant acquisition: re-entrance only skips writing a second lock
  // (docs/invariants.md INV-15').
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
  if (resuming) {
    if (!latestSnapshot(root, taskId, ['running'])) recordTaskSnapshot(root, task, { kind: held.speculative ? 'speculative' : 'task' });
    try { recordIntegrationBase?.(root, { taskId }); } catch { /* the integration base is best effort */ }
    setTaskState(root, taskId, 'IN_PROGRESS', { actor: 'orchestrator', reason: 'lock acquisition completed (re-run after an interruption)' });
    if (state.state === 'READY') setWorkflowState(root, 'IN_PROGRESS', { actor: 'orchestrator', reason: `${taskId} dispatched` });
    return { ...held, resumed: true };
  }
  if (speculative && loadLocks(root).locks.some((l) => l.task_id === taskId)) throw new RuleError(`${taskId} is already locked`);
  // Record before the lock exists, so the agent cannot write anything the record does not cover: the task snapshot
  // (every start, lib/snapshot.mjs) and, for a speculative start, its record.
  const snapshot = recordTaskSnapshot(root, task, { kind: speculative ? 'speculative' : 'task' });
  if (speculative) recordSpeculative(root, task, speculative, { snapshot });
  else if (runningSpeculative(root, taskId)) supersedeSpeculative(root, taskId);
  try { recordIntegrationBase?.(root, { taskId }); } catch { /* the integration base is best effort */ }
  let family = model === undefined ? null : familyOf(model);
  if (model === undefined) {
    try {
      family = familyOf(resolveModel(config, { agent: task.agent, task, recoveryLevel: recoveryLevel(loadRecovery(root), taskId, state) }).model);
    } catch { family = null; }
  }
  let lock;
  try {
    lock = addLock(root, task, { speculative, model: family, spilledFrom: family ? spilledFrom : null });
  } catch (err) {
    if (speculative) supersedeSpeculative(root, taskId);
    dropSnapshot(root, snapshot.id);
    throw new RuleError(err.message);
  }
  setTaskState(root, taskId, 'IN_PROGRESS', { actor: 'orchestrator', reason: speculative ? `lock acquired speculatively (${speculative.join(', ')} REPORTED, not yet VERIFIED)` : 'lock acquired' });
  if (state.state === 'READY') setWorkflowState(root, 'IN_PROGRESS', { actor: 'orchestrator', reason: `${taskId} dispatched` });
  return lock;
}
