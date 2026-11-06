// Actionable work of the current workflow: what a turn ending now would leave undone. The Stop hook
// (hooks/scripts/stop.mjs) blocks once on it in the active states, so the orchestrator cannot stop with a
// task ready to dispatch, a report unsettled or a mandatory check failing with nothing recorded.
import { buildCatalog, latestByCheck, listEvidence } from './checks.mjs';
import { parkedTasks } from './inbox.mjs';
import { loadLocks } from './locks.mjs';
import { loadPlan } from './plan.mjs';
import { loadRecovery } from './recovery.mjs';
import { loadState, taskState } from './state.mjs';
import { readyTasks } from './status.mjs';

/**
 * Returns { dispatchable, settle, failing, blocked }:
 *   dispatchable: task ids readyTasks would dispatch that no open inbox item blocks;
 *   settle: task ids in state REPORTED (awaiting settlement);
 *   failing: mandatory check ids whose latest verdict is FAIL, that are not concurrent (a concurrent FAIL must be
 *            re-run, not recovered) and that have no open recovery record (status other than RESOLVED);
 *   blocked: reserved, always [].
 */
export function actionableWork(root) {
  const state = loadState(root);
  const { plan } = loadPlan(root);
  const held = parkedTasks(root);
  const dispatchable = state ? readyTasks(plan, state, loadLocks(root)).filter((id) => !held[id]) : [];
  const settle = state && plan?.tasks
    ? plan.tasks.map((t) => t.task_id).filter((id) => taskState(state, id) === 'REPORTED')
    : [];
  const catalog = buildCatalog(root);
  const tracked = new Set(loadRecovery(root).items.filter((i) => i.status !== 'RESOLVED').map((i) => i.check_id));
  const failing = new Set();
  for (const e of latestByCheck(listEvidence(root)).values()) {
    if (e.verdict === 'FAIL' && catalog.get(e.check_id)?.mandatory && !e.concurrent && !tracked.has(e.check_id)) failing.add(e.check_id);
  }
  return { dispatchable, settle, failing: [...failing], blocked: [] };
}
