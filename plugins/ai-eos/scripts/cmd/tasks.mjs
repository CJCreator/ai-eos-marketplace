import { loadReservations, sweepExpiredReservations } from '../lib/adhoc.mjs';
import { budgetGate } from '../lib/budget.mjs';
import { agentFamily, canSpill, familyOf } from '../lib/capacity.mjs';
import { loadConfig } from '../lib/config.mjs';
import { UsageError } from '../lib/errors.mjs';
import { appendEvent } from '../lib/events.mjs';
import { taskEstimateMs, taskMinutes } from '../lib/estimate.mjs';
import { annotateLocks, loadLocks, removeLock } from '../lib/locks.mjs';
import { dispatchPrompt } from '../lib/packet.mjs';
import { acquireLock } from './lock.mjs';
import { recoveryLevel, resolveModel } from '../lib/models.mjs';
import { taskById } from '../lib/plan.mjs';
import { loadRecovery } from '../lib/recovery.mjs';
import { planCheck } from '../lib/plan.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { loadState, setTaskState, taskState } from '../lib/state.mjs';
import { selectDispatchable } from '../lib/schedule.mjs';
import { readyTasks } from '../lib/status.mjs';
import { openItems, parkedTasks } from '../lib/inbox.mjs';
import { notifyEvent } from '../lib/notify.mjs';

// Pick what to dispatch now. "rolling" (default): any ready task from any wave, critical path first, skipping
// tasks whose ownership overlaps a running lock or an earlier pick. "waves": the exact 1.5.0 path (first wave
// with a ready task only). Both return the same shape so ready/dispatch render one way.
//
// 1.10.0 capacity: the per-model caps (models.max_concurrent) count every running agent, task locks (the model
// recorded on the lock at dispatch, else the routing) and ad-hoc reservations alike. A task whose family is
// full spills down to the next cheaper family with room when it may (capacity.canSpill), else it is
// held_by_model. Ranking uses minutes (history-calibrated estimate plus verification) instead of complexity weights.
function schedule({ root, check, state, locks, config, max, parked = null, recovery = null }) {
  const scheduling = config.scheduling === 'waves' ? 'waves' : config.scheduling === 'speculative' ? 'speculative' : 'rolling';
  const level = (id) => (recovery ? recoveryLevel(recovery, id, state) : 0);
  // The model family of a task (for models.max_concurrent): the same routing the dispatch uses.
  const modelOf = (id) => {
    const task = taskById(check.plan, id);
    return familyOf(resolveModel(config, { agent: task?.agent, task, recoveryLevel: level(id) }).model);
  };
  // Whether (and how far down) a task may spill when its family is full.
  const spillOf = (id) => {
    const task = taskById(check.plan, id);
    const verdict = canSpill({ agent: task?.agent, task, recoveryLevel: level(id), config });
    return verdict.ok ? { floor: verdict.floor } : null;
  };
  const est = taskMinutes(root, config);
  const minutesOf = (task) => taskEstimateMs(task, est) / 60000 + est.verify_minutes;
  const reserved = loadReservations(root).map((r) => familyOf(r.model) ?? agentFamily(config, r.agent));
  const sel = selectDispatchable({ plan: check.plan, state, locks, config, max: scheduling !== 'waves' ? max : undefined, parked, modelOf, spillOf, minutesOf, reserved });
  if (scheduling !== 'waves') return { scheduling, est, ...sel };
  const ready = readyTasks(check.plan, state, locks);
  const freeSlots = Math.max(0, config.max_parallel_agents - locks.locks.length - reserved.length);
  const waveIndex = check.waves.findIndex((w) => w.some((id) => ready.includes(id)));
  const firstWave = waveIndex === -1 ? [] : check.waves[waveIndex];
  const limit = max === undefined ? freeSlots : Math.min(freeSlots, max);
  const dispatchable = firstWave.filter((id) => ready.includes(id) && !sel.parked.some((p) => p.task_id === id)).slice(0, limit);
  // "waves" is the 1.5.0 path: first-wave order, no per-model caps or spill-down.
  return { scheduling, est, dispatchable, ready, blocked_by_overlap: [], parked: sel.parked, free_slots: freeSlots, rank: sel.rank, critical_path: sel.critical_path, held_by_model: [], spilled: [], models: {} };
}

/**
 * The model of a task about to run: its routing ({ model, reason }) with the spill-down applied: the post-spill
 * family from the scheduler (`sel.models`), and the reason names the family it was spilled from and its cap.
 */
function modelFor(plan, id, sel, config, recovery, state) {
  const task = taskById(plan, id);
  const base = resolveModel(config, { agent: task?.agent, task, recoveryLevel: recoveryLevel(recovery, id, state) });
  const moved = (sel.spilled || []).find((x) => x.task_id === id);
  if (!moved) return base;
  return { model: moved.to, reason: `${base.reason}; spilled from ${moved.from} (cap ${moved.cap} reached)`, spilled_from: moved.from };
}

const waveOf = (check, id) => check.waves.findIndex((w) => w.includes(id)) + 1;
const overlapText = (blocked) => blocked.length
  ? `. Held back by ownership overlap: ${blocked.map((b) => `${b.task_id} (with ${b.conflicts_with.join(', ')})`).join(', ')}`
  : '';
const heldText = (held = []) => held.length
  ? `. Held back by model cap: ${held.map((h) => `${h.task_id} (${h.model} ${h.cap}/${h.cap})`).join(', ')}`
  : '';
const spilledText = (spilled = []) => spilled.length
  ? `. Spilled down (family full): ${spilled.map((x) => `${x.task_id} ${x.from}→${x.to} (cap ${x.cap})`).join(', ')}`
  : '';
const parkedText = (parked = []) => parked.length
  ? `. Parked (waiting for /ai-eos:decide): ${parked.map((p) => `${p.task_id} (${p.items.join(', ')})`).join(', ')}`
  : '';

/** One `overdue` notification per running task and lock (lib/notify.mjs; a no-op without channels). */
function notifyOverdue(root, config, state, annotated) {
  for (const l of annotated.filter((x) => x.overdue)) {
    notifyEvent(root, 'overdue', {
      key: `overdue:${state.workflow_id}:${l.task_id}:${l.acquired_at}`,
      title: `AI-EOS ${l.task_id} overdue`,
      text: `${l.task_id} has run ${l.elapsed_minutes}m, past ${config.overdue_factor} × its estimate of ${Math.round(l.estimate_ms / 60000)}m. Look at it with /ai-eos:status.`,
      config,
    });
  }
}

/** The budget sentence for the text output, when there is one. */
const budgetSuffix = (gate) => (gate?.text ? `. ${gate.text.replace(/\.$/, '')}` : '');

/**
 * Before a dispatch: release the unclaimed reservations past their `expires_at`, and the stale locks (no agent activity
 * for `stale_lock_minutes`) the way `lock release --stale` does (copied, not imported from cmd/lock.mjs): the lock goes,
 * an IN_PROGRESS task goes back to READY. Returns the released ids (task ids and reservation ids).
 */
function sweepStale(root, config) {
  const released = sweepExpiredReservations(root);
  const stale = annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config }).filter((l) => l.stale);
  for (const l of stale) {
    if (!removeLock(root, l.task_id, { action: 'stale' })) continue;
    released.push(l.task_id);
    if (taskState(loadState(root), l.task_id) === 'IN_PROGRESS') {
      setTaskState(root, l.task_id, 'READY', { actor: 'orchestrator', reason: `stale lock released after ${l.idle_minutes} minutes without activity` });
    }
  }
  return released;
}

/**
 * Settle the workflow once a dispatch has nothing to run and blocked work waits (lib/recovery.mjs
 * settleWorkflowAfterBlock). Loaded lazily, so this command still loads while that export is not there. Returns { state } or null.
 */
async function settleAfterBlock(root) {
  const mod = await import('../lib/recovery.mjs');
  return typeof mod.settleWorkflowAfterBlock === 'function' ? mod.settleWorkflowAfterBlock(root) : null;
}

export async function run({ root, args, flags, out }) {
  const [sub = 'ready'] = args;
  syncApprovalState(root);
  const { config } = loadConfig(root);
  // `tasks dispatch` frees what dead agents left behind first, so the scheduler below sees the released work.
  const released = sub === 'dispatch' ? sweepStale(root, config) : [];
  const releasedText = released.length ? `Released stale locks and expired reservations: ${released.join(', ')}.\n\n` : '';
  const check = planCheck(root, config);
  const state = loadState(root);
  if (sub === 'waves') {
    const data = {
      ok: check.ok,
      waves: check.waves.map((w) => w.map((id) => ({ task_id: id, state: taskState(state, id) }))),
      warnings: check.warnings,
    };
    out.print(check.waves.map((w, i) => `wave ${i + 1}: ${w.map((id) => `${id}[${taskState(state, id)}]`).join(', ')}`).join('\n') || 'no waves', data);
    return check.ok ? 0 : 1;
  }
  if (sub === 'ready') {
    const locks = loadLocks(root);
    // Respect ownership overlap: only a non-overlapping batch is dispatchable now, and only as many as
    // there are free parallel slots after running tasks.
    const recovery = loadRecovery(root);
    const sel = schedule({ root, check, state, locks, config, parked: parkedTasks(root), recovery });
    // The spending cap (lib/budget.mjs): reported here, enforced (and parked) by `tasks dispatch`.
    const budget = budgetGate(root, config, { park: false });
    if (budget.refuse) sel.dispatchable = [];
    const { ready, dispatchable, free_slots: freeSlots } = sel;
    // Model per dispatchable task: pass it as the Agent tool's `model` (omit when 'inherit'). A task spilled down
    // from a full family shows the family it will run on and why.
    const models = Object.fromEntries(dispatchable.map((id) => [id, modelFor(check.plan, id, sel, config, recovery, state)]));
    const routing = dispatchable.map((id) => `${id}→${models[id].model}`).join(', ');
    // Running tasks past overdue_factor × their estimate: the orchestrator looks at those agents.
    const annotated = locks.locks.length ? annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config, plan: check.plan }) : [];
    const overdue = annotated.filter((l) => l.overdue).map((l) => l.task_id);
    notifyOverdue(root, config, state, annotated);
    const overdueText = overdue.length
      ? `. OVERDUE: ${annotated.filter((l) => l.overdue).map((l) => `${l.task_id} (running ${l.elapsed_minutes}m, estimate ${Math.round(l.estimate_ms / 60000)}m)`).join(', ')}`
      : '';
    out.print(
      `Workflow ${state.state}. Ready: ${ready.join(', ') || 'none'}. Running: ${locks.locks.length}. Dispatch now (${freeSlots} free of ${config.max_parallel_agents} slots, ${sel.scheduling}): ${dispatchable.join(', ') || 'none'}${routing ? `. Models: ${routing}` : ''}${spilledText(sel.spilled)}${heldText(sel.held_by_model)}${overlapText(sel.blocked_by_overlap)}${parkedText(sel.parked)}${overdueText}${budgetSuffix(budget)}`,
      {
        state: state.state, ready, running: locks.locks.map((l) => l.task_id), free_slots: freeSlots, dispatchable, models, max_parallel_agents: config.max_parallel_agents,
        scheduling: sel.scheduling, critical_path: sel.critical_path, blocked_by_overlap: sel.blocked_by_overlap, parked: sel.parked, overdue,
        held_by_model: sel.held_by_model, spilled: sel.spilled,
        ...(budget.status && budget.status.level !== 'off' ? { budget: budget.status } : {}),
        ...(budget.refuse ? { reason: budget.reason } : {}),
      },
    );
    return 0;
  }
  if (sub === 'dispatch') {
    // One call per wave: lock every dispatchable task and return its packet and routed model, so the
    // orchestrator launches the Agent calls straight away (2N+1 engine calls become 1).
    const locks = loadLocks(root);
    if (locks.locks.length) {
      try { notifyOverdue(root, config, state, annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config, plan: check.plan })); } catch { /* notifications are best effort */ }
    }
    // The spending cap comes first: at 100 % under a valid autopilot policy nothing is dispatched (running agents
    // finish) and one `budget` decision is parked. Without autopilot or usage data it only warns.
    const budget = budgetGate(root, config);
    if (budget.refuse) {
      out.print(`${releasedText}Nothing to dispatch: ${budget.reason}. ${budget.text}`, {
        state: state.state, dispatches: [], errors: [], ready: [], free_slots: Math.max(0, config.max_parallel_agents - locks.locks.length),
        reason: budget.reason, budget: budget.status, item: budget.item ? { id: budget.item.id, status: budget.item.status } : null,
        scheduling: ['waves', 'speculative'].includes(config.scheduling) ? config.scheduling : 'rolling', critical_path: [], blocked_by_overlap: [], parked: [],
        released_stale: released,
      });
      return 0;
    }
    const max = flags.max ? Math.max(1, Number(flags.max) || 1) : undefined;
    const recovery = loadRecovery(root);
    const sel = schedule({ root, check, state, locks, config, max, parked: parkedTasks(root), recovery });
    const { ready, dispatchable, free_slots: freeSlots } = sel;
    const dispatches = [];
    const errors = [];
    for (const id of dispatchable) {
      const task = taskById(check.plan, id);
      const { model, reason, spilled_from: spilledFrom } = modelFor(check.plan, id, sel, config, recovery, loadState(root));
      try {
        acquireLock(root, task, { config, model, spilledFrom });
      } catch (err) {
        errors.push(`${id}: ${err.message}${err.details ? ` (${err.details.join('; ')})` : ''}`);
        continue;
      }
      const dispatch = {
        task_id: id, agent: task.agent, subagent_type: `ai-eos:${task.agent}`, model, ...(spilledFrom ? { spilled_from: spilledFrom } : {}), wave: waveOf(check, id), rank: sel.rank[id] ?? 0,
        critical: sel.critical_path.includes(id), estimate_ms: taskEstimateMs(task, sel.est), speculative: sel.speculative?.includes(id) ?? false, description: `${id}: ${task.title}`,
      };
      appendEvent(root, 'dispatch', { ...dispatch, scheduling: sel.scheduling });
      dispatches.push({ ...dispatch, model_reason: reason, ...dispatchPrompt(root, task, { config }) });
    }
    // What the scheduler held back this round, for `report timing` (events: held_by_model, blocked_by_overlap,
    // spilled; each { tasks: [...], scheduling }, written only when non-empty; `spilled` lists dispatched tasks only).
    const locked = new Set(dispatches.map((d) => d.task_id));
    const spilled = sel.spilled.filter((x) => locked.has(x.task_id));
    for (const [type, tasks] of [['held_by_model', sel.held_by_model], ['blocked_by_overlap', sel.blocked_by_overlap], ['spilled', spilled]]) {
      if (tasks.length) appendEvent(root, type, { tasks, scheduling: sel.scheduling });
    }
    const notes = [
      dispatches.length && sel.blocked_by_overlap.length ? overlapText(sel.blocked_by_overlap).slice(2) : '',
      heldText(sel.held_by_model).slice(2), spilledText(spilled).slice(2),
    ].filter(Boolean).map((n) => `\n\n${n}.`).join('');
    const text = dispatches.length
      ? dispatches.map((d) => `=== ${d.task_id} → Agent(subagent_type: "${d.subagent_type}", description: "${d.description}"${d.model !== 'inherit' ? `, model: "${d.model}"` : ''})\n${d.prompt}`).join('\n\n')
      : `Nothing to dispatch (ready: ${ready.join(', ') || 'none'}; running: ${locks.locks.length})${overlapText(sel.blocked_by_overlap)}${heldText(sel.held_by_model)}${parkedText(sel.parked)}.`;
    const budgetNote = budget.text ? `\n\n${budget.text}` : '';
    // Nothing to run, no agent running, and open items wait on the developer: the workflow settles (blocked, or not).
    let settled = null;
    if (!dispatchable.length && locks.locks.length === 0 && openItems(root).length) settled = await settleAfterBlock(root);
    out.print(`${releasedText}${text}${dispatches.length ? notes : ''}${errors.length ? `\n\nNot locked: ${errors.join('; ')}` : ''}${budgetNote}`, {
      state: loadState(root).state, dispatches, errors, ready, free_slots: freeSlots,
      scheduling: sel.scheduling, critical_path: sel.critical_path, blocked_by_overlap: sel.blocked_by_overlap, parked: sel.parked,
      held_by_model: sel.held_by_model, spilled,
      ...(budget.status && budget.status.level !== 'off' ? { budget: budget.status } : {}),
      released_stale: released,
      ...(settled ? { workflow_settled: settled.state } : {}),
    });
    return errors.length && !dispatches.length ? 1 : 0;
  }
  throw new UsageError('Usage: aieos tasks ready | aieos tasks waves | aieos tasks dispatch [--max N]');
}
