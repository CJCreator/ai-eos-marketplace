// Orchestrator run state (engineering/.ai-eos/run.json): which command, arguments and flags the main session is
// running, and the stage and step it is at. Written at each section boundary of a command so that a session which
// was compacted or resumed can reload the right procedure (SessionStart injects it; PreCompact copies it into the
// checkpoint). Local runtime file, like session.json.
import { nowIso, readJson, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';

export const RUN_FILE = 'run.json';
const KEYS = ['command', 'args', 'flags', 'stage', 'step'];

export function runStatePath(root) {
  return `${workspace(root).dot}/${RUN_FILE}`;
}

/** The run state `{ command, args, flags, stage, step, updated_at }`, or null when none was written. */
export function readRunState(root) {
  try {
    const run = readJson(runStatePath(root), null);
    return run && typeof run === 'object' && !Array.isArray(run) ? run : null;
  } catch {
    return null;
  }
}

/**
 * Merge `patch` into the run state and stamp `updated_at`. Only the keys command, args, flags, stage and step are
 * kept; a key that is undefined in the patch keeps its previous value. Returns the merged state.
 */
export function writeRunState(root, patch = {}) {
  const clean = {};
  for (const k of KEYS) if (patch && patch[k] !== undefined) clean[k] = patch[k];
  return updateJson(runStatePath(root), {}, (data) => {
    const next = { ...(data && typeof data === 'object' ? data : {}), ...clean, updated_at: nowIso() };
    for (const k of Object.keys(data)) delete data[k];
    Object.assign(data, next);
    return { ...data };
  });
}
