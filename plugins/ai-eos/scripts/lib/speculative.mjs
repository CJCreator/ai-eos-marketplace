// Speculative start (1.9.0, opt-in with `scheduling: "speculative"`): a task whose dependencies are REPORTED but
// not yet VERIFIED may be dispatched (lib/schedule.mjs speculativeDeps). This module records each such dispatch
// and undoes it when a dependency fails:
//
// - recordSpeculative, at dispatch (cmd/lock.mjs acquireLock): the speculative record of the start. The file snapshot
//   itself (base commit, every owned file with its SHA-256, copies of dirty or untracked ones) is the task snapshot of
//   lib/snapshot.mjs, taken at every lock acquire; the record names it (`snapshot_id`) and keeps a copy of its `files`.
//   No git stash is ever used: the stash is shared with every worktree and other sessions.
// - cancelSpeculativeTask: put every owned file back exactly as it was at dispatch (files the task created are deleted;
//   lib/snapshot.mjs restoreTaskSnapshot, with all its never-revert rules), then release the lock (event action
//   'speculative': the lock is held during the restore so no other task can claim the files meanwhile), and move the
//   task back to READY so it is re-queued.
// - cancelSpeculative(root, depTaskId): cancel every running speculative start that relied on depTaskId.
// - reconcileSpeculative: confirm the starts whose dependencies are all VERIFIED (time saved), and cancel the ones
//   with a dependency that failed: BLOCKED, FAILED, back in rework, or named by an unresolved recovery item.
//
// Records live in engineering/.ai-eos/speculative.json: { entries: [{ id, task_id, deps, files_owned,
// dispatched_at, base, git, files: [{ path, sha256, source: 'base'|'snapshot' }], status: 'running'|'confirmed'|
// 'cancelled'|'superseded', confirmed_at, saved_ms, cancelled_at, lost_ms, reason, dep, restore }] }.
import { appendEvent } from './events.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { loadLocks, removeLock } from './locks.mjs';
import { workspace } from './paths.mjs';
import { loadRecovery } from './recovery.mjs';
import { dropSnapshot, endTaskSnapshot, getSnapshot, recordTaskSnapshot, restoreTaskSnapshot } from './snapshot.mjs';
import { loadState, setTaskState, taskState } from './state.mjs';
import { loadTouched } from './touched.mjs';

const EMPTY = { entries: [] };
// Dependency states that mean "this guess is wrong": the dependency failed, or went back to be redone.
const FAILED_DEP = ['BLOCKED', 'FAILED', 'IN_PROGRESS', 'READY', 'PENDING'];

export function speculativePath(root) {
  return `${workspace(root).dot}/speculative.json`;
}

export function loadSpeculative(root) {
  return readJson(speculativePath(root), structuredClone(EMPTY)) || structuredClone(EMPTY);
}

/** The running speculative record of a task, or null. */
export function runningSpeculative(root, taskId) {
  return loadSpeculative(root).entries.find((e) => e.task_id === taskId && e.status === 'running') || null;
}

/**
 * Record a speculative dispatch of `task` relying on the REPORTED dependencies `deps`. Must run before the agent
 * starts writing. A running record of the same task is superseded. `snapshot`: the task snapshot taken for this
 * dispatch (taken here, as kind 'speculative', when not given). Returns the record.
 */
export function recordSpeculative(root, task, deps, { now = nowIso(), snapshot = null } = {}) {
  const snap = snapshot || recordTaskSnapshot(root, task, { kind: 'speculative', now });
  const entry = {
    id: snap.id, task_id: task.task_id, deps: [...deps], files_owned: [...(task.files_owned || [])], dispatched_at: now,
    base: snap.base, git: snap.git, snapshot_id: snap.id, files: snap.files, status: 'running',
  };
  updateJson(speculativePath(root), EMPTY, (data) => {
    data.entries = data.entries || [];
    for (const e of data.entries) if (e.task_id === task.task_id && e.status === 'running') e.status = 'superseded';
    data.entries.push(entry);
  });
  return entry;
}

/**
 * Mark a task's running record superseded (it was re-dispatched without speculation, or its lock was released by
 * hand). Reverts nothing; the task snapshot stays for `aieos task revert`. Returns true when one was.
 */
export function supersedeSpeculative(root, taskId) {
  let any = false;
  updateJson(speculativePath(root), EMPTY, (data) => {
    for (const e of data.entries || []) {
      if (e.task_id === taskId && e.status === 'running') {
        e.status = 'superseded';
        any = true;
      }
    }
  });
  return any;
}

/**
 * Cancel one task's speculative start: release its lock, restore its owned files, move it back to READY.
 * `dep`: the dependency whose failure caused it (for the record and the event). A VERIFIED task is not
 * touched (it is reported as `skipped`). Returns { task_id, cancelled, skipped, from, restore, lost_ms } or
 * null when the task has no running speculative record.
 */
export function cancelSpeculativeTask(root, taskId, { dep = null, reason = 'speculative start cancelled', now = Date.now() } = {}) {
  const entry = runningSpeculative(root, taskId);
  if (!entry) return null;
  const from = taskState(loadState(root), taskId);
  if (from === 'VERIFIED') {
    return { task_id: taskId, cancelled: false, skipped: `${taskId} is already VERIFIED; re-plan it if ${dep || 'its dependency'} changes`, from, restore: null, lost_ms: 0 };
  }
  const why = dep ? `${reason}: dependency ${dep} failed verification` : reason;
  // The lock stays until the files are back: a task that could claim them in between would be reverted on top of.
  endTaskSnapshot(root, taskId);
  const snap = getSnapshot(root, entry.snapshot_id || entry.id);
  const otherLocks = loadLocks(root).locks.filter((l) => l.task_id !== taskId);
  let restore = { restored: [], deleted: [], unchanged: 0, refused: [], mismatched: [] };
  if (snap) restore = restoreTaskSnapshot(root, snap, { otherLocks, touched: loadTouched(root).entries, savePartial: false });
  const released = removeLock(root, taskId, { action: 'speculative' });
  if (!released) appendEvent(root, 'lock', { task_id: taskId, action: 'speculative', agent_id: null });
  if (['IN_PROGRESS', 'REPORTED', 'FAILED', 'BLOCKED'].includes(from)) {
    setTaskState(root, taskId, 'READY', { actor: 'orchestrator', reason: why });
  }
  const lost = Math.max(0, now - (Date.parse(entry.dispatched_at) || now));
  updateJson(speculativePath(root), EMPTY, (data) => {
    const e = (data.entries || []).find((x) => x.id === entry.id);
    if (!e) return;
    Object.assign(e, { status: 'cancelled', cancelled_at: new Date(now).toISOString(), lost_ms: lost, reason: why, dep, restore });
  });
  if (snap && !restore.mismatched.length) dropSnapshot(root, snap.id);
  appendEvent(root, 'speculative', { task_id: taskId, action: 'cancelled', dep, lost_ms: lost, restored: restore.restored.length, deleted: restore.deleted.length, refused: restore.refused.map((r) => r.path) });
  return { task_id: taskId, cancelled: true, skipped: null, from, restore, lost_ms: lost, lock_released: released };
}

/** Cancel every running speculative start that relied on `depTaskId`. Returns the cancelSpeculativeTask results. */
export function cancelSpeculative(root, depTaskId, { reason, now } = {}) {
  const victims = loadSpeculative(root).entries.filter((e) => e.status === 'running' && e.deps.includes(depTaskId));
  return victims.map((e) => cancelSpeculativeTask(root, e.task_id, { dep: depTaskId, reason, now })).filter(Boolean);
}

function verifiedAt(state, taskId) {
  const h = state?.tasks?.[taskId]?.history || [];
  const last = [...h].reverse().find((x) => x.to === 'VERIFIED');
  return last ? Date.parse(last.at) : null;
}

/**
 * Bring every running speculative start in line with the current state: a dependency that failed (BLOCKED,
 * FAILED, back in rework, or among the tasks of an OPEN/BLOCKED recovery item) cancels it; dependencies all
 * VERIFIED confirm it (saved_ms: how long before the last of them was verified it started).
 * Returns { confirmed: [task_id], cancelled: [results] }. Never throws on a missing workspace file.
 */
export function reconcileSpeculative(root, { now = Date.now() } = {}) {
  const running = loadSpeculative(root).entries.filter((e) => e.status === 'running');
  const result = { confirmed: [], cancelled: [] };
  if (!running.length) return result;
  const state = loadState(root);
  let failing = new Set();
  try {
    failing = new Set(loadRecovery(root).items.filter((i) => i.status === 'OPEN' || i.status === 'BLOCKED').flatMap((i) => i.task_ids || []));
  } catch { /* no recovery file yet */ }
  for (const e of running) {
    const bad = e.deps.find((d) => FAILED_DEP.includes(taskState(state, d)) || failing.has(d));
    if (bad) {
      const r = cancelSpeculativeTask(root, e.task_id, { dep: bad, now });
      if (r) result.cancelled.push(r);
      continue;
    }
    if (e.deps.every((d) => taskState(state, d) === 'VERIFIED')) {
      const at = Math.max(...e.deps.map((d) => verifiedAt(state, d) ?? now));
      const saved = Math.max(0, at - (Date.parse(e.dispatched_at) || at));
      updateJson(speculativePath(root), EMPTY, (data) => {
        const x = (data.entries || []).find((y) => y.id === e.id);
        if (x) Object.assign(x, { status: 'confirmed', confirmed_at: new Date(at).toISOString(), saved_ms: saved });
      });
      appendEvent(root, 'lock', { task_id: e.task_id, action: 'confirmed', agent_id: null });
      appendEvent(root, 'speculative', { task_id: e.task_id, action: 'confirmed', saved_ms: saved });
      result.confirmed.push(e.task_id);
    }
  }
  return result;
}

/**
 * For `report timing`: { starts, running, confirmed, cancelled, saved_ms, lost_ms, net_ms, tasks: [{ task_id,
 * status, deps, saved_ms, lost_ms, dep }] }. saved_ms counts confirmed starts (the head start they had);
 * lost_ms counts cancelled ones (the agent time thrown away).
 */
export function speculativeTiming(root) {
  const entries = loadSpeculative(root).entries.filter((e) => e.status !== 'superseded');
  const sum = (k) => entries.reduce((n, e) => n + (Number(e[k]) || 0), 0);
  const count = (s) => entries.filter((e) => e.status === s).length;
  const saved = sum('saved_ms');
  const lost = sum('lost_ms');
  return {
    starts: entries.length, running: count('running'), confirmed: count('confirmed'), cancelled: count('cancelled'),
    saved_ms: saved, lost_ms: lost, net_ms: saved - lost,
    tasks: entries.map((e) => ({ task_id: e.task_id, status: e.status, deps: e.deps, saved_ms: e.saved_ms ?? 0, lost_ms: e.lost_ms ?? 0, dep: e.dep ?? null })),
  };
}
