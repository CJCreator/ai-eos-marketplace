// Workflow completion as one number: a weighted mean of the plan's tasks (weight = complexity) plus a
// fixed share for the phases after IN_PROGRESS, so the bar reaches 100 only at COMPLETED.
// Written to state.json as `progress` on every transition and check verdict; shown by `aieos state get`,
// the status skill and the live view. This module never imports state.mjs (state.mjs calls into it).
import { appendEvent } from './events.mjs';
import { buildCatalog, latestByCheck, listEvidence } from './checks.mjs';
import { loadConfig } from './config.mjs';
import { simulate, taskMinutes } from './estimate.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';

export const WEIGHTS = { XS: 1, S: 2, M: 3, L: 5, XL: 8 };
const TASK_SHARE = 85;
const DEFAULT_KEPT = 0.35;

function clamp01(v) {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

function passFraction(ids, latestEvidence) {
  const unique = [...new Set(ids)];
  if (!unique.length) return 0;
  const passed = unique.filter((id) => latestEvidence?.get?.(id)?.verdict === 'PASS').length;
  return passed / unique.length;
}

/** Progress of one task in 0..1 from its state (and, while running, its own passing checks). */
export function taskProgress(task, taskState, latestEvidence, previous) {
  switch (taskState) {
    case 'READY': return 0.05;
    case 'IN_PROGRESS': {
      const own = (task?.validation || []).map((v) => v?.check_id).filter(Boolean);
      return 0.35 + 0.25 * passFraction(own, latestEvidence);
    }
    case 'REPORTED': return 0.7;
    case 'VERIFIED': return 1;
    case 'FAILED':
    case 'BLOCKED': {
      const kept = previous?.tasks?.[task?.task_id]?.progress;
      return Number.isFinite(kept) ? clamp01(kept) : DEFAULT_KEPT;
    }
    default: return 0; // PENDING or unknown
  }
}

/**
 * Pure: { percent, phase, tasks: { [id]: { weight, progress } } } from the plan, the workflow state
 * record, the latest evidence per check (Map check_id -> evidence), the previously recorded progress
 * and the catalog's check ids (default: the plan's validation checks plus every check with evidence).
 */
export function computeProgress({ plan, state, latestEvidence = new Map(), previous = null, catalog = null } = {}) {
  const phase = state?.state || 'DRAFT';
  const tasks = {};
  let weighted = 0;
  let totalWeight = 0;
  for (const t of plan?.tasks || []) {
    if (!t || typeof t.task_id !== 'string') continue;
    const weight = WEIGHTS[t.complexity] ?? WEIGHTS.M;
    const progress = clamp01(taskProgress(t, state?.tasks?.[t.task_id]?.state || 'PENDING', latestEvidence, previous));
    tasks[t.task_id] = { weight, progress };
    weighted += weight * progress;
    totalWeight += weight;
  }
  const taskShare = totalWeight ? TASK_SHARE * (weighted / totalWeight) : 0;

  let percent;
  if (phase === 'COMPLETED') {
    percent = 100;
  } else if (phase === 'INTEGRATING') {
    percent = taskShare + 2.5;
  } else if (phase === 'VERIFYING' || phase === 'RECOVERING') {
    const checkIds = catalog || uniqueCheckIds(plan, [...latestEvidence.keys()]);
    percent = taskShare + 5 + 10 * passFraction(checkIds, latestEvidence);
  } else {
    percent = taskShare; // DRAFT … IN_PROGRESS, BLOCKED, FAILED
  }
  // Only COMPLETED shows 100: every earlier phase stops at 99.9 even when all checks already pass.
  percent = Math.round(Math.max(0, Math.min(phase === 'COMPLETED' ? 100 : 99.9, percent)) * 10) / 10;
  return { percent, phase, tasks };
}

/** The catalog's check ids: every task validation plus any check with evidence (config checks included). */
function uniqueCheckIds(plan, withEvidence) {
  const ids = new Set(withEvidence);
  for (const t of plan?.tasks || []) for (const v of t?.validation || []) if (v?.check_id) ids.add(v.check_id);
  return [...ids];
}

/**
 * Remaining run time in ms: the simulated makespan from `now` with the current task states and running
 * locks (lib/estimate.mjs). 0 at COMPLETED, null without a plan. Never throws.
 */
export function estimateEta(root, { plan, state, now = Date.now() } = {}) {
  if (state?.state === 'COMPLETED') return 0;
  if (!plan?.tasks?.length) return null;
  try {
    const { config } = loadConfig(root);
    const locks = readJson(workspace(root).locks, { locks: [] }) || { locks: [] };
    const est = taskMinutes(root, config);
    const scheduling = ['waves', 'speculative'].includes(config.scheduling) ? config.scheduling : 'rolling';
    return simulate({ plan, minutes: est.minutes, verify_minutes: est.verify_minutes, slots: config.max_parallel_agents, scheduling, state, locks, now, config }).makespan_ms;
  } catch {
    return null;
  }
}

/**
 * Recompute progress from the workspace, store it in state.json (`progress`, with `eta_ms`), append a
 * `progress` event when the integer percent changed, and return it. Never throws: progress is an observer.
 */
export function refreshProgress(root) {
  const ws = workspace(root);
  try {
    if (!readJson(ws.state, null)) return null;
    const { plan } = loadPlan(root);
    const latestEvidence = latestByCheck(listEvidence(root));
    let catalog = null;
    try { catalog = [...buildCatalog(root).keys()]; } catch { /* no plan or config yet: fall back to evidence */ }
    let changed = false;
    const progress = updateJson(ws.state, null, (state) => {
      if (!state) return null;
      const previous = state.progress || null;
      const next = computeProgress({ plan, state, latestEvidence, previous, catalog });
      const eta = estimateEta(root, { plan, state });
      changed = !previous || Math.floor(previous.percent) !== Math.floor(next.percent);
      state.progress = { ...next, at: nowIso(), eta_ms: eta };
      return state.progress;
    });
    if (progress && changed) appendEvent(root, 'progress', { percent: progress.percent, phase: progress.phase, eta_ms: progress.eta_ms });
    return progress;
  } catch {
    return null;
  }
}
