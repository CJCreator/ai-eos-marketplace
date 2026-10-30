// Record of files changed during a workflow, per agent (written by the PostToolUse hook).
import { nowIso, readJson, updateJson } from './io.mjs';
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
