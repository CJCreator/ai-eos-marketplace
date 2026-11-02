import { loadConfig } from '../lib/config.mjs';
import { UsageError } from '../lib/errors.mjs';
import { appendEvent } from '../lib/events.mjs';
import { taskEstimateMs, taskMinutes } from '../lib/estimate.mjs';
import { annotateLocks, loadLocks } from '../lib/locks.mjs';
import { renderPacket } from '../lib/packet.mjs';
import { acquireLock } from './lock.mjs';
import { recoveryLevel, resolveModel } from '../lib/models.mjs';
import { taskById } from '../lib/plan.mjs';
import { loadRecovery } from '../lib/recovery.mjs';
import { planCheck } from '../lib/plan.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { loadState, taskState } from '../lib/state.mjs';
import { selectDispatchable } from '../lib/schedule.mjs';
import { readyTasks } from '../lib/status.mjs';
import { parkedTasks } from '../lib/inbox.mjs';

// Pick what to dispatch now. "rolling" (default): any ready task from any wave, critical path first, skipping
// tasks whose ownership overlaps a running lock or an earlier pick. "waves": the exact 1.5.0 path (first wave
// with a ready task only). Both return the same shape so ready/dispatch render one way.
function schedule({ check, state, locks, config, max, parked = null }) {
  const scheduling = config.scheduling === 'waves' ? 'waves' : 'rolling';
  const sel = selectDispatchable({ plan: check.plan, state, locks, config, max: scheduling === 'rolling' ? max : undefined, parked });
  if (scheduling === 'rolling') return { scheduling, ...sel };
  const ready = readyTasks(check.plan, state, locks);
  const freeSlots = Math.max(0, config.max_parallel_agents - locks.locks.length);
  const waveIndex = check.waves.findIndex((w) => w.some((id) => ready.includes(id)));
  const firstWave = waveIndex === -1 ? [] : check.waves[waveIndex];
  const limit = max === undefined ? freeSlots : Math.min(freeSlots, max);
  const dispatchable = firstWave.filter((id) => ready.includes(id) && !sel.parked.some((p) => p.task_id === id)).slice(0, limit);
  return { scheduling, dispatchable, ready, blocked_by_overlap: [], parked: sel.parked, free_slots: freeSlots, rank: sel.rank, critical_path: sel.critical_path };
}

const waveOf = (check, id) => check.waves.findIndex((w) => w.includes(id)) + 1;
const overlapText = (blocked) => blocked.length
  ? `. Held back by ownership overlap: ${blocked.map((b) => `${b.task_id} (with ${b.conflicts_with.join(', ')})`).join(', ')}`
  : '';
const parkedText = (parked = []) => parked.length
  ? `. Parked (waiting for /ai-eos:decide): ${parked.map((p) => `${p.task_id} (${p.items.join(', ')})`).join(', ')}`
  : '';

export async function run({ root, args, flags, out }) {
  const [sub = 'ready'] = args;
  syncApprovalState(root);
  const { config } = loadConfig(root);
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
    const sel = schedule({ check, state, locks, config, parked: parkedTasks(root) });
    const { ready, dispatchable, free_slots: freeSlots } = sel;
    // Model per dispatchable task: pass it as the Agent tool's `model` (omit when 'inherit').
    const recovery = loadRecovery(root);
    const models = Object.fromEntries(dispatchable.map((id) => {
      const task = taskById(check.plan, id);
      return [id, resolveModel(config, { agent: task?.agent, task, recoveryLevel: recoveryLevel(recovery, id, state) })];
    }));
    const routing = dispatchable.map((id) => `${id}→${models[id].model}`).join(', ');
    // Running tasks past overdue_factor × their estimate: the orchestrator looks at those agents.
    const annotated = locks.locks.length ? annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config, plan: check.plan }) : [];
    const overdue = annotated.filter((l) => l.overdue).map((l) => l.task_id);
    const overdueText = overdue.length
      ? `. OVERDUE: ${annotated.filter((l) => l.overdue).map((l) => `${l.task_id} (running ${l.elapsed_minutes}m, estimate ${Math.round(l.estimate_ms / 60000)}m)`).join(', ')}`
      : '';
    out.print(
      `Workflow ${state.state}. Ready: ${ready.join(', ') || 'none'}. Running: ${locks.locks.length}. Dispatch now (${freeSlots} free of ${config.max_parallel_agents} slots, ${sel.scheduling}): ${dispatchable.join(', ') || 'none'}${routing ? `. Models: ${routing}` : ''}${overlapText(sel.blocked_by_overlap)}${parkedText(sel.parked)}${overdueText}`,
      {
        state: state.state, ready, running: locks.locks.map((l) => l.task_id), free_slots: freeSlots, dispatchable, models, max_parallel_agents: config.max_parallel_agents,
        scheduling: sel.scheduling, critical_path: sel.critical_path, blocked_by_overlap: sel.blocked_by_overlap, parked: sel.parked, overdue,
      },
    );
    return 0;
  }
  if (sub === 'dispatch') {
    // One call per wave: lock every dispatchable task and return its packet and routed model, so the
    // orchestrator launches the Agent calls straight away (2N+1 engine calls become 1).
    const locks = loadLocks(root);
    const max = flags.max ? Math.max(1, Number(flags.max) || 1) : undefined;
    const sel = schedule({ check, state, locks, config, max, parked: parkedTasks(root) });
    const { ready, dispatchable, free_slots: freeSlots } = sel;
    const recovery = loadRecovery(root);
    const minutes = dispatchable.length ? taskMinutes(root, config) : null;
    const dispatches = [];
    const errors = [];
    for (const id of dispatchable) {
      const task = taskById(check.plan, id);
      try {
        acquireLock(root, task, { config });
      } catch (err) {
        errors.push(`${id}: ${err.message}${err.details ? ` (${err.details.join('; ')})` : ''}`);
        continue;
      }
      const { model, reason } = resolveModel(config, { agent: task.agent, task, recoveryLevel: recoveryLevel(recovery, id, loadState(root)) });
      const dispatch = { task_id: id, agent: task.agent, subagent_type: `ai-eos:${task.agent}`, model, wave: waveOf(check, id), rank: sel.rank[id] ?? 0, critical: sel.critical_path.includes(id), estimate_ms: taskEstimateMs(task, minutes), description: `${id}: ${task.title}` };
      appendEvent(root, 'dispatch', { ...dispatch, scheduling: sel.scheduling });
      dispatches.push({ ...dispatch, model_reason: reason, packet: renderPacket(root, task) });
    }
    const text = dispatches.length
      ? dispatches.map((d) => `=== ${d.task_id} → Agent(subagent_type: "${d.subagent_type}", description: "${d.description}"${d.model !== 'inherit' ? `, model: "${d.model}"` : ''})\n${d.packet}`).join('\n\n')
      : `Nothing to dispatch (ready: ${ready.join(', ') || 'none'}; running: ${locks.locks.length})${overlapText(sel.blocked_by_overlap)}${parkedText(sel.parked)}.`;
    const held = dispatches.length && sel.blocked_by_overlap.length ? `\n\n${overlapText(sel.blocked_by_overlap).slice(2)}.` : '';
    out.print(`${text}${held}${errors.length ? `\n\nNot locked: ${errors.join('; ')}` : ''}`, {
      state: loadState(root).state, dispatches, errors, ready, free_slots: freeSlots,
      scheduling: sel.scheduling, critical_path: sel.critical_path, blocked_by_overlap: sel.blocked_by_overlap, parked: sel.parked,
    });
    return errors.length && !dispatches.length ? 1 : 0;
  }
  throw new UsageError('Usage: aieos tasks ready | aieos tasks waves | aieos tasks dispatch [--max N]');
}
