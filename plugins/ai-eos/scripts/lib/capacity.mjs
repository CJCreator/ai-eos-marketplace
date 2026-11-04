// Capacity ledger and spill-down (1.10.0). Pure: no I/O, deterministic over its inputs.
//
// Every agent kind counts against the per-model caps (`models.max_concurrent`): task agents (running locks),
// and the ad-hoc analysts, planners and reviewers (reservations, lib/adhoc.mjs). When a family is full, work that
// may run on a cheaper model spills down to the NEXT cheaper family with room instead of waiting, never below its
// floor and never when it must not (P2, critical, recovery, regulated review, XL...). Everything that decides
// that lives here so the task scheduler (lib/schedule.mjs), `aieos lock reserve` (cmd/lock.mjs) and the
// duration simulation (lib/estimate.mjs) apply the same rule.
import { IMPLEMENTATION_AGENTS } from './agents.mjs';
import { MODEL_DEFAULTS, modelCaps, resolveModel } from './models.mjs';

/**
 * Capped model families, strongest (most expensive) first. A local order: LADDER (models.mjs, haiku < sonnet <
 * opus) is the recovery escalation ladder and stays as it is. Any other model value (`inherit`, a full model ID)
 * belongs to no family: it is never capped and never spills.
 */
export const FAMILY_ORDER = Object.freeze(['fable', 'opus', 'sonnet', 'haiku']);

/** Agents whose review of a regulated project never spills (they must stay on the strong model). */
export const REGULATED_NO_SPILL = Object.freeze(['security-engineer', 'code-reviewer']);

/** The family of a model value, or null (`inherit`, a full model ID, nothing). */
export function familyOf(model) {
  return FAMILY_ORDER.includes(model) ? model : null;
}

/** The family an agent resolves to by default (no task): what an ad-hoc reservation without a recorded model counts as. */
export function agentFamily(config, agent) {
  try { return familyOf(resolveModel(config, { agent }).model); } catch { return null; }
}

/** `models.spill` merged over the defaults (a partial config keeps the other defaults). */
export function spillConfig(config) {
  const d = MODEL_DEFAULTS.spill;
  const c = config?.models?.spill || {};
  return {
    enabled: c.enabled !== false,
    floor_by_complexity: { ...d.floor_by_complexity, ...(c.floor_by_complexity || {}) },
    floor_by_agent: { ...d.floor_by_agent, ...(c.floor_by_agent || {}) },
  };
}

/** True when `family` can take one more agent: it has no cap of its own, or fewer agents than its cap. */
export function hasRoom(family, inUse = {}, caps = {}) {
  return caps[family] === undefined || (inUse[family] || 0) < caps[family];
}

/**
 * Where work that found `family` full may run instead: the next cheaper family with room (fable > opus > sonnet >
 * haiku), never below `floor`. null when `family` or `floor` is no family, when nothing at or above the floor is
 * cheaper than `family`, or when every candidate is full too (the work waits). The caller checks that `family` is
 * full; `inUse` is { family: running agents } and `caps` is modelCaps(config).
 */
export function spillTarget({ family, floor, inUse = {}, caps = {} } = {}) {
  const from = FAMILY_ORDER.indexOf(family);
  const lowest = FAMILY_ORDER.indexOf(floor);
  if (from < 0 || lowest < 0) return null;
  for (let i = from + 1; i <= lowest; i++) {
    if (hasRoom(FAMILY_ORDER[i], inUse, caps)) return FAMILY_ORDER[i];
  }
  return null;
}

/**
 * May this dispatch run on a cheaper model when its family is full? Returns { ok, floor, reason }: floor is the
 * lowest family it may spill to (null when it must wait).
 *
 * Never spills (waits for its own model): spill disabled (models.spill.enabled=false) or routing disabled; P2
 * (sensitive) tasks; `critical` priority; recovery work (recoveryLevel > 0: it was already escalated); security
 * and code review of a `regulated` project; an agent pinned in models.agents (an explicit choice); and any agent
 * whose floor is null or unknown. Floors: an agent listed in floor_by_agent uses that (the analysts, planners
 * and reviewers, and release-engineer: null); otherwise an implementation task uses floor_by_complexity of its
 * complexity (XS/S/M haiku, L sonnet, XL opus = waits). The code-reviewer spills only for a small, non-sensitive
 * review scope (`scope: 'small'` or { small: true }); an unknown scope waits.
 * @param {{ agent: string, task?: object|null, recoveryLevel?: number, config?: object|null, scope?: string|{small?: boolean}|null }} p
 */
export function canSpill({ agent, task = null, recoveryLevel = 0, config = null, scope = null } = {}) {
  const spill = spillConfig(config);
  const no = (reason) => ({ ok: false, floor: null, reason });
  if (config?.models?.enabled === false) return no('model routing disabled (models.enabled=false)');
  if (!spill.enabled) return no('spill disabled (models.spill.enabled=false)');
  if (task?.permission_level === 'P2') return no('P2 (sensitive) work waits for its own model');
  if (task?.priority === 'critical') return no('critical-priority work waits for its own model');
  if (recoveryLevel > 0) return no('recovery work waits for the model it escalated to');
  if (config?.regulated && REGULATED_NO_SPILL.includes(agent)) return no(`${agent} of a regulated project waits for its own model`);
  if (config?.models?.agents?.[agent]) return no(`${agent} is pinned by models.agents`);
  let floor = null;
  if (Object.hasOwn(spill.floor_by_agent, agent)) floor = spill.floor_by_agent[agent];
  else if (task && IMPLEMENTATION_AGENTS.includes(agent)) floor = spill.floor_by_complexity[task.complexity] ?? spill.floor_by_complexity.M;
  if (!familyOf(floor)) return no(`${agent}${task?.complexity ? ` ${task.complexity}` : ''} never spills (no floor)`);
  if (agent === 'code-reviewer' && !(scope === 'small' || scope?.small === true)) return no('a review spills only for a small, non-sensitive scope');
  return { ok: true, floor, reason: `may spill down to ${floor}` };
}

/**
 * Agents running per family: running task locks (their recorded `model`, else lockFamily(lock)) plus ad-hoc
 * reservations (their recorded `model`, else reservationFamily(reservation): the agent's default). An agent whose
 * family is unknown counts toward `total` only. Returns { by_family: { opus: 2, … }, total }.
 */
export function countInUse({ locks = [], reservations = [], lockFamily = () => null, reservationFamily = () => null } = {}) {
  const byFamily = {};
  let total = 0;
  const count = (family) => {
    total++;
    if (family) byFamily[family] = (byFamily[family] || 0) + 1;
  };
  for (const l of locks) count(familyOf(l?.model) ?? safe(lockFamily, l));
  for (const r of reservations) count(familyOf(r?.model) ?? safe(reservationFamily, r));
  return { by_family: byFamily, total };
}

function safe(fn, arg) {
  try { return familyOf(fn(arg)); } catch { return null; }
}

/**
 * Admit one ad-hoc agent (analyst, planner, reviewer) against the ledger, or queue it. `ledger` is
 * { by_family, total } (countInUse) and is updated in place when the agent is admitted, so a batch is admitted
 * one after the other against the capacity the earlier ones took. `model` (a family, `inherit` or a full model ID)
 * defaults to the agent's routed model. A full family spills down when canSpill allows it.
 * Returns { ok: true, model, spilled_from? } or { ok: false, reason, model, cap, in_use }.
 * @param {{ by_family: object, total: number }} ledger
 * @param {{ agent: string, model?: string|null, scope?: string|object|null }} request
 * @param {object} config  project config (models, regulated, max_parallel_agents)
 */
export function admit(ledger, { agent, model = null, scope = null } = {}, config = null) {
  const wanted = model || resolveModel(config, { agent }).model;
  const ceiling = Number.isInteger(config?.max_parallel_agents) ? config.max_parallel_agents : null;
  if (ceiling !== null && ledger.total >= ceiling) {
    return { ok: false, model: wanted, cap: null, in_use: ledger.total, reason: `the overall ceiling max_parallel_agents (${ceiling}) is reached (${ledger.total} agents running)` };
  }
  const caps = modelCaps(config);
  const family = familyOf(wanted);
  const take = (m) => {
    ledger.total += 1;
    if (familyOf(m)) ledger.by_family[m] = (ledger.by_family[m] || 0) + 1;
  };
  if (!family || hasRoom(family, ledger.by_family, caps)) {
    take(wanted);
    return { ok: true, model: wanted };
  }
  const verdict = canSpill({ agent, config, scope });
  const target = verdict.ok ? spillTarget({ family, floor: verdict.floor, inUse: ledger.by_family, caps }) : null;
  if (target) {
    take(target);
    return { ok: true, model: target, spilled_from: family };
  }
  const inUse = ledger.by_family[family] || 0;
  const why = verdict.ok ? `no cheaper model down to ${verdict.floor} has room` : verdict.reason;
  return { ok: false, model: wanted, cap: caps[family], in_use: inUse, reason: `${family} is at its cap (${inUse} of ${caps[family]} running) and ${why}` };
}
