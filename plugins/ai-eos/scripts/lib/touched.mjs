// Record of files changed during a workflow, per agent (written by the PostToolUse hook).
import { nowIso, readJson, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';

const EMPTY = { entries: [] };
// Integration attribution reads every entry: keep a generous window (the file is git-ignored and archived per workflow).
const MAX_ENTRIES = 20000;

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
