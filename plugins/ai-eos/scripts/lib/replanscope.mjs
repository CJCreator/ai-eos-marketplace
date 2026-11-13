// Limits of an automatic re-plan (`aieos autopilot replan <TASK>`). The re-plan runs with the workflow RECOVERING and the
// plan files writable (guardctx.replanAllowance); these checks keep it small. At grant time the plan is fingerprinted;
// at `plan check --submit` the new plan may differ from it only in the replanned task and in tasks split out of it:
//   - every other existing task is unchanged and none was removed;
//   - a new task owns files only inside the replanned task's original files_owned and asks for no higher permission.
// Anything else is a plan-level reason: the plan is parked for the developer instead of auto-approved. The autopilot
// envelope (budget, estimate, task count, permission levels) is evaluated separately by evaluatePlan.
import crypto from 'node:crypto';
import { matchAny } from './glob.mjs';
import { loadPlan } from './plan.mjs';

const LEVELS = ['P1', 'P2'];

function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

const hashOf = (task) => crypto.createHash('sha256').update(stable(task)).digest('hex').slice(0, 16);

/** The scope recorded with the allowance: a hash of every task but the replanned one, and that task's ownership. */
export function captureReplanScope(root, taskId) {
  const tasks = loadPlan(root).plan?.tasks || [];
  const target = tasks.find((t) => t.task_id === taskId);
  return {
    others: Object.fromEntries(tasks.filter((t) => t.task_id !== taskId).map((t) => [t.task_id, hashOf(t)])),
    owned: [...(target?.files_owned || [])],
    permission_level: target?.permission_level ?? 'P1',
  };
}

/** Reasons the re-submitted plan is outside the re-plan's limits ([] when inside, or when no scope was recorded). */
export function replanScopeViolations(root, allowance) {
  const scope = allowance?.scope;
  if (!scope) return [];
  const tasks = loadPlan(root).plan?.tasks || [];
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const reasons = [];
  for (const [id, h] of Object.entries(scope.others || {})) {
    const t = byId.get(id);
    if (!t) reasons.push(`re-plan of ${allowance.task_id} removed ${id}`);
    else if (hashOf(t) !== h) reasons.push(`re-plan of ${allowance.task_id} changed ${id}`);
  }
  const known = new Set([...Object.keys(scope.others || {}), allowance.task_id]);
  const rank = (p) => Math.max(0, LEVELS.indexOf(p ?? 'P1'));
  for (const t of tasks) {
    if (known.has(t.task_id)) continue;
    const outside = (t.files_owned || []).filter((f) => !matchAny(f, scope.owned || []));
    if (outside.length) reasons.push(`re-plan of ${allowance.task_id} added ${t.task_id} owning files outside the original task (${outside.slice(0, 3).join(', ')})`);
    if (scope.permission_level && rank(t.permission_level) > rank(scope.permission_level)) reasons.push(`re-plan of ${allowance.task_id} added ${t.task_id} with a higher permission level than the original task`);
  }
  const target = byId.get(allowance.task_id);
  if (target && scope.permission_level && rank(target.permission_level) > rank(scope.permission_level)) reasons.push(`re-plan of ${allowance.task_id} raised its permission level`);
  return reasons;
}
