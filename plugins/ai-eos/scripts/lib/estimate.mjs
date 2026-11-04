// Duration estimates (1.6.0, P7/P8): minutes per task complexity learned from earlier workflows, and a
// list-scheduling simulation of the real scheduler (lib/schedule.mjs) that turns a plan into a makespan.
// Used by `plan check` (estimate and time budget), `tasks dispatch` (estimate_ms per task), refreshProgress
// (progress.eta_ms) and annotateLocks (overdue). Everything except taskMinutes is pure.
//
// Import cycle note: progress.mjs -> estimate.mjs -> schedule.mjs -> state.mjs -> progress.mjs. Nothing here
// uses an import at load time, so the cycle is safe.
import fs from 'node:fs';
import path from 'node:path';
import { canSpill, familyOf } from './capacity.mjs';
import { readJson } from './io.mjs';
import { resolveModel } from './models.mjs';
import { workspace } from './paths.mjs';
import { computeWaves } from './plan.mjs';
import { selectDispatchable } from './schedule.mjs';

export const COMPLEXITIES = ['XS', 'S', 'M', 'L', 'XL'];
export const ESTIMATE_DEFAULTS = Object.freeze({ XS: 5, S: 10, M: 20, L: 35, XL: 60, verify_minutes: 2 });
export const MIN_SAMPLES = 3;
const MINUTE = 60000;

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function safeJson(file) {
  try {
    return readJson(file, null);
  } catch {
    return null;
  }
}

/**
 * Work durations (ms) of one workflow's tasks: every IN_PROGRESS -> REPORTED span in a task's state
 * history, keyed by the task's complexity in that workflow's tasks.json. Pure over (state, plan).
 */
export function durationSamples(state, plan) {
  const complexity = new Map((plan?.tasks || []).filter((t) => t?.task_id).map((t) => [t.task_id, t.complexity]));
  const out = [];
  for (const [id, rec] of Object.entries(state?.tasks || {})) {
    const c = complexity.get(id);
    if (!COMPLEXITIES.includes(c)) continue;
    let started = null;
    for (const h of Array.isArray(rec?.history) ? rec.history : []) {
      const at = Date.parse(h?.at);
      if (!Number.isFinite(at)) continue;
      if (h.to === 'IN_PROGRESS') {
        started = at;
        continue;
      }
      if (h.to === 'REPORTED' && started !== null && at >= started) out.push({ task_id: id, complexity: c, ms: at - started });
      started = null;
    }
  }
  return out;
}

/** State and plan of the current workflow plus every archived one (engineering/archive/<id>/.ai-eos/). */
function workflowRecords(root) {
  const ws = workspace(root);
  const records = [{ state: safeJson(ws.state), plan: safeJson(ws.tasks) }];
  const archive = path.join(ws.eng, 'archive');
  let dirs = [];
  try {
    dirs = fs.readdirSync(archive, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { /* no archive yet */ }
  for (const name of dirs.sort()) {
    const dot = path.join(archive, name, '.ai-eos');
    records.push({ state: safeJson(path.join(dot, 'state.json')), plan: safeJson(path.join(dot, 'tasks.json')) });
  }
  return records.filter((r) => r.state && r.plan);
}

/**
 * Minutes of agent work per complexity. A complexity with at least 3 recorded IN_PROGRESS -> REPORTED
 * durations (this workflow and the archived ones) uses their median; the others use config.estimates.
 * Returns { minutes: {XS..XL}, verify_minutes, source: 'history'|'defaults', samples, by_complexity:
 * {XS: {minutes, source, samples}} }. source is 'history' when any complexity comes from history.
 */
export function taskMinutes(root, config = {}) {
  const defaults = { ...ESTIMATE_DEFAULTS, ...(config?.estimates || {}) };
  const byC = Object.fromEntries(COMPLEXITIES.map((c) => [c, []]));
  try {
    for (const r of workflowRecords(root)) for (const s of durationSamples(r.state, r.plan)) byC[s.complexity].push(s.ms);
  } catch { /* history is a refinement; defaults always work */ }
  return minutesFromSamples(byC, defaults);
}

/** Pure core of taskMinutes: { XS: [ms...], ... } plus defaults -> the estimate record. */
export function minutesFromSamples(byC, defaults = ESTIMATE_DEFAULTS) {
  const minutes = {};
  const by = {};
  let total = 0;
  let fromHistory = false;
  for (const c of COMPLEXITIES) {
    const list = byC?.[c] || [];
    total += list.length;
    if (list.length >= MIN_SAMPLES) {
      minutes[c] = Math.round((median(list) / MINUTE) * 10) / 10;
      by[c] = { minutes: minutes[c], source: 'history', samples: list.length };
      fromHistory = true;
    } else {
      minutes[c] = Number(defaults[c] ?? ESTIMATE_DEFAULTS[c]);
      by[c] = { minutes: minutes[c], source: 'defaults', samples: list.length };
    }
  }
  return {
    minutes,
    verify_minutes: Number(defaults.verify_minutes ?? ESTIMATE_DEFAULTS.verify_minutes),
    source: fromHistory ? 'history' : 'defaults',
    samples: total,
    by_complexity: by,
  };
}

/** Agent work (no verification) for one task in ms. `minutes` is taskMinutes().minutes or a plain map. */
export function taskEstimateMs(task, minutes) {
  const m = minutes?.minutes || minutes || ESTIMATE_DEFAULTS;
  const v = m[task?.complexity] ?? m.M ?? ESTIMATE_DEFAULTS.M;
  return Math.round(Number(v) * MINUTE);
}

function normalize(plan) {
  return (plan?.tasks || []).filter((t) => t && typeof t.task_id === 'string').map((t) => ({
    ...t,
    depends_on: Array.isArray(t.depends_on) ? t.depends_on : [],
    files_owned: Array.isArray(t.files_owned) ? t.files_owned : [],
  }));
}

/**
 * Remaining work per task (ms, verification included) from the current state and running locks:
 * VERIFIED 0 (done); REPORTED verification only; IN_PROGRESS with a lock its work minus elapsed time
 * (never below 0) plus verification, already running; anything else the full duration.
 */
function initialWork({ tasks, minutes, verifyMs, state, locks, now }) {
  const lockById = new Map((locks?.locks || locks || []).map((l) => [l.task_id, l]));
  const work = new Map();
  const done = new Set();
  const inflight = [];
  for (const t of tasks) {
    const full = taskEstimateMs(t, minutes) + verifyMs;
    const s = state?.tasks?.[t.task_id]?.state || 'PENDING';
    const lock = lockById.get(t.task_id);
    if (s === 'VERIFIED') done.add(t.task_id);
    else if (s === 'REPORTED' && !lock) inflight.push({ id: t.task_id, end: verifyMs, slot: false });
    else if (lock) {
      const elapsed = Math.max(0, now - (Date.parse(lock.acquired_at) || now));
      inflight.push({ id: t.task_id, end: Math.max(0, taskEstimateMs(t, minutes) - elapsed) + verifyMs, slot: true });
    }
    work.set(t.task_id, full);
  }
  return { work, done, inflight };
}

/**
 * The model routing the scheduler uses, over plan tasks: { modelOf(id), spillOf(id) } built from resolveModel and
 * capacity.canSpill (first try: recovery level 0), so the simulation honours models.max_concurrent and the
 * spill-down like `tasks dispatch`. null without a project `config`: the legacy simulation ignores model caps.
 */
function routingOf(tasks, config) {
  if (!config || typeof config !== 'object') return null;
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  return {
    modelOf: (id) => familyOf(resolveModel(config, { agent: byId.get(id)?.agent, task: byId.get(id) }).model),
    spillOf: (id) => {
      const verdict = canSpill({ agent: byId.get(id)?.agent, task: byId.get(id), config });
      return verdict.ok ? { floor: verdict.floor } : null;
    },
  };
}

/**
 * Simulate the scheduler and return { makespan_ms, by_task: { id: { start_ms, end_ms } } } (times from now).
 * - rolling: event-driven list scheduling through selectDispatchable itself (critical path first, ownership
 *   overlap with running and picked tasks, `slots` agents);
 * - waves: computeWaves, a barrier after each wave, up to `slots` tasks of a wave at a time (wave order);
 * - serial: one agent, the sum of every task's remaining duration.
 * Each task takes minutes[complexity] plus `verify_minutes`. With `state` and `locks`, VERIFIED tasks are
 * done, REPORTED tasks only need verification and locked tasks keep running (elapsed time from acquired_at).
 * Tasks that can never start (cycle, unknown dependency) are left out of by_task.
 * With the project `config` (1.10.0) the rolling and speculative simulations honour models.max_concurrent and the
 * spill-down (a task whose family is full runs on a cheaper one when it may, or waits), like `tasks dispatch`;
 * without it the model caps are ignored. Ranking is by minutes, as the scheduler ranks.
 */
export function simulate({ plan, minutes, slots = 1, scheduling = 'rolling', state = null, locks = null, now = Date.now(), verify_minutes, config = null } = {}) {
  const tasks = normalize(plan);
  const m = minutes?.minutes || minutes || ESTIMATE_DEFAULTS;
  const verifyMs = Math.round(Number(verify_minutes ?? minutes?.verify_minutes ?? m.verify_minutes ?? ESTIMATE_DEFAULTS.verify_minutes) * MINUTE);
  const width = Math.max(1, Number(slots) || 1);
  const { work, done, inflight } = initialWork({ tasks, minutes: m, verifyMs, state, locks, now });
  const by = {};
  for (const f of inflight) by[f.id] = { start_ms: 0, end_ms: f.end };

  if (scheduling === 'serial') {
    // One agent: running work first, then everything else in wave order (dependencies need no gaps).
    let cursor = inflight.reduce((n, f) => n + f.end, 0);
    for (const id of computeWaves(tasks).waves.flat()) {
      if (done.has(id) || by[id]) continue;
      by[id] = { start_ms: cursor, end_ms: cursor + work.get(id) };
      cursor += work.get(id);
    }
    return { makespan_ms: cursor, by_task: by };
  }

  if (scheduling === 'waves') {
    const { waves } = computeWaves(tasks);
    let barrier = 0;
    for (const wave of waves) {
      const pending = wave.filter((id) => !done.has(id) && !by[id]);
      const running = wave.filter((id) => by[id]).map((id) => by[id].end_ms);
      if (!pending.length && !running.length) continue;
      // Slot heap: each slot's free time. Running tasks of this wave hold their slot until they end.
      const free = [...running.map((e) => Math.max(e, barrier)), ...Array(Math.max(0, width - running.length)).fill(barrier)];
      for (const id of pending) {
        free.sort((a, b) => a - b);
        const start = free.shift();
        by[id] = { start_ms: start, end_ms: start + work.get(id) };
        free.push(by[id].end_ms);
      }
      barrier = Math.max(barrier, ...wave.filter((id) => by[id]).map((id) => by[id].end_ms));
    }
    // Inflight tasks outside every wave (should not happen) still bound the makespan.
    return { makespan_ms: Math.max(barrier, ...Object.values(by).map((b) => b.end_ms), 0), by_task: by };
  }

  // speculative (1.9.0, X3): its own function below, so this one stays the rolling/waves/serial model.
  if (scheduling === 'speculative') return simulatePhased({ plan, minutes, slots, state, locks, now, verify_minutes, speculative: true, config });

  // rolling
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  let running = inflight.map((f) => ({ ...f }));
  let t = 0;
  const schedConfig = { ...(config && typeof config === 'object' ? { models: config.models, regulated: config.regulated } : {}), max_parallel_agents: width };
  const routing = routingOf(tasks, config);
  const minutesOf = (task) => (work.get(task.task_id) ?? taskEstimateMs(task, m) + verifyMs) / MINUTE;
  // The family a running task is on (after a spill-down), counted against its cap: recorded on real locks, set when simulated.
  const ranOn = new Map((locks?.locks || locks || []).filter((l) => familyOf(l?.model)).map((l) => [l.task_id, l.model]));
  for (let guard = 0; guard < tasks.length * 4 + 8; guard++) {
    const simState = { state: 'IN_PROGRESS', tasks: {} };
    for (const id of done) simState.tasks[id] = { state: 'VERIFIED' };
    for (const r of running) simState.tasks[r.id] = { state: r.slot ? 'IN_PROGRESS' : 'REPORTED' };
    const simLocks = { locks: running.filter((r) => r.slot).map((r) => ({ task_id: r.id, files_owned: byId.get(r.id)?.files_owned || [], ...(ranOn.has(r.id) ? { model: ranOn.get(r.id) } : {}) })) };
    const { dispatchable, models } = selectDispatchable({ plan: { tasks }, state: simState, locks: simLocks, config: schedConfig, minutesOf, ...(routing || {}) });
    for (const id of dispatchable) {
      const end = t + work.get(id);
      by[id] = { start_ms: t, end_ms: end };
      running.push({ id, end, slot: true });
      if (models[id]) ranOn.set(id, models[id]);
    }
    if (!running.length) break;
    t = Math.min(...running.map((r) => r.end));
    for (const r of running) if (r.end <= t) done.add(r.id);
    running = running.filter((r) => r.end > t);
  }
  return { makespan_ms: Math.max(0, ...Object.values(by).map((b) => b.end_ms)), by_task: by };
}

/**
 * Two-phase list scheduling (1.9.0): each task holds an agent slot for its work, is REPORTED, then holds the
 * slot for `verify_minutes` more and is VERIFIED (the same total as rolling). With `speculative`, the scheduler
 * is selectDispatchable under `scheduling: 'speculative'`, so a dependent may start while its dependencies are
 * only REPORTED; a speculative task is VERIFIED only once its dependencies are (it waits without a slot).
 * `fail`: task IDs whose first verification fails. Such a task is re-queued and re-done in full; every
 * speculative dependent that started on its report is cancelled at that moment (time lost = time it ran) and
 * re-queued. Without `speculative` and `fail` the result equals the rolling simulation.
 * Returns { makespan_ms, by_task: { id: { start_ms, end_ms, speculative? } }, cancelled: [{ task_id, dep,
 * at_ms, lost_ms }], speculative_starts }.
 */
export function simulatePhased({ plan, minutes, slots = 1, state = null, locks = null, now = Date.now(), verify_minutes, speculative = false, fail = [], config = null } = {}) {
  const tasks = normalize(plan);
  const m = minutes?.minutes || minutes || ESTIMATE_DEFAULTS;
  const verifyMs = Math.round(Number(verify_minutes ?? minutes?.verify_minutes ?? m.verify_minutes ?? ESTIMATE_DEFAULTS.verify_minutes) * MINUTE);
  const width = Math.max(1, Number(slots) || 1);
  const { work, done, inflight } = initialWork({ tasks, minutes: m, verifyMs, state, locks, now });
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const failing = new Set(fail);
  const by = {};
  const cancelled = [];
  const failed = new Set(); // failed verification once: back in the queue
  // running: { id, start, rep (work end), end (verification end), slot, spec: [deps it guessed on] }
  let running = inflight.map((f) => ({ id: f.id, start: 0, rep: f.slot ? Math.max(0, f.end - verifyMs) : 0, end: f.end, slot: f.slot, spec: [] }));
  for (const f of inflight) by[f.id] = { start_ms: 0, end_ms: f.end };
  let waiting = []; // speculative tasks whose own verification passed while a dependency was not yet VERIFIED
  let starts = 0;
  const schedConfig = { ...(config && typeof config === 'object' ? { models: config.models, regulated: config.regulated } : {}), max_parallel_agents: width, scheduling: speculative ? 'speculative' : 'rolling' };
  const routing = routingOf(tasks, config);
  const minutesOf = (task) => (work.get(task.task_id) ?? taskEstimateMs(task, m) + verifyMs) / MINUTE;
  // The family a running task is on (after a spill-down), counted against its cap: recorded on real locks, set when simulated.
  const ranOn = new Map((locks?.locks || locks || []).filter((l) => familyOf(l?.model)).map((l) => [l.task_id, l.model]));
  let t = 0;
  for (let guard = 0; guard < tasks.length * 12 + 16; guard++) {
    const simState = { state: 'IN_PROGRESS', tasks: {} };
    for (const id of failed) simState.tasks[id] = { state: 'FAILED' };
    for (const id of done) simState.tasks[id] = { state: 'VERIFIED' };
    for (const w of waiting) simState.tasks[w.id] = { state: 'REPORTED' };
    for (const r of running) simState.tasks[r.id] = { state: r.rep <= t ? 'REPORTED' : 'IN_PROGRESS' };
    const simLocks = { locks: running.filter((r) => r.slot).map((r) => ({ task_id: r.id, files_owned: byId.get(r.id)?.files_owned || [], ...(ranOn.has(r.id) ? { model: ranOn.get(r.id) } : {}) })) };
    const sel = selectDispatchable({ plan: { tasks }, state: simState, locks: simLocks, config: schedConfig, minutesOf, ...(routing || {}) });
    for (const id of sel.dispatchable) {
      if (sel.models[id]) ranOn.set(id, sel.models[id]);
      const isSpec = sel.speculative.includes(id);
      const spec = isSpec ? byId.get(id).depends_on.filter((d) => !done.has(d)) : [];
      failed.delete(id);
      const full = work.get(id);
      running.push({ id, start: t, rep: t + full - verifyMs, end: t + full, slot: true, spec });
      by[id] = { start_ms: t, end_ms: t + full, ...(isSpec ? { speculative: true } : {}) };
      if (isSpec) starts++;
    }
    if (!running.length && !waiting.length) break;
    const next = Math.min(...running.flatMap((r) => (r.rep > t ? [r.rep, r.end] : [r.end])), Infinity);
    if (!Number.isFinite(next)) break; // only waiting tasks left whose dependencies never verify
    t = next;
    // Verifications ending now: pass (VERIFIED, or waiting for its dependencies) or fail (re-queue, cancel guesses).
    for (const r of running.filter((x) => x.end <= t)) {
      if (failing.has(r.id)) {
        failing.delete(r.id);
        failed.add(r.id);
        delete by[r.id];
        const victims = new Set([r.id]);
        for (const list of [running, waiting]) {
          for (const v of list) {
            if (v.spec.some((d) => victims.has(d))) {
              victims.add(v.id);
              cancelled.push({ task_id: v.id, dep: r.id, at_ms: t, lost_ms: t - v.start });
              delete by[v.id];
            }
          }
        }
        running = running.filter((x) => !victims.has(x.id));
        waiting = waiting.filter((x) => !victims.has(x.id));
        continue;
      }
      running = running.filter((x) => x !== r);
      if (r.spec.every((d) => done.has(d))) done.add(r.id);
      else waiting.push(r);
    }
    // Waiting speculative tasks whose dependencies are all VERIFIED now.
    for (let changed = true; changed;) {
      changed = false;
      for (const w of [...waiting]) {
        if (w.spec.every((d) => done.has(d))) {
          done.add(w.id);
          by[w.id].end_ms = Math.max(by[w.id].end_ms, t);
          waiting = waiting.filter((x) => x !== w);
          changed = true;
        }
      }
    }
  }
  return { makespan_ms: Math.max(0, ...Object.values(by).map((b) => b.end_ms)), by_task: by, cancelled, speculative_starts: starts };
}

/**
 * The plan-check estimate: { rolling_ms, waves_ms, serial_ms, slots, minutes_per_complexity, verify_minutes,
 * source, samples, by_complexity }. Pass the project `config` (1.10.0) so the rolling and speculative figures
 * honour the per-model caps and the spill-down; without it they ignore them.
 */
export function planEstimate(plan, est, { slots = 1, config = null } = {}) {
  const base = { plan, minutes: est.minutes, verify_minutes: est.verify_minutes, slots, config };
  return {
    rolling_ms: simulate({ ...base, scheduling: 'rolling' }).makespan_ms,
    waves_ms: simulate({ ...base, scheduling: 'waves' }).makespan_ms,
    speculative_ms: simulate({ ...base, scheduling: 'speculative' }).makespan_ms,
    serial_ms: simulate({ ...base, scheduling: 'serial' }).makespan_ms,
    slots,
    minutes_per_complexity: est.minutes,
    verify_minutes: est.verify_minutes,
    source: est.source,
    samples: est.samples,
    by_complexity: est.by_complexity,
  };
}

/** `~1h10m`, `~45m`, `~0m` (rounded to whole minutes). */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / MINUTE));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `~${h}h${String(m).padStart(2, '0')}m` : `~${m}m`;
}

// ---------------------------------------------------------------- cost (1.9.0, item 7)

const COST_WEIGHT = { XS: 1, S: 2, M: 3, L: 5, XL: 8 };

/**
 * Cost samples (USD) of one workflow's tasks: usage.json `by_task[id].cost_usd` (the live view's proportional
 * split of the session cost) keyed by the task's complexity in that workflow's tasks.json. Pure over (usage, plan).
 */
export function costSamples(usage, plan) {
  const complexity = new Map((plan?.tasks || []).filter((t) => t?.task_id).map((t) => [t.task_id, t.complexity]));
  const out = [];
  for (const [id, u] of Object.entries(usage?.by_task || {})) {
    const c = complexity.get(id);
    const cost = Number(u?.cost_usd);
    if (COMPLEXITIES.includes(c) && Number.isFinite(cost) && cost > 0) out.push({ task_id: id, complexity: c, usd: cost });
  }
  return out;
}

/** Usage and plan of the current workflow plus every archived one (the same records as the time history). */
function usageRecords(root) {
  const ws = workspace(root);
  const records = [{ usage: safeJson(`${ws.dot}/usage.json`), plan: safeJson(ws.tasks) }];
  const archive = path.join(ws.eng, 'archive');
  let dirs = [];
  try {
    dirs = fs.readdirSync(archive, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { /* no archive yet */ }
  for (const name of dirs.sort()) {
    const dot = path.join(archive, name, '.ai-eos');
    records.push({ usage: safeJson(path.join(dot, 'usage.json')), plan: safeJson(path.join(dot, 'tasks.json')) });
  }
  return records.filter((r) => r.usage && r.plan);
}

/**
 * USD per complexity from cost samples: a complexity with at least 3 samples uses their median; the others scale
 * the median cost per complexity weight (XS 1 … XL 8) of all samples. null without any sample (no token history,
 * no cost estimate). Pure.
 */
export function usdFromSamples(byC) {
  const all = COMPLEXITIES.flatMap((c) => (byC?.[c] || []).map((usd) => usd / COST_WEIGHT[c]));
  if (!all.length) return null;
  const perWeight = median(all);
  const usd = {};
  const by = {};
  for (const c of COMPLEXITIES) {
    const list = byC?.[c] || [];
    if (list.length >= MIN_SAMPLES) {
      usd[c] = Math.round(median(list) * 10000) / 10000;
      by[c] = { usd: usd[c], source: 'history', samples: list.length };
    } else {
      usd[c] = Math.round(perWeight * COST_WEIGHT[c] * 10000) / 10000;
      by[c] = { usd: usd[c], source: 'scaled', samples: list.length };
    }
  }
  return { usd, by_complexity: by, samples: all.length };
}

/** USD per complexity learned from usage.json history (this workflow and the archived ones), or null. */
export function taskCosts(root) {
  const byC = Object.fromEntries(COMPLEXITIES.map((c) => [c, []]));
  try {
    for (const r of usageRecords(root)) for (const s of costSamples(r.usage, r.plan)) byC[s.complexity].push(s.usd);
  } catch { /* history is optional */ }
  return usdFromSamples(byC);
}

/** Estimated cost of a plan: the sum of its tasks' USD per complexity. { usd, samples, by_complexity } or null. */
export function planCost(plan, costs) {
  if (!costs) return null;
  const tasks = normalize(plan);
  const usd = tasks.reduce((n, t) => n + (costs.usd[t.complexity] ?? costs.usd.M ?? 0), 0);
  return { usd: Math.round(usd * 100) / 100, samples: costs.samples, by_complexity: costs.by_complexity };
}
