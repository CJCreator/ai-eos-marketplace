// Session recovery: when the main Claude Code session dies mid-run, its background subagents die
// with it, but their task locks (locks.json) and ad-hoc reservations (adhoc.json) stay and their
// tasks stay IN_PROGRESS. The SessionStart hook records the current session here; `aieos resume`
// finds what an earlier session left behind and (`--apply`) frees it at once instead of waiting for
// the `stale_lock_minutes` inactivity rule.
//
// engineering/.ai-eos/session.json (local runtime file, not committed):
//   { session_id, started_at, pid, process: [session ids of this process], process_started_at, previous: [ { session_id, started_at, ended_at, pid } ] }
//
// An agent's session is the session_id on its SubagentStart `agent` event (same agent_id).
// Orphan rules (locks and reservations alike):
//   - bound to an agent whose start event belongs to another session            -> orphan only when the lock is
//     stale, or that session's process is known to be dead (a recorded pid, see recordSessionStart), or --force.
//     A non-stale lock of a live session is kept: a second Claude Code session must not hijack a running workflow.
//   - bound to an agent that started in the current session                     -> kept, always
//   - never bound (no agent_id) and acquired/reserved before this session began -> orphan
//   - anything else (no session.json, agent without a start event or without a session_id on it,
//     e.g. older workflows) falls back to the stale rule (locks only; reservations are kept).
// Tasks IN_PROGRESS without any lock are reported too; `--apply` sets them back to READY.
import { loadReservations, releaseReservation } from './adhoc.mjs';
import { appendEvent, readEvents } from './events.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { annotateLocks, loadLocks, removeLock } from './locks.mjs';
import { workspace } from './paths.mjs';
import { reconcileRecovery } from './recovery.mjs';
import { noteAndLogPartial } from './snapshot.mjs';
import { loadState, setTaskState, taskState } from './state.mjs';

const SESSION_FILE = 'session.json';
// `previous` is a display list (the last 20 sessions). `process` is what ownership is judged by, so it is not cut
// short: a process joined by many /clear or compactions must keep owning its first agents. The bound is only a
// guard against an unbounded file; 5000 ids is far beyond any real session history.
const MAX_PREVIOUS = 20;
const MAX_PROCESS = 5000;

function sessionPath(root) {
  return `${workspace(root).dot}/${SESSION_FILE}`;
}

/** The recorded session, or null when none was recorded (or the file is unreadable). */
export function loadSession(root) {
  try {
    const s = readJson(sessionPath(root), null);
    return s && typeof s.session_id === 'string' && s.session_id ? s : null;
  } catch {
    return null;
  }
}

/**
 * Record `sessionId` as the current session (SessionStart). The same id again (compact, resume of
 * the same session) changes nothing; a new id moves the old one to `previous` with ended_at = now.
 * Returns { session, changed, previous_session_id }.
 */
// `source` is the SessionStart source. After `clear` or `compact` Claude Code keeps the same process, so background
// subagents started under the earlier session id are still alive: those sessions form one `process` and their agents
// are never orphans. `startup` and `resume` (a new `claude` process) start a new process.
const SAME_PROCESS = new Set(['clear', 'compact']);

export function recordSessionStart(root, sessionId, { now = nowIso(), source = null, hostVersion = null, pid = null } = {}) {
  if (!sessionId) return { session: loadSession(root), changed: false, previous_session_id: null };
  const livePid = Number.isInteger(pid) && pid > 0 ? pid : null;
  let prevId = null;
  let changed = false;
  const session = updateJson(sessionPath(root), {}, (data) => {
    const cur = data && data.session_id ? { ...data } : null;
    if (cur?.session_id === sessionId) return cur;
    changed = true;
    const continued = Boolean(cur) && SAME_PROCESS.has(source);
    const process = continued ? [...(Array.isArray(cur.process) ? cur.process : [cur.session_id]), sessionId].slice(-MAX_PROCESS) : [sessionId];
    const processStartedAt = continued ? (cur.process_started_at ?? cur.started_at ?? now) : now;
    const previous = Array.isArray(cur?.previous) ? cur.previous : [];
    if (cur) {
      prevId = cur.session_id;
      previous.push({ session_id: cur.session_id, started_at: cur.started_at ?? null, ended_at: now, pid: Number.isInteger(cur.pid) ? cur.pid : null });
    }
    // updateJson writes back the object it passed in: replace its contents in place.
    for (const k of Object.keys(data)) delete data[k];
    Object.assign(data, { session_id: sessionId, started_at: now, pid: livePid, process, process_started_at: processStartedAt, previous: previous.slice(-MAX_PREVIOUS), host_version: hostVersion });
    return { ...data };
  });
  return { session, changed, previous_session_id: prevId };
}

/**
 * True when the recorded process of a previous session is known to be gone. Unknown (no pid recorded) is not dead:
 * the caller then falls back to the stale rule. EPERM means the process exists but belongs to someone else: alive.
 */
function previousSessionDead(session, sessionId) {
  const entry = (Array.isArray(session?.previous) ? session.previous : []).find((p) => p?.session_id === sessionId);
  const pid = entry?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code !== 'EPERM';
  }
}

/** agent_id -> session_id of its latest SubagentStart event (null when the event carries none). */
function agentSessions(root) {
  const starts = new Map();
  for (const e of readEvents(root, { types: ['agent'] })) {
    if (e.action === 'start' && e.agent_id) starts.set(e.agent_id, typeof e.session_id === 'string' && e.session_id ? e.session_id : null);
  }
  return starts;
}

/** Agents with a start event and no later stop event (agent_id -> session_id or null). */
function runningAgents(root) {
  const open = new Map();
  for (const e of readEvents(root, { types: ['agent'] })) {
    if (!e.agent_id) continue;
    if (e.action === 'start') open.set(e.agent_id, typeof e.session_id === 'string' && e.session_id ? e.session_id : null);
    else if (e.action === 'stop') open.delete(e.agent_id);
  }
  return open;
}

/**
 * Agent ids known to be alive in the current process: started in the current session (or one joined by /clear or
 * compaction) and not stopped since. Empty when no session is recorded. Used by the dispatch sweep of stale locks,
 * which must not release the lock of such an agent however quiet it has been.
 */
export function liveCurrentAgents(root) {
  const session = loadSession(root);
  if (!session) return new Set();
  const currentSet = new Set(Array.isArray(session.process) && session.process.length ? session.process : [session.session_id]);
  const live = new Set();
  for (const [agentId, sid] of runningAgents(root)) if (sid && currentSet.has(sid)) live.add(agentId);
  return live;
}

/**
 * Read-only analysis. Returns { session_id, session_started_at, orphans: [{task_id, agent_id, reason}],
 * reservations: [ids], tasks_in_progress_unlocked: [ids], actions: [...], kept: [{task_id, agent_id, reason}] }.
 */
export function resumeReport(root, { now = Date.now(), staleMinutes = 15, config = null, force = false } = {}) {
  const session = loadSession(root);
  const current = session?.session_id ?? null;
  // Sessions of the current process (joined by /clear or compaction) all count as current.
  const currentSet = new Set(session ? (Array.isArray(session.process) && session.process.length ? session.process : [session.session_id]) : []);
  const startedAt = session ? Date.parse(session.process_started_at ?? session.started_at) : NaN;
  const sessions = agentSessions(root);
  const running = runningAgents(root);
  const prior = (sid) => current && sid && !currentSet.has(sid);

  let annotated;
  try {
    annotated = annotateLocks(root, { staleMinutes, now, config });
  } catch {
    annotated = (loadLocks(root).locks || []).map((l) => ({ ...l, stale: false, idle_minutes: 0 }));
  }

  const orphans = [];
  const kept = [];
  // Locks of a previous session whose process may still be running: kept, and listed so SessionStart can warn.
  const otherSessions = [];
  const staleOr = (l, why) => {
    if (l.stale) orphans.push({ task_id: l.task_id, agent_id: l.agent_id ?? null, reason: `${why}; stale (no activity for ${l.idle_minutes} minutes)` });
    else kept.push({ task_id: l.task_id, agent_id: l.agent_id ?? null, reason: `${why}; not stale` });
  };
  for (const l of annotated) {
    if (!current) { staleOr(l, 'no session recorded'); continue; }
    if (l.agent_id) {
      const sid = sessions.has(l.agent_id) ? sessions.get(l.agent_id) : undefined;
      if (currentSet.has(sid)) kept.push({ task_id: l.task_id, agent_id: l.agent_id, reason: sid === current ? 'agent started in the current session' : `agent started in ${sid}, the same process (/clear or compaction)` });
      else if (prior(sid)) {
        const dead = previousSessionDead(session, sid);
        if (force || l.stale || dead) {
          const why = force ? 'forced by --force' : dead ? 'its process is gone' : `stale (no activity for ${l.idle_minutes} minutes)`;
          orphans.push({ task_id: l.task_id, agent_id: l.agent_id, reason: `agent started in previous session ${sid}; ${why}` });
        } else {
          const entry = { task_id: l.task_id, agent_id: l.agent_id, session_id: sid, reason: `agent started in previous session ${sid}; its process may still be running (not stale)` };
          kept.push(entry);
          otherSessions.push(entry);
        }
      }
      else staleOr(l, sid === undefined ? 'agent has no start event' : 'agent start event has no session');
      continue;
    }
    const acquired = Date.parse(l.acquired_at);
    if (Number.isFinite(startedAt) && Number.isFinite(acquired) && acquired < startedAt) {
      orphans.push({ task_id: l.task_id, agent_id: null, reason: 'never claimed; acquired before the current session started' });
    } else if (Number.isFinite(startedAt) && Number.isFinite(acquired)) {
      kept.push({ task_id: l.task_id, agent_id: null, reason: 'acquired in the current session; awaiting claim' });
    } else staleOr(l, 'unknown acquisition time');
  }

  const reservations = [];
  if (current) {
    for (const r of loadReservations(root)) {
      if (r.agent_id) {
        const sid = sessions.has(r.agent_id) ? sessions.get(r.agent_id) : undefined;
        // A previous-session agent that started and never stopped holds nothing alive any more.
        if (prior(sid) || (running.has(r.agent_id) && prior(running.get(r.agent_id)))) reservations.push(r.id);
        continue;
      }
      const reserved = Date.parse(r.reserved_at);
      if (Number.isFinite(startedAt) && Number.isFinite(reserved) && reserved < startedAt) reservations.push(r.id);
    }
  }

  const locked = new Set(annotated.map((l) => l.task_id));
  const released = new Set(orphans.map((o) => o.task_id));
  let tasksUnlocked = [];
  let state = null;
  try { state = loadState(root); } catch { state = null; }
  if (state?.tasks) {
    tasksUnlocked = Object.keys(state.tasks).filter((id) => !locked.has(id) && taskState(state, id) === 'IN_PROGRESS').sort();
  }

  const actions = [];
  for (const o of orphans) {
    actions.push({ action: 'release_lock', task_id: o.task_id, agent_id: o.agent_id });
    if (state && taskState(state, o.task_id) === 'IN_PROGRESS') actions.push({ action: 'task_ready', task_id: o.task_id });
  }
  for (const id of reservations) actions.push({ action: 'release_reservation', id });
  for (const id of tasksUnlocked) if (!released.has(id)) actions.push({ action: 'task_ready', task_id: id });

  return {
    session_id: current,
    session_started_at: session?.started_at ?? null,
    orphans,
    reservations,
    tasks_in_progress_unlocked: tasksUnlocked,
    actions,
    kept,
    other_sessions: otherSessions,
  };
}

/**
 * Apply a resume: release orphaned locks (lock event action 'orphaned') and reservations, set their
 * IN_PROGRESS tasks (and IN_PROGRESS tasks without a lock) back to READY, append one `resume` event.
 * Idempotent: a second run finds nothing and writes nothing. Returns the report plus `applied`, `done` (a released lock carries `partial_work`, the note of the files its agent left changed) and `reconciled`.
 */
export function applyResume(root, opts = {}) {
  const report = resumeReport(root, opts);
  const done = [];
  const setReady = (taskId, reason) => {
    try {
      if (taskState(loadState(root), taskId) !== 'IN_PROGRESS') return;
      setTaskState(root, taskId, 'READY', { actor: 'orchestrator', reason });
      done.push({ action: 'task_ready', task_id: taskId });
    } catch { /* an illegal or concurrent transition is left for the orchestrator */ }
  };
  for (const o of report.orphans) {
    if (removeLock(root, o.task_id, { action: 'orphaned' })) {
      const note = noteAndLogPartial(root, o.task_id, 'orphaned lock released by aieos resume');
      done.push({ action: 'release_lock', task_id: o.task_id, agent_id: o.agent_id, ...(note ? { partial_work: note } : {}) });
      setReady(o.task_id, `orphaned lock released by aieos resume (${o.reason})`);
    }
  }
  for (const id of report.reservations) {
    if (releaseReservation(root, id, { action: 'orphaned' })) done.push({ action: 'release_reservation', id });
  }
  for (const id of report.tasks_in_progress_unlocked) setReady(id, 'IN_PROGRESS without a lock; reset by aieos resume');
  if (done.length) {
    appendEvent(root, 'resume', {
      session_id: report.session_id,
      released: done.filter((d) => d.action === 'release_lock').map((d) => d.task_id),
      reservations: done.filter((d) => d.action === 'release_reservation').map((d) => d.id),
      tasks_ready: done.filter((d) => d.action === 'task_ready').map((d) => d.task_id),
    });
  }
  // A crash between a recovery item's BLOCKED write and the workflow's leaves them out of step: converge them.
  let reconciled = [];
  try { reconciled = reconcileRecovery(root); } catch { /* left for `aieos state` and the gate */ }
  return { ...report, applied: true, done, reconciled };
}
