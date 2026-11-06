// Record of files changed during a workflow, per agent (written by the PostToolUse hook).
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, readJson, updateJson } from './io.mjs';
import { loadState } from './state.mjs';
import { workspace } from './paths.mjs';

const EMPTY = { entries: [] };
const MAX_ENTRIES = 5000;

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

export function loadTouched(root) {
  return readJson(workspace(root).touched, structuredClone(EMPTY));
}

/**
 * The write-time freshness of a task: the latest moment its work changed anything, or null when nothing is known.
 * The latest of: the touched entries of the task (by task_id or by its agent's agent_id) or of any of `files`; the
 * mtimes of the files that exist; the task's latest IN_PROGRESS transition. When a file is missing, the report capture
 * time is counted too (the report-time rule this replaces); when nothing at all is known, the capture time is returned.
 * `entries`, `state` and `report` may be passed by a caller that already loaded them.
 * Returns an ISO timestamp or null.
 */
export function lastWriteAt(root, task, files = [], { entries = null, state = null, report = null } = {}) {
  const taskId = typeof task === 'string' ? task : task?.task_id;
  const list = [...new Set((files || []).map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];
  entries ??= loadTouched(root).entries || [];
  state ??= loadState(root);
  report ??= readJson(`${workspace(root).reports}/${taskId}.json`, null);
  const agentId = report?._captured?.agent_id || null;
  const captured = state?.tasks?.[taskId]?.report_captured_at || report?._captured?.at || null;
  const times = [];
  for (const e of entries) {
    const mine = (taskId && e.task_id === taskId) || (agentId && e.agent_id === agentId);
    if (mine || list.includes(e.path)) times.push(e.at);
  }
  let missing = false;
  for (const f of list) {
    try {
      times.push(fs.statSync(path.join(root, f)).mtime.toISOString());
    } catch {
      missing = true;
    }
  }
  const history = state?.tasks?.[taskId]?.history || [];
  const start = [...history].reverse().find((h) => h.to === 'IN_PROGRESS');
  if (start?.at) times.push(start.at);
  if (missing) times.push(captured);
  const valid = times.filter((t) => t && !Number.isNaN(Date.parse(t)));
  if (!valid.length) return captured && !Number.isNaN(Date.parse(captured)) ? captured : null;
  return new Date(Math.max(...valid.map((t) => Date.parse(t)))).toISOString();
}
