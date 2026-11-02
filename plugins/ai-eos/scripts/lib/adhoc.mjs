// Ad-hoc reservations (Q3): IDs given to analysts, planners and reviewers that take no file-ownership lock.
// The orchestrator reserves an ID for an agent type (`aieos lock reserve <ID> --agent <type>`); the agent's
// `aieos claim <ID>` binds its agent_id to the reservation through the PreToolUse hook, exactly as
// implementation agents are bound to their locks. The write guard then lets an analyst/planner write only
// the fragment named after the ID bound to its own agent_id. Reservations take no parallel slot.
//
// engineering/.ai-eos/adhoc.json: { "reservations": [ { id, agent, agent_type, reserved_at, agent_id, bound_at } ] }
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

/** Reserve an ad-hoc ID for an agent type. Throws on an invalid ID/type or an existing reservation. */
export function reserve(root, id, agentType) {
  const problem = reservationProblem(id, agentType);
  if (problem) throw new Error(problem);
  const agent = bareAgent(agentType);
  const res = updateJson(adhocPath(root), EMPTY, (data) => {
    if (!Array.isArray(data.reservations)) data.reservations = [];
    if (data.reservations.some((r) => r.id === id)) throw new Error(`${id} is already reserved`);
    const r = { id, agent, agent_type: `${PLUGIN_PREFIX}${agent}`, reserved_at: nowIso(), agent_id: null, bound_at: null };
    data.reservations.push(r);
    return r;
  });
  try { appendEvent(root, 'reservation', { id, action: 'reserved', agent_type: res.agent_type, agent_id: null }); } catch { /* observer only */ }
  return res;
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
