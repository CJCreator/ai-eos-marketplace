// Record of files changed during a workflow, per agent (written by the PostToolUse hook).
import fs from 'node:fs';
import nodePath from 'node:path';
import { nowIso, readJson, updateJson } from './io.mjs';
import { loadState } from './state.mjs';
import { workspace } from './paths.mjs';

const EMPTY = { entries: [] };
// Integration attribution reads every entry: keep a generous window (the file is git-ignored and archived per workflow).
export const MAX_ENTRIES = 20000;

export function recordTouch(root, { path, agentType, agentId, tool, taskId }) {
  updateJson(workspace(root).touched, EMPTY, (data) => {
    data.entries.push({
      at: nowIso(),
      path,
      agent_type: agentType || 'main',
      agent_id: agentId || null,
      task_id: taskId || null,
      tool,
    });
    if (data.entries.length > MAX_ENTRIES) data.entries = data.entries.slice(-MAX_ENTRIES);
  });
}

/**
 * Record paths a check command created, changed or deleted (agent_type "check"): one write for the batch, and a path
 * already recorded for the same check is not appended again.
 */
export function recordCheckTouches(root, paths, { checkId }) {
  if (!paths.length) return;
  const agentType = 'check';
  updateJson(workspace(root).touched, EMPTY, (data) => {
    const seen = new Set(data.entries.filter((e) => e.agent_type === agentType && e.tool === checkId).map((e) => e.path));
    for (const path of paths) {
      if (seen.has(path)) continue;
      data.entries.push({ at: nowIso(), path, agent_type: agentType, agent_id: null, task_id: null, tool: checkId });
    }
    if (data.entries.length > MAX_ENTRIES) data.entries = data.entries.slice(-MAX_ENTRIES);
  });
}

export function loadTouched(root) {
  return readJson(workspace(root).touched, structuredClone(EMPTY));
}

const validTime = (t) => Boolean(t) && !Number.isNaN(Date.parse(t));

/**
 * The write-time freshness of a task: the latest moment its work changed anything, or null when nothing is known.
 * `fallback` says why the report capture time stands in for a write time (the stricter, report-time rule):
 *   'cap'     the touched log is at its size cap and may have dropped the task's oldest entries;
 *   'missing' a changed file of the task no longer exists and no entry of the task records its removal;
 *   'unknown' nothing at all is known about the task's writes.
 * Counted: touched entries attributed to the task (its task_id, or its agent's agent_id) or recorded for one of `files`
 * by any actor except a check command (agent_type "check": a build or formatter touching a file is not the task's work);
 * the mtime of each file that exists, unless a check command recorded that path at or after that mtime; the task's latest
 * IN_PROGRESS transition. `entries`, `state` and `report` may be passed by a caller that already loaded them.
 * Returns { at: ISO | null, fallback: null | 'cap' | 'missing' | 'unknown' }.
 */
export function lastWriteInfo(root, task, files = [], { entries = null, state = null, report = null } = {}) {
  const taskId = typeof task === 'string' ? task : task?.task_id;
  const list = [...new Set((files || []).map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];
  entries ??= loadTouched(root).entries || [];
  state ??= loadState(root);
  report ??= readJson(`${workspace(root).reports}/${taskId}.json`, null);
  const agentId = report?._captured?.agent_id || null;
  const captured = state?.tasks?.[taskId]?.report_captured_at || report?._captured?.at || null;
  const history = state?.tasks?.[taskId]?.history || [];
  const start = [...history].reverse().find((h) => h.to === 'IN_PROGRESS');
  const times = [];
  const own = new Set();
  const checkAt = new Map();
  for (const e of entries) {
    if (e.agent_type === 'check') {
      if (!checkAt.has(e.path) || e.at > checkAt.get(e.path)) checkAt.set(e.path, e.at);
      continue;
    }
    if ((taskId && e.task_id === taskId) || (agentId && e.agent_id === agentId)) {
      times.push(e.at);
      own.add(e.path);
    } else if (list.includes(e.path)) {
      times.push(e.at);
    }
  }
  let fallback = null;
  for (const f of list) {
    let mtime;
    try {
      mtime = fs.statSync(nodePath.join(root, f)).mtime.toISOString();
    } catch {
      if (!own.has(f)) fallback ??= 'missing';
      continue;
    }
    const byCheck = checkAt.get(f);
    if (!(byCheck && byCheck >= mtime)) times.push(mtime);
  }
  if (start?.at) times.push(start.at);
  // The touched log keeps its newest MAX_ENTRIES: at the cap, entries older than the first one kept are gone.
  if (entries.length >= MAX_ENTRIES && (!start?.at || !validTime(entries[0]?.at) || Date.parse(entries[0].at) > Date.parse(start.at))) fallback = 'cap';
  const valid = times.filter(validTime);
  if (fallback) valid.push(...[captured].filter(validTime));
  if (!valid.length) return { at: validTime(captured) ? captured : null, fallback: validTime(captured) ? 'unknown' : null };
  return { at: new Date(Math.max(...valid.map((t) => Date.parse(t)))).toISOString(), fallback };
}

/** The ISO time of a task's last write (see lastWriteInfo), or null. */
export function lastWriteAt(root, task, files = [], opts = {}) {
  return lastWriteInfo(root, task, files, opts).at;
}
