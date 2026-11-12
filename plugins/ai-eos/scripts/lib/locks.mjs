// Task locks: file ownership for running tasks, and agent_id -> task binding.
// Hooks consult these to allow or deny each Write/Edit made by an AI-EOS agent.
import { loadConfig } from './config.mjs';
import { taskEstimateMs, taskMinutes } from './estimate.mjs';
import { appendEvent } from './events.mjs';
import { anyOverlap, matchAny } from './glob.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';
import { loadPlan, PLUGIN_PREFIX } from './plan.mjs';
import { endTaskSnapshot } from './snapshot.mjs';

const EMPTY = { locks: [] };
const ANCHORED = { anchored: true };

export function loadLocks(root) {
  return readJson(workspace(root).locks, structuredClone(EMPTY));
}

/**
 * Add a lock for a task. Throws when the task is already locked or ownership overlaps. `speculative`
 * (1.9.0): the REPORTED dependencies a speculative start relies on; recorded on the lock as
 * `speculative: { deps }` and on the event as `speculative: true` (the live view draws ⚡).
 * `model` (1.10.0): the model family the agent runs on, recorded on the lock (and the event) so the per-model
 * caps count a task against the family it really uses, also after a spill-down (`spilledFrom`: the family it
 * would have used) or a later change of its recovery level. Locks without one are counted by routing.
 */
export function addLock(root, task, { speculative = null, model = null, spilledFrom = null } = {}) {
  const lock = updateJson(workspace(root).locks, EMPTY, (data) => {
    if (data.locks.some((l) => l.task_id === task.task_id)) {
      throw new Error(`${task.task_id} is already locked`);
    }
    for (const other of data.locks) {
      const clash = anyOverlap(other.files_owned, task.files_owned, ANCHORED);
      if (clash) {
        throw new Error(`${task.task_id} ownership "${clash[1]}" may overlap ${other.task_id} ("${clash[0]}"), which is in progress`);
      }
    }
    const lock = {
      task_id: task.task_id,
      agent: task.agent,
      agent_type: `${PLUGIN_PREFIX}${task.agent}`,
      files_owned: task.files_owned,
      acquired_at: nowIso(),
      agent_id: null,
      bound_at: null,
      ...(speculative ? { speculative: { deps: [...speculative] } } : {}),
      ...(model ? { model } : {}),
      ...(model && spilledFrom ? { spilled_from: spilledFrom } : {}),
    };
    data.locks.push(lock);
    return lock;
  });
  appendEvent(root, 'lock', {
    task_id: task.task_id, action: 'acquired', agent_id: null, ...(speculative ? { speculative: true, deps: [...speculative] } : {}),
    ...(model ? { model } : {}), ...(model && spilledFrom ? { spilled_from: spilledFrom } : {}),
  });
  return lock;
}

/**
 * Remove a task's lock. `action` names the event written ('released', 'stale' for a timed-out agent, 'orphaned' for
 * one of a dead session: lib/resume.mjs, 'speculative' for a speculative start cancelled: lib/speculative.mjs, 'zombie'
 * for the lock of a task that already left IN_PROGRESS: cmd/lock.mjs sweepZombieLocks). The task's running snapshot gets its end hashes.
 */
export function removeLock(root, taskId, { action = 'released' } = {}) {
  let agentId = null;
  const removed = updateJson(workspace(root).locks, EMPTY, (data) => {
    const before = data.locks.length;
    agentId = data.locks.find((l) => l.task_id === taskId)?.agent_id ?? null;
    data.locks = data.locks.filter((l) => l.task_id !== taskId);
    return before !== data.locks.length;
  });
  if (removed) {
    // How the task left its owned files (lib/snapshot.mjs): what `aieos task revert` checks before it changes anything.
    try { endTaskSnapshot(root, taskId); } catch { /* the snapshot is an aid; a lock release never fails on it */ }
    appendEvent(root, 'lock', { task_id: taskId, action, agent_id: agentId });
  }
  return removed;
}

/**
 * Bind a running agent instance to its task (called by the PreToolUse hook when the
 * agent runs `aieos claim <TASK>`). Returns { ok, reason, lock }.
 */
export function bindAgent(root, taskId, agentId, agentType) {
  const result = updateJson(workspace(root).locks, EMPTY, (data) => {
    const lock = data.locks.find((l) => l.task_id === taskId);
    if (!lock) return { ok: false, reason: `${taskId} is not locked for execution (the orchestrator must run \`aieos lock acquire ${taskId}\` first)` };
    if (lock.agent_type !== agentType) {
      return { ok: false, reason: `${taskId} is assigned to ${lock.agent_type}, not ${agentType}` };
    }
    if (lock.agent_id && lock.agent_id !== agentId) {
      return { ok: false, reason: `${taskId} is already claimed by another ${agentType} instance` };
    }
    const other = data.locks.find((l) => l.agent_id === agentId && l.task_id !== taskId);
    if (other) return { ok: false, reason: `This agent instance already claimed ${other.task_id}; one task per agent instance` };
    lock.agent_id = agentId;
    lock.bound_at = nowIso();
    return { ok: true, reason: `Bound to ${taskId}`, lock };
  });
  if (result.ok) appendEvent(root, 'lock', { task_id: taskId, action: 'bound', agent_id: agentId });
  return result;
}

/**
 * Locks whose agent shows no activity for longer than `staleMinutes`: the agent most likely ended
 * without a SubagentStop event (API error, kill). Activity = lock acquisition, claim, or any file the
 * agent touched (touched.json). Every lock is also checked against its duration estimate: one that has
 * run (since acquired_at) longer than `overdueFactor` × its estimate is `overdue`, even while it still
 * writes files (stale is independent). Returns every lock annotated with idle_minutes, stale,
 * elapsed_minutes, estimate_ms (null when the task is not in the plan) and overdue.
 * `config` defaults to the project config; `minutes` (taskMinutes) and `plan` are loaded when not given.
 * The stale rule is the fallback for locks whose session is unknown: `aieos resume` (lib/resume.mjs) frees
 * locks of a previous, dead Claude Code session at once, using the session_id on each agent's start event.
 */
export function annotateLocks(root, { staleMinutes = 45, now = Date.now(), config = null, overdueFactor, minutes = null, plan = null } = {}) {
  const { locks } = loadLocks(root);
  const touched = readJson(workspace(root).touched, { entries: [] })?.entries || [];
  let factor = overdueFactor;
  let byTask = new Map();
  if (locks.length) {
    try {
      const cfg = config || loadConfig(root).config;
      factor = factor ?? cfg.overdue_factor ?? 2;
      const est = minutes || taskMinutes(root, cfg);
      const p = plan || loadPlan(root).plan;
      byTask = new Map((p?.tasks || []).filter((t) => t?.task_id).map((t) => [t.task_id, taskEstimateMs(t, est)]));
    } catch { /* estimates are advisory: without them nothing is overdue */ }
  }
  return locks.map((l) => {
    let last = Date.parse(l.bound_at || l.acquired_at) || now;
    for (const e of touched) {
      if ((e.task_id && e.task_id === l.task_id) || (e.agent_id && e.agent_id === l.agent_id)) {
        const t = Date.parse(e.at);
        if (t > last) last = t;
      }
    }
    const idle = Math.max(0, Math.round((now - last) / 60000));
    const elapsedMs = Math.max(0, now - (Date.parse(l.acquired_at) || now));
    const estimate = byTask.has(l.task_id) ? byTask.get(l.task_id) : null;
    const overdue = Boolean(estimate && Number.isFinite(factor) && elapsedMs > factor * estimate);
    return { ...l, idle_minutes: idle, stale: idle >= staleMinutes, elapsed_minutes: Math.round(elapsedMs / 60000), estimate_ms: estimate, overdue };
  });
}

export function lockForAgent(locks, agentId) {
  return locks.locks.find((l) => l.agent_id === agentId) || null;
}

export function lockOwningPath(locks, relPath) {
  return locks.locks.find((l) => matchAny(relPath, l.files_owned, ANCHORED)) || null;
}

export function pathOwnedBy(lock, relPath) {
  return matchAny(relPath, lock.files_owned, ANCHORED);
}
