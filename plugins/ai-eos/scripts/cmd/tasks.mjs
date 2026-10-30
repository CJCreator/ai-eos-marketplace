import { loadConfig } from '../lib/config.mjs';
import { UsageError } from '../lib/errors.mjs';
import { loadLocks } from '../lib/locks.mjs';
import { planCheck } from '../lib/plan.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { loadState, taskState } from '../lib/state.mjs';
import { readyTasks } from '../lib/status.mjs';

export async function run({ root, args, out }) {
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
    const ready = readyTasks(check.plan, state, locks);
    // Respect ownership overlap within the ready set: only a non-overlapping batch is dispatchable now,
    // and only as many as there are free parallel slots after running tasks.
    const freeSlots = Math.max(0, config.max_parallel_agents - locks.locks.length);
    const firstWave = check.waves.find((w) => w.some((id) => ready.includes(id))) || [];
    const dispatchable = firstWave.filter((id) => ready.includes(id)).slice(0, freeSlots);
    out.print(
      `Workflow ${state.state}. Ready: ${ready.join(', ') || 'none'}. Running: ${locks.locks.length}. Dispatch now (${freeSlots} free of ${config.max_parallel_agents} slots): ${dispatchable.join(', ') || 'none'}`,
      { state: state.state, ready, running: locks.locks.map((l) => l.task_id), free_slots: freeSlots, dispatchable, max_parallel_agents: config.max_parallel_agents },
    );
    return 0;
  }
  throw new UsageError('Usage: aieos tasks ready | aieos tasks waves');
}
