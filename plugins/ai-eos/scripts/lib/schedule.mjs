// Rolling scheduler: critical-path ranking and the dispatchable set across every wave.
// `scheduling: "waves"` (config) keeps the 1.5.0 first-wave-only behaviour in cmd/tasks.mjs; this module
// is what `"rolling"` uses, and `"speculative"` (1.9.0) adds tasks whose dependencies are only REPORTED. Everything here is pure and deterministic over (plan, state, locks, config).
import { anyOverlap, globsMayOverlap } from './glob.mjs';
import { familyOf, hasRoom, spillTarget } from './capacity.mjs';
import { modelCaps } from './models.mjs';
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

const SERIALIZE_MAX_TASKS = 200; // beyond this the pairwise ownership check is skipped (dependency edges only)
const overlapCache = new Map();

/** Pairs [idA, idB] (plan order) of tasks whose files_owned may overlap; cached per ownership signature (ids + globs). */
function overlapPairs(tasks) {
  const key = tasks.map((t) => `${t.task_id}\u0000${(Array.isArray(t.files_owned) ? t.files_owned : []).join('\u0001')}`).join('\u0002');
  if (overlapCache.has(key)) return overlapCache.get(key);
  const owned = tasks.map((t) => (Array.isArray(t.files_owned) ? t.files_owned : []));
  const pairs = [];
  for (let i = 0; i < tasks.length; i++) {
    if (!owned[i].length) continue;
    for (let j = i + 1; j < tasks.length; j++) {
      if (owned[j].length && anyOverlap(owned[i], owned[j], ANCHORED)) pairs.push([tasks[i].task_id, tasks[j].task_id]);
    }
  }
  if (overlapCache.size >= 8) overlapCache.delete(overlapCache.keys().next().value);
  overlapCache.set(key, pairs);
  return pairs;
}

/**
 * Critical-path rank per task: its own duration plus the heaviest chain of tasks that must follow it. A task's
 * duration is its complexity weight (XS 1, S 2, M 3, L 5, XL 8) or, with `minutesOf(task)`, its minutes (the
 * scheduler passes the history-calibrated estimate plus verification). With `state`, VERIFIED tasks weigh 0
 * (the remaining critical path). With `serialize` (the scheduler; off for plan check's parallelism summary),
 * tasks that cannot run together because their files_owned may overlap and no dependency orders them are chained
 * too: the one with the larger rank without the overlap goes first (ties: priority, then ID), so the pair counts
 * toward the path as the serial work it is. Deterministic; skipped above 200 tasks.
 * Returns { rank: {task_id: weight}, path: [task_id...], length }. Cycles and unknown IDs contribute 0.
 */
export function criticalPath(plan, { state = null, minutesOf = null, serialize = false } = {}) {
  const tasks = (plan?.tasks || []).filter((t) => t && typeof t.task_id === 'string');
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const dependents = new Map(tasks.map((t) => [t.task_id, []]));
  for (const t of tasks) {
    for (const d of Array.isArray(t.depends_on) ? t.depends_on : []) {
      if (dependents.has(d) && d !== t.task_id) dependents.get(d).push(t.task_id);
    }
  }
  const duration = (t) => {
    if (typeof minutesOf === 'function') {
      try {
        const v = Number(minutesOf(t));
        if (Number.isFinite(v) && v >= 0) return v;
      } catch { /* fall back to the weight */ }
    }
    return weightOf(t);
  };
  const own = (t) => (state && taskState(state, t.task_id) === 'VERIFIED' ? 0 : duration(t));
  const order = (a, b) => priorityOf(byId.get(a)) - priorityOf(byId.get(b)) || a.localeCompare(b);
  const solve = (edges) => {
    const rank = {};
    const next = {};
    const visiting = new Set();
    const visit = (id) => {
      if (id in rank) return rank[id];
      if (visiting.has(id)) return 0; // cycle: plan check reports it; contribute nothing here
      visiting.add(id);
      let best = 0;
      let bestId = null;
      for (const dep of [...edges.get(id)].sort(order)) {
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
    return { rank, next };
  };
  let { rank, next } = solve(dependents);
  if (serialize && tasks.length > 1 && tasks.length <= SERIALIZE_MAX_TASKS) {
    const live = (id) => !(state && taskState(state, id) === 'VERIFIED');
    const descendants = new Map();
    const reach = (id, seen = new Set()) => {
      if (descendants.has(id)) return descendants.get(id);
      const out = new Set();
      if (seen.has(id)) return out;
      seen.add(id);
      for (const d of dependents.get(id) || []) {
        out.add(d);
        for (const x of reach(d, seen)) out.add(x);
      }
      seen.delete(id);
      descendants.set(id, out);
      return out;
    };
    const merged = new Map([...dependents].map(([id, list]) => [id, [...list]]));
    let added = 0;
    for (const [a, b] of overlapPairs(tasks)) {
      if (!live(a) || !live(b) || reach(a).has(b) || reach(b).has(a)) continue;
      const diff = Math.round(rank[b] * 1000) - Math.round(rank[a] * 1000) || order(a, b); // negative: a first (larger rank)
      const [from, to] = diff <= 0 ? [a, b] : [b, a];
      merged.get(from).push(to);
      added++;
    }
    if (added) ({ rank, next } = solve(merged));
  }
  for (const id of Object.keys(rank)) rank[id] = Math.round(rank[id] * 1000) / 1000;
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
 * (max_parallel_agents minus running locks and ad-hoc reservations) and at `max` when given. A task held back by
 * an open inbox item (`parked`: { task_id: [D-NNN…] }, from inbox.parkedTasks) is skipped and reported; other tasks run.
 * With `config.scheduling === 'speculative'` (1.9.0, opt-in) a task whose dependencies are all REPORTED or
 * VERIFIED is a candidate too (speculativeCandidates): it ranks after every ordinary candidate, and it is also
 * held back when its ownership overlaps a REPORTED dependency's (that dependency may still be reworked).
 *
 * Per-model concurrency (1.10.0, models.max_concurrent):
 * - `modelOf(task_id)` names a task's model family (null: none, never capped); `reserved` lists the families of
 *   the running ad-hoc agents (reservations; null for an unknown family), which count against the caps and the
 *   overall ceiling like running tasks. A running lock counts against the family it runs on: its recorded
 *   `lock.model` (set at dispatch, so a spilled task counts against the family it was spilled to), else
 *   modelOf(lock.task_id).
 * - A candidate is processed in rank order, so the critical path gets the scarce slots. When its family is full
 *   it spills: `spillOf(task_id)` returns { floor } (the lowest family it may run on) or null when it must wait
 *   (P2, critical, recovery, XL...: capacity.canSpill), and capacity.spillTarget picks the next cheaper family
 *   with room. Without a target it is held_by_model, as before.
 * - `minutesOf(task)` (optional) ranks by minutes instead of the complexity weights; the ranking also chains tasks
 *   that serialize on overlapping files_owned (criticalPath `serialize`).
 *
 * A dispatch hold (`settleHold` = { check_id, paths } from checks.activeHold) stops dispatch of the tasks whose files_owned
 * overlap the held check's paths (every task when the check has no paths). The caller passes it only while it applies
 * (activeHold drops it once no running task can explain the check's failures), so it cannot outlive the work it waits for.
 *
 * Returns { dispatchable, ready, blocked_by_overlap: [{task_id, conflicts_with}], parked: [{task_id, items}],
 * free_slots, rank, critical_path, speculative: [task_id…] (the picked tasks that start speculatively),
 * held_by_model: [{task_id, model, cap}], spilled: [{task_id, from, to, cap}], models: {task_id: family} (the
 * family of every picked task whose model is a known family, after spill), held_by_settle: [{task_id, check_id}] }.
 */
export function selectDispatchable({ plan, state, locks, config, max, parked = null, modelOf = null, spillOf = null, minutesOf = null, reserved = [], settleHold = null } = {}) {
  const running = locks?.locks || [];
  const reservedFamilies = Array.isArray(reserved) ? reserved : [];
  const ready = readyTasks(plan, state, { locks: running });
  const spec = config?.scheduling === 'speculative' ? speculativeCandidates(plan, state, { locks: running }) : [];
  const specIds = new Set(spec.map((s) => s.task_id));
  const specDeps = new Map(spec.map((s) => [s.task_id, s.reported]));
  const freeSlots = Math.max(0, (config?.max_parallel_agents ?? 1) - running.length - reservedFamilies.length);
  const limit = max === undefined || max === null ? freeSlots : Math.min(freeSlots, Math.max(0, Number(max) || 0));
  const cp = criticalPath(plan, { state, minutesOf, serialize: true });
  const byId = new Map((plan?.tasks || []).map((t) => [t.task_id, t]));
  const candidates = [...ready, ...specIds].sort((a, b) => Number(specIds.has(a)) - Number(specIds.has(b))
    || (cp.rank[b] ?? 0) - (cp.rank[a] ?? 0)
    || priorityOf(byId.get(a)) - priorityOf(byId.get(b)) || a.localeCompare(b));
  const picked = [];
  const blocked = [];
  const held = [];
  const capped = [];
  const spilled = [];
  const models = {};
  const routed = typeof modelOf === 'function';
  const caps = routed ? modelCaps(config) : {};
  const inUse = {};
  const family = (id) => { try { return familyOf(modelOf(id)); } catch { return null; } };
  if (routed) {
    for (const l of running) {
      const f = familyOf(l?.model) ?? family(l.task_id);
      if (f) inUse[f] = (inUse[f] || 0) + 1;
    }
    for (const f of reservedFamilies) if (familyOf(f)) inUse[f] = (inUse[f] || 0) + 1;
  }
  const heldBySettle = [];
  for (const id of candidates) {
    if (settleHold && settleHoldCovers(settleHold, byId.get(id))) {
      heldBySettle.push({ task_id: id, check_id: settleHold.check_id });
      continue;
    }
    if (parked && Array.isArray(parked[id]) && parked[id].length) {
      held.push({ task_id: id, items: [...parked[id]] });
      continue;
    }
    const owned = byId.get(id)?.files_owned || [];
    const conflicts = [
      ...running.filter((l) => anyOverlap(l.files_owned || [], owned, ANCHORED)).map((l) => l.task_id),
      ...picked.filter((p) => anyOverlap(byId.get(p)?.files_owned || [], owned, ANCHORED)),
      ...(specDeps.get(id) || []).filter((d) => anyOverlap(byId.get(d)?.files_owned || [], owned, ANCHORED)),
    ];
    if (conflicts.length) {
      blocked.push({ task_id: id, conflicts_with: conflicts });
      continue;
    }
    if (picked.length < limit) {
      let f = routed ? family(id) : null;
      if (f && !hasRoom(f, inUse, caps)) {
        let target = null;
        if (typeof spillOf === 'function') {
          let verdict;
          try { verdict = spillOf(id); } catch { verdict = null; }
          if (verdict?.floor) target = spillTarget({ family: f, floor: verdict.floor, inUse, caps });
        }
        if (!target) {
          capped.push({ task_id: id, model: f, cap: caps[f] });
          continue;
        }
        spilled.push({ task_id: id, from: f, to: target, cap: caps[f] });
        f = target;
      }
      picked.push(id);
      if (f) {
        inUse[f] = (inUse[f] || 0) + 1;
        models[id] = f;
      }
    }
  }
  return {
    dispatchable: picked, ready, blocked_by_overlap: blocked, parked: held, free_slots: freeSlots, rank: cp.rank, critical_path: cp.path,
    speculative: picked.filter((id) => specIds.has(id)), held_by_model: capped, spilled, models, held_by_settle: heldBySettle,
  };
}

/** Does a dispatch hold stop this task? A held check without paths stops every task; otherwise the task's ownership must overlap them. */
function settleHoldCovers(hold, task) {
  const paths = Array.isArray(hold.paths) ? hold.paths : [];
  if (!paths.length) return true;
  return Boolean(anyOverlap(task?.files_owned || [], paths, ANCHORED));
}

const STARTABLE = ['PENDING', 'READY', 'FAILED'];

/**
 * Why `task` may or may not start speculatively (scheduling 'speculative'): every dependency is VERIFIED or
 * REPORTED, at least one is REPORTED, and each REPORTED dependency has only VERIFIED dependencies of its own
 * (speculation is one level deep, so a failure never cancels a chain of guesses). Pure.
 * Returns { ok, reported: [dep…], reasons: [text…] }; ok is false when every dependency is VERIFIED (not speculative).
 */
export function speculativeDeps(plan, state, task) {
  const byId = new Map((plan?.tasks || []).filter((t) => t?.task_id).map((t) => [t.task_id, t]));
  const reported = [];
  const reasons = [];
  for (const dep of Array.isArray(task?.depends_on) ? task.depends_on : []) {
    const s = taskState(state, dep);
    if (s === 'VERIFIED') continue;
    if (s !== 'REPORTED') {
      reasons.push(`Dependency ${dep} is ${s}, not VERIFIED or REPORTED`);
      continue;
    }
    const unverified = (byId.get(dep)?.depends_on || []).filter((d) => taskState(state, d) !== 'VERIFIED');
    if (unverified.length) reasons.push(`Dependency ${dep} is REPORTED but its own dependencies ${unverified.join(', ')} are not VERIFIED (speculation is one level deep)`);
    else reported.push(dep);
  }
  return { ok: !reasons.length && reported.length > 0, reported, reasons };
}

/**
 * Tasks that may start speculatively now: PENDING/READY/FAILED, not locked, and speculativeDeps ok.
 * Returns [{ task_id, reported: [dep…] }]. Pure.
 */
export function speculativeCandidates(plan, state, { locks = [] } = {}) {
  const locked = new Set((locks?.locks || locks || []).map((l) => l.task_id));
  const out = [];
  for (const t of plan?.tasks || []) {
    if (!t?.task_id || locked.has(t.task_id) || !STARTABLE.includes(taskState(state, t.task_id))) continue;
    const r = speculativeDeps(plan, state, t);
    if (r.ok) out.push({ task_id: t.task_id, reported: r.reported });
  }
  return out;
}
