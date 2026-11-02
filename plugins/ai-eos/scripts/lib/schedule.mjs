// Rolling scheduler: critical-path ranking and the dispatchable set across every wave.
// `scheduling: "waves"` (config) keeps the 1.5.0 first-wave-only behaviour in cmd/tasks.mjs; this module
// is what `"rolling"` uses. Everything here is pure and deterministic over (plan, state, locks, config).
import { anyOverlap, globsMayOverlap } from './glob.mjs';
import { WEIGHTS } from './progress.mjs';
import { taskState } from './state.mjs';
import { readyTasks } from './status.mjs';

const ANCHORED = { anchored: true };
const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

function weightOf(task) {
  return WEIGHTS[task?.complexity] ?? WEIGHTS.M;
}

function priorityOf(task) {
  return PRIORITY_RANK[task?.priority] ?? 9;
}

/**
 * Critical-path rank per task: its own complexity weight (XS 1, S 2, M 3, L 5, XL 8) plus the heaviest
 * chain of tasks that depend on it. With `state`, VERIFIED tasks weigh 0 (the remaining critical path).
 * Returns { rank: {task_id: weight}, path: [task_id...], length }. Cycles and unknown IDs contribute 0.
 */
export function criticalPath(plan, { state = null } = {}) {
  const tasks = (plan?.tasks || []).filter((t) => t && typeof t.task_id === 'string');
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const dependents = new Map(tasks.map((t) => [t.task_id, []]));
  for (const t of tasks) {
    for (const d of Array.isArray(t.depends_on) ? t.depends_on : []) {
      if (dependents.has(d) && d !== t.task_id) dependents.get(d).push(t.task_id);
    }
  }
  const own = (t) => (state && taskState(state, t.task_id) === 'VERIFIED' ? 0 : weightOf(t));
  const order = (a, b) => priorityOf(byId.get(a)) - priorityOf(byId.get(b)) || a.localeCompare(b);
  const rank = {};
  const next = {};
  const visiting = new Set();
  const visit = (id) => {
    if (id in rank) return rank[id];
    if (visiting.has(id)) return 0; // cycle: plan check reports it; contribute nothing here
    visiting.add(id);
    let best = 0;
    let bestId = null;
    for (const dep of [...dependents.get(id)].sort(order)) {
      const r = visit(dep);
      if (r > best) {
        best = r;
        bestId = dep;
      }
    }
    visiting.delete(id);
    rank[id] = own(byId.get(id)) + best;
    next[id] = bestId;
    return rank[id];
  };
  for (const t of tasks) visit(t.task_id);
  // Start from the heaviest task (ties: priority, then ID) and follow the heaviest dependent.
  const start = Object.keys(rank).sort((a, b) => rank[b] - rank[a] || order(a, b))[0] ?? null;
  const path = [];
  const seen = new Set();
  for (let id = start; id && !seen.has(id); id = next[id]) {
    seen.add(id);
    path.push(id);
  }
  return { rank, path, length: start ? rank[start] : 0 };
}

/** Every pair of globs from `a` and `b` that may match a common path (ANCHORED ownership semantics). */
export function overlappingGlobs(a = [], b = []) {
  const pairs = [];
  for (const x of a) for (const y of b) if (globsMayOverlap(x, y, ANCHORED)) pairs.push([x, y]);
  return pairs;
}

/**
 * Plan parallelism summary for `plan check`: { tasks, waves, max_width, critical_path, critical_length,
 * total_weight, speedup }, where speedup = total_weight / critical_length (ideal, unlimited slots).
 */
export function parallelism(plan, waves = []) {
  const tasks = (plan?.tasks || []).filter((t) => t && typeof t.task_id === 'string');
  const cp = criticalPath(plan);
  const total = tasks.reduce((n, t) => n + weightOf(t), 0);
  return {
    tasks: tasks.length,
    waves: waves.length,
    max_width: waves.reduce((m, w) => Math.max(m, w.length), 0),
    critical_path: cp.path,
    critical_length: cp.length,
    total_weight: total,
    speedup: cp.length ? Math.round((total / cp.length) * 100) / 100 : 0,
  };
}

/**
 * Tasks to dispatch now, from any wave. Candidates are ready tasks (dependencies VERIFIED, not locked)
 * sorted by critical-path rank (descending), then priority, then ID. A candidate is skipped when its
 * files_owned may overlap a running lock or a task already picked. The pick stops at free_slots
 * (max_parallel_agents minus running locks) and at `max` when given. A task held back by an open inbox
 * item (`parked`: { task_id: [D-NNN…] }, from inbox.parkedTasks) is skipped and reported; other tasks run.
 * Returns { dispatchable, ready, blocked_by_overlap: [{task_id, conflicts_with}], parked: [{task_id, items}],
 * free_slots, rank, critical_path }.
 */
export function selectDispatchable({ plan, state, locks, config, max, parked = null } = {}) {
  const running = locks?.locks || [];
  const ready = readyTasks(plan, state, { locks: running });
  const freeSlots = Math.max(0, (config?.max_parallel_agents ?? 1) - running.length);
  const limit = max === undefined || max === null ? freeSlots : Math.min(freeSlots, Math.max(0, Number(max) || 0));
  const cp = criticalPath(plan, { state });
  const byId = new Map((plan?.tasks || []).map((t) => [t.task_id, t]));
  const candidates = [...ready].sort((a, b) => (cp.rank[b] ?? 0) - (cp.rank[a] ?? 0)
    || priorityOf(byId.get(a)) - priorityOf(byId.get(b)) || a.localeCompare(b));
  const picked = [];
  const blocked = [];
  const held = [];
  for (const id of candidates) {
    if (parked && Array.isArray(parked[id]) && parked[id].length) {
      held.push({ task_id: id, items: [...parked[id]] });
      continue;
    }
    const owned = byId.get(id)?.files_owned || [];
    const conflicts = [
      ...running.filter((l) => anyOverlap(l.files_owned || [], owned, ANCHORED)).map((l) => l.task_id),
      ...picked.filter((p) => anyOverlap(byId.get(p)?.files_owned || [], owned, ANCHORED)),
    ];
    if (conflicts.length) {
      blocked.push({ task_id: id, conflicts_with: conflicts });
      continue;
    }
    if (picked.length < limit) picked.push(id);
  }
  return { dispatchable: picked, ready, blocked_by_overlap: blocked, parked: held, free_slots: freeSlots, rank: cp.rank, critical_path: cp.path };
}
