// Ad-hoc reservations (Q3): IDs given to analysts, planners and reviewers that take no file-ownership lock.
// The orchestrator reserves an ID for an agent type (`aieos lock reserve <ID> --agent <type>`); the agent's
// `aieos claim <ID>` binds its agent_id to the reservation through the PreToolUse hook, exactly as
// implementation agents are bound to their locks. The write guard then lets an analyst/planner write only
// the fragment named after the ID bound to its own agent_id.
//
// 1.10.0: a reservation counts against the per-model caps (models.max_concurrent) and the overall ceiling like a
// running task, and records the `model` family it was admitted on (`spilled_from` when it was spilled down from a
// full family). `aieos lock reserve` admits or queues it (cmd/lock.mjs, lib/capacity.mjs); a record without a
// `model` (older ones) counts as its agent's default model.
//
// engineering/.ai-eos/adhoc.json: { "reservations": [ { id, agent, agent_type, reserved_at, expires_at, agent_id, bound_at, model?, spilled_from? } ] }
import { appendEvent } from './events.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';
import { PLUGIN_PREFIX } from './agents.mjs';

const EMPTY = { reservations: [] };

// ID prefix -> the agent type that may hold it.
export const ADHOC_PREFIXES = {
  REPO: 'repository-analyst',
  REQAN: 'requirement-analyst',
  ARCHAN: 'architecture-analyst',
  ARCHREV: 'architecture-analyst',
  PLANDR: 'task-planner',
  REVIEW: 'code-reviewer',
  SEC: 'security-engineer',
  QAREV: 'qa-engineer',
};
export const ADHOC_ID = /^(REPO|REQAN|ARCHAN|ARCHREV|PLANDR|REVIEW|SEC|QAREV)-[0-9]{3,}$/;

export function adhocPath(root) {
  return `${workspace(root).dot}/adhoc.json`;
}

export function loadReservations(root) {
  try {
    const data = readJson(adhocPath(root), structuredClone(EMPTY));
    return Array.isArray(data?.reservations) ? data.reservations : [];
  } catch {
    return [];
  }
}

/** The agent (without the plugin prefix) an ad-hoc ID belongs to, or null when the ID is not ad-hoc. */
export function adhocAgentFor(id) {
  const m = ADHOC_ID.exec(String(id || ''));
  return m ? ADHOC_PREFIXES[m[1]] : null;
}

function bareAgent(type) {
  const t = String(type || '');
  return t.startsWith(PLUGIN_PREFIX) ? t.slice(PLUGIN_PREFIX.length) : t;
}

/** Validate an ID against an agent type. Returns null when valid, else the reason. */
export function reservationProblem(id, agentType) {
  const expected = adhocAgentFor(id);
  if (!expected) return `${id} is not an ad-hoc ID (${Object.keys(ADHOC_PREFIXES).map((p) => `${p}-NNN`).join(', ')})`;
  if (bareAgent(agentType) !== expected) return `${id} belongs to ${expected}, not ${bareAgent(agentType) || '(no agent)'}`;
  return null;
}

/** A reservation nobody claims lapses this long after it is made (`expires_at`, swept by sweepExpiredReservations). */
export const RESERVATION_TTL_MS = 10 * 60 * 1000;

/** When an unclaimed reservation lapses (ms since epoch): its `expires_at`, else ten minutes after `reserved_at`. NaN if unknown. */
function expiryOf(r) {
  const explicit = Date.parse(r.expires_at);
  return Number.isFinite(explicit) ? explicit : Date.parse(r.reserved_at) + RESERVATION_TTL_MS;
}

function newReservation(id, agent, { model = null, spilledFrom = null } = {}) {
  const reservedAt = nowIso();
  return {
    id, agent, agent_type: `${PLUGIN_PREFIX}${agent}`, reserved_at: reservedAt, expires_at: new Date(Date.parse(reservedAt) + RESERVATION_TTL_MS).toISOString(),
    agent_id: null, bound_at: null,
    ...(model ? { model } : {}),
    ...(model && spilledFrom ? { spilled_from: spilledFrom } : {}),
  };
}

const reservedEvent = (root, r) => {
  try { appendEvent(root, 'reservation', { id: r.id, action: 'reserved', agent_type: r.agent_type, agent_id: null, ...(r.model ? { model: r.model } : {}), ...(r.spilled_from ? { spilled_from: r.spilled_from } : {}) }); } catch { /* observer only */ }
};

/**
 * Reserve an ad-hoc ID for an agent type. Throws on an invalid ID/type or an existing reservation. `model` is the
 * family the agent was admitted on (1.10.0; `spilledFrom` when spilled down). No capacity check here: `reserveMany`
 * admits against the caps.
 */
export function reserve(root, id, agentType, { model = null, spilledFrom = null } = {}) {
  const problem = reservationProblem(id, agentType);
  if (problem) throw new Error(problem);
  const agent = bareAgent(agentType);
  const res = updateJson(adhocPath(root), EMPTY, (data) => {
    if (!Array.isArray(data.reservations)) data.reservations = [];
    if (data.reservations.some((r) => r.id === id)) throw new Error(`${id} is already reserved`);
    const r = newReservation(id, agent, { model, spilledFrom });
    data.reservations.push(r);
    return r;
  });
  reservedEvent(root, res);
  return res;
}

/**
 * Reserve several IDs for one agent type in a single locked update, each admitted in the given order by
 * `admit(request, reservations)` against the reservations as they stand (including the ones admitted earlier in
 * this call). `admit` returns { ok: true, model?, spilled_from? } to reserve the ID or { ok: false, reason, … } to
 * queue it: a queued ID creates nothing. Every ID is validated first; an invalid or already reserved one throws
 * and nothing is reserved. Returns { admitted: [reservation…], queued: [{ id, reason, … }] }.
 */
export function reserveMany(root, ids, agentType, admit) {
  const problems = ids.map((id) => reservationProblem(id, agentType)).filter(Boolean);
  if (problems.length) throw new Error(problems.join('; '));
  const agent = bareAgent(agentType);
  const result = updateJson(adhocPath(root), EMPTY, (data) => {
    if (!Array.isArray(data.reservations)) data.reservations = [];
    const taken = ids.filter((id) => data.reservations.some((r) => r.id === id));
    if (taken.length) throw new Error(`${taken.join(', ')} ${taken.length === 1 ? 'is' : 'are'} already reserved`);
    const admitted = [];
    const queued = [];
    for (const id of ids) {
      const verdict = admit({ id, agent }, data.reservations);
      if (verdict?.ok) {
        const r = newReservation(id, agent, { model: verdict.model, spilledFrom: verdict.spilled_from });
        data.reservations.push(r);
        admitted.push(r);
      } else {
        const { ok: _ok, ...rest } = verdict || {};
        queued.push({ id, ...rest });
      }
    }
    return { admitted, queued };
  });
  for (const r of result.admitted) reservedEvent(root, r);
  return result;
}

/** Remove a reservation. Returns true when one was removed. */
export function releaseReservation(root, id, { action = 'released' } = {}) {
  let agentId = null;
  const removed = updateJson(adhocPath(root), EMPTY, (data) => {
    if (!Array.isArray(data.reservations)) data.reservations = [];
    const before = data.reservations.length;
    agentId = data.reservations.find((r) => r.id === id)?.agent_id ?? null;
    data.reservations = data.reservations.filter((r) => r.id !== id);
    return before !== data.reservations.length;
  });
  if (removed) {
    try { appendEvent(root, 'reservation', { id, action, agent_id: agentId }); } catch { /* observer only */ }
  }
  return removed;
}

/**
 * Release the reservations nobody claimed in time: unclaimed (no agent bound) and past their `expires_at` at `now`
 * (default: the current time). A claimed reservation is never swept. Returns the released IDs.
 */
export function sweepExpiredReservations(root, { now = Date.now() } = {}) {
  const expired = loadReservations(root)
    .filter((r) => !r.agent_id && Number.isFinite(expiryOf(r)) && expiryOf(r) <= now)
    .map((r) => r.id);
  return expired.filter((id) => releaseReservation(root, id, { action: 'expired' }));
}

/** Release every reservation bound to an agent instance (SubagentStop). Returns the released IDs. */
export function releaseByAgent(root, agentId) {
  if (!agentId) return [];
  const ids = loadReservations(root).filter((r) => r.agent_id === agentId).map((r) => r.id);
  return ids.filter((id) => releaseReservation(root, id, { action: 'released' }));
}

/** Bind an agent instance to its reservation (PreToolUse on `aieos claim <ID>`). Returns { ok, reason, reservation }. */
export function bindReservation(root, id, agentId, agentType) {
  const result = updateJson(adhocPath(root), EMPTY, (data) => {
    if (!Array.isArray(data.reservations)) data.reservations = [];
    const r = data.reservations.find((x) => x.id === id);
    if (!r) return { ok: false, reason: `${id} is not reserved (the orchestrator must run \`aieos lock reserve ${id} --agent ${adhocAgentFor(id) || '<type>'}\` first)` };
    if (r.agent_type !== agentType) return { ok: false, reason: `${id} is reserved for ${r.agent_type}, not ${agentType}` };
    if (r.agent_id && r.agent_id !== agentId) return { ok: false, reason: `${id} is already claimed by another ${agentType} instance` };
    const other = data.reservations.find((x) => x.agent_id === agentId && x.id !== id);
    if (other) return { ok: false, reason: `This agent instance already claimed ${other.id}; one ID per agent instance` };
    r.agent_id = agentId;
    r.bound_at = nowIso();
    return { ok: true, reason: `Bound to ${id}`, reservation: r };
  });
  if (result.ok) {
    try { appendEvent(root, 'reservation', { id, action: 'bound', agent_type: agentType, agent_id: agentId }); } catch { /* observer only */ }
  }
  return result;
}

/** The ID of a fan-out fragment path (analysis/<ID>.md, drafts/<ID>.json), or null. */
export function fragmentId(rel) {
  const m = /^engineering\/\.ai-eos\/(?:analysis|drafts)\/([A-Za-z]+-[0-9]{3,})\.(?:md|json)$/i.exec(String(rel || '').replace(/\\/g, '/'));
  return m ? m[1] : null;
}
