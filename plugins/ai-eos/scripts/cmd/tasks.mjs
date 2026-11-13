import { loadReservations, sweepExpiredReservations } from '../lib/adhoc.mjs';
import { budgetGate } from '../lib/budget.mjs';
import { activeHold } from '../lib/checks.mjs';
import { agentFamily, canSpill, familyOf } from '../lib/capacity.mjs';
import { loadConfig } from '../lib/config.mjs';
import { UsageError } from '../lib/errors.mjs';
import { appendEvent } from '../lib/events.mjs';
import { taskEstimateMs, taskMinutes } from '../lib/estimate.mjs';
import { annotateLocks, loadLocks } from '../lib/locks.mjs';
import { dispatchPrompt } from '../lib/packet.mjs';
import { acquireLock, sweepStaleLocks, sweepZombieLocks, unclaimedLocks } from './lock.mjs';
import { recoveryLevel, resolveModel } from '../lib/models.mjs';
import { taskById } from '../lib/plan.mjs';
import { loadRecovery } from '../lib/recovery.mjs';
import { planCheck } from '../lib/plan.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { loadState, taskState } from '../lib/state.mjs';
import { selectDispatchable } from '../lib/schedule.mjs';
import { readyTasks } from '../lib/status.mjs';
import { parkedTasks } from '../lib/inbox.mjs';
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
  // A check whose concurrent FAILs repeated holds the tasks that overlap it; activeHold drops the hold once no running task can explain it.
  const settleHold = activeHold(root, locks);
  const sel = selectDispatchable({ plan: check.plan, state, locks, config, max: scheduling !== 'waves' ? max : undefined, parked, modelOf, spillOf, minutesOf, reserved, settleHold });
  if (scheduling !== 'waves') return { scheduling, est, ...sel };
  const ready = readyTasks(check.plan, state, locks);
  const freeSlots = Math.max(0, config.max_parallel_agents - locks.locks.length - reserved.length);
  const waveIndex = check.waves.findIndex((w) => w.some((id) => ready.includes(id)));
  const firstWave = waveIndex === -1 ? [] : check.waves[waveIndex];
  const limit = max === undefined ? freeSlots : Math.min(freeSlots, max);
  const dispatchable = firstWave.filter((id) => ready.includes(id) && !sel.parked.some((p) => p.task_id === id) && !sel.held_by_settle.some((h) => h.task_id === id)).slice(0, limit);
  // "waves" is the 1.5.0 path: first-wave order, no per-model caps or spill-down.
  return { scheduling, est, dispatchable, ready, blocked_by_overlap: [], parked: sel.parked, free_slots: freeSlots, rank: sel.rank, critical_path: sel.critical_path, held_by_model: [], spilled: [], models: {}, held_by_settle: sel.held_by_settle };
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
const settleText = (held = []) => held.length
  ? `. Held after repeated concurrent FAILs (released when the overlapping running tasks finish or the check passes): ${held.map((h) => `${h.task_id} (${h.check_id})`).join(', ')}`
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

export async function run({ root, args, flags, out }) {
  const [sub = 'ready'] = args;
  syncApprovalState(root);
  const { config } = loadConfig(root);
  const check = planCheck(root, config);
  let state = loadState(root);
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
      `Workflow ${state.state}. Ready: ${ready.join(', ') || 'none'}. Running: ${locks.locks.length}. Dispatch now (${freeSlots} free of ${config.max_parallel_agents} slots, ${sel.scheduling}): ${dispatchable.join(', ') || 'none'}${routing ? `. Models: ${routing}` : ''}${spilledText(sel.spilled)}${heldText(sel.held_by_model)}${settleText(sel.held_by_settle)}${overlapText(sel.blocked_by_overlap)}${parkedText(sel.parked)}${overdueText}${budgetSuffix(budget)}`,
      {
        state: state.state, ready, running: locks.locks.map((l) => l.task_id), free_slots: freeSlots, dispatchable, models, max_parallel_agents: config.max_parallel_agents,
        scheduling: sel.scheduling, critical_path: sel.critical_path, blocked_by_overlap: sel.blocked_by_overlap, parked: sel.parked, overdue,
        held_by_model: sel.held_by_model, held_by_settle: sel.held_by_settle, spilled: sel.spilled,
        ...(budget.status && budget.status.level !== 'off' ? { budget: budget.status } : {}),
        ...(budget.refuse ? { reason: budget.reason } : {}),
      },
    );
    return 0;
  }
  if (sub === 'dispatch') {
    // One call per wave: lock every dispatchable task and return its packet and routed model, so the
    // orchestrator launches the Agent calls straight away (2N+1 engine calls become 1).
    // A lock whose task is REPORTED, VERIFIED, FAILED or BLOCKED is a zombie (a crash between the state change and the
    // lock release): drop it first, it would hold a slot and its files for nothing.
    const zombies = sweepZombieLocks(root);
    // Reservations nobody claimed within ten minutes, and locks of agents that are gone (never one known to be alive in
    // this session), would hold slots and files for nothing: free them before selecting.
    let releasedStale = [];
    try {
      releasedStale = [...sweepExpiredReservations(root), ...sweepStaleLocks(root, config).map((r) => r.task_id)];
    } catch { /* the sweep is housekeeping: a failure must not stop dispatch */ }
    if (releasedStale.length) state = loadState(root);
    const locks = loadLocks(root);
    if (locks.locks.length) {
      try { notifyOverdue(root, config, state, annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config, plan: check.plan })); } catch { /* notifications are best effort */ }
    }
    // The spending cap comes first: at 100 % under a valid autopilot policy nothing is dispatched (running agents
    // finish) and one `budget` decision is parked. Without autopilot or usage data it only warns.
    const budget = budgetGate(root, config);
    if (budget.refuse) {
      out.print(`Nothing to dispatch: ${budget.reason}. ${budget.text}`, {
        state: state.state, dispatches: [], errors: [], ready: [], free_slots: Math.max(0, config.max_parallel_agents - locks.locks.length),
        reason: budget.reason, budget: budget.status, item: budget.item ? { id: budget.item.id, status: budget.item.status } : null,
        scheduling: ['waves', 'speculative'].includes(config.scheduling) ? config.scheduling : 'rolling', critical_path: [], blocked_by_overlap: [], parked: [],
      });
      return 0;
    }
    const max = flags.max ? Math.max(1, Number(flags.max) || 1) : undefined;
    const recovery = loadRecovery(root);
    const sel = schedule({ root, check, state, locks, config, max, parked: parkedTasks(root), recovery });
    const { ready, dispatchable, free_slots: freeSlots } = sel;
    // Locks of this session that no agent has claimed (the orchestrator stopped between this command and launching its
    // Agent calls): launch them again with the same prompt; they are not locked a second time.
    const relaunch = unclaimedLocks(root).map((l) => {
      const task = taskById(check.plan, l.task_id);
      if (!task) return null;
      const routed = resolveModel(config, { agent: task.agent, task, recoveryLevel: recoveryLevel(recovery, l.task_id, loadState(root)) });
      return {
        task_id: l.task_id, agent: task.agent, subagent_type: `ai-eos:${task.agent}`, model: l.model || routed.model, model_reason: l.model ? `recorded on the lock at dispatch (${l.model})` : routed.reason,
        wave: waveOf(check, l.task_id), rank: sel.rank[l.task_id] ?? 0, critical: sel.critical_path.includes(l.task_id), estimate_ms: taskEstimateMs(task, sel.est),
        speculative: Boolean(l.speculative), relaunch: true, acquired_at: l.acquired_at, description: `${l.task_id}: ${task.title}`, ...dispatchPrompt(root, task, { config }),
      };
    }).filter(Boolean);
    for (const r of relaunch) appendEvent(root, 'dispatch', { task_id: r.task_id, agent: r.agent, subagent_type: r.subagent_type, model: r.model, wave: r.wave, rank: r.rank, critical: r.critical, scheduling: sel.scheduling, description: r.description, relaunch: true });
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
      ...dispatches.filter((d) => d.partial_work_note).map((d) => `${d.partial_work_note.replace(/\.$/, '')} (its packet carries the files, not the revert hint)`),
    ].filter(Boolean).map((n) => `\n\n${n}.`).join('');
    const launchLine = (d) => `=== ${d.task_id} → Agent(subagent_type: "${d.subagent_type}", description: "${d.description}"${d.model !== 'inherit' ? `, model: "${d.model}"` : ''})\n${d.prompt}`;
    const relaunchText = relaunch.length
      ? `RELAUNCH (locked by an earlier \`tasks dispatch\` of this session, no agent has claimed ${relaunch.map((r) => r.task_id).join(', ')}; launch them now with these prompts, they are not locked again):\n\n${relaunch.map(launchLine).join('\n\n')}${dispatches.length ? '\n\n' : ''}`
      : '';
    const zombieNote = zombies.length ? `\n\n${zombies.map((z) => `Dropped the lock of ${z.task_id} (${z.state}: its agent is done)${z.partial_work ? `. ${z.partial_work}` : ''}`).join('\n')}` : '';
    const text = dispatches.length
      ? dispatches.map((d) => `=== ${d.task_id} → Agent(subagent_type: "${d.subagent_type}", description: "${d.description}"${d.model !== 'inherit' ? `, model: "${d.model}"` : ''})\n${d.prompt}`).join('\n\n')
      : `${relaunch.length ? '' : 'Nothing to dispatch '}${relaunch.length ? '' : `(ready: ${ready.join(', ') || 'none'}; running: ${locks.locks.length})${overlapText(sel.blocked_by_overlap)}${heldText(sel.held_by_model)}${settleText(sel.held_by_settle)}${parkedText(sel.parked)}.`}`;
    const budgetNote = budget.text ? `\n\n${budget.text}` : '';
    out.print(`${relaunchText}${text}${dispatches.length ? notes : ''}${errors.length ? `\n\nNot locked: ${errors.join('; ')}` : ''}${zombieNote}${releasedStale.length ? `\n\nReleased stale locks and expired reservations: ${releasedStale.join(', ')}.` : ''}${budgetNote}`, {
      state: loadState(root).state, dispatches, relaunch, zombies, released_stale: releasedStale, errors, ready, free_slots: freeSlots,
      scheduling: sel.scheduling, critical_path: sel.critical_path, blocked_by_overlap: sel.blocked_by_overlap, parked: sel.parked,
      held_by_model: sel.held_by_model, held_by_settle: sel.held_by_settle, spilled,
      ...(budget.status && budget.status.level !== 'off' ? { budget: budget.status } : {}),
    });
    return errors.length && !dispatches.length && !relaunch.length ? 1 : 0;
  }
  throw new UsageError('Usage: aieos tasks ready | aieos tasks waves | aieos tasks dispatch [--max N]');
}
