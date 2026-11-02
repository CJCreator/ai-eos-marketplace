// Workflow and task state machines persisted in engineering/.ai-eos/state.json.
// History is append-only; illegal transitions throw.
import { appendEvent } from './events.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { notifyTransition } from './notify.mjs';
import { workspace } from './paths.mjs';
import { refreshProgress } from './progress.mjs';
import { validateWith } from './schema.mjs';

export const WORKFLOW_STATES = [
  'DRAFT', 'ANALYZING', 'PLANNING', 'AWAITING_APPROVAL', 'READY', 'IN_PROGRESS', 'INTEGRATING',
  'VERIFYING', 'RECOVERING', 'BLOCKED', 'COMPLETED', 'FAILED',
];

export const TASK_STATES = ['PENDING', 'READY', 'IN_PROGRESS', 'REPORTED', 'VERIFIED', 'BLOCKED', 'FAILED'];

// Transitions any actor may request through `aieos state set`.
const WORKFLOW_TRANSITIONS = {
  DRAFT: ['ANALYZING', 'PLANNING'],
  ANALYZING: ['PLANNING', 'DRAFT'],
  PLANNING: ['ANALYZING', 'AWAITING_APPROVAL', 'READY'],
  AWAITING_APPROVAL: ['PLANNING', 'ANALYZING'],
  READY: ['IN_PROGRESS', 'PLANNING', 'AWAITING_APPROVAL'],
  IN_PROGRESS: ['INTEGRATING', 'AWAITING_APPROVAL'],
  INTEGRATING: ['IN_PROGRESS', 'VERIFYING', 'AWAITING_APPROVAL'],
  VERIFYING: ['RECOVERING', 'IN_PROGRESS', 'COMPLETED', 'AWAITING_APPROVAL'],
  RECOVERING: ['VERIFYING', 'IN_PROGRESS', 'AWAITING_APPROVAL'],
  BLOCKED: [],
  COMPLETED: ['ANALYZING', 'PLANNING', 'IN_PROGRESS', 'VERIFYING', 'AWAITING_APPROVAL'],
  FAILED: [],
};

// Transitions reserved for specific actors. Everything else is rejected for them.
const RESTRICTED = {
  // Only a recorded human approval (or approval not required) moves a plan to READY.
  'AWAITING_APPROVAL->READY': ['hook:approval', 'human', 'autopilot'],
  // Only the human-only CLI leaves BLOCKED / FAILED.
  'BLOCKED->RECOVERING': ['human'],
  'BLOCKED->PLANNING': ['human'],
  'BLOCKED->ANALYZING': ['human'],
  'FAILED->PLANNING': ['human'],
  'FAILED->ANALYZING': ['human'],
};

// Automatic transitions performed by the engine itself (recovery limit, approval invalidation).
const ENGINE = {
  '*->BLOCKED': ['engine:recovery', 'engine:task', 'human'],
  '*->FAILED': ['human', 'engine:state'],
};

const TASK_TRANSITIONS = {
  PENDING: ['READY', 'IN_PROGRESS', 'BLOCKED'],
  READY: ['IN_PROGRESS', 'BLOCKED', 'PENDING'],
  IN_PROGRESS: ['REPORTED', 'BLOCKED', 'FAILED', 'READY'],
  // REPORTED -> READY: a speculative start cancelled after its report because a dependency failed (lib/speculative.mjs).
  REPORTED: ['VERIFIED', 'IN_PROGRESS', 'BLOCKED', 'FAILED', 'READY'],
  VERIFIED: ['IN_PROGRESS', 'BLOCKED'],
  BLOCKED: ['READY', 'IN_PROGRESS'],
  FAILED: ['READY', 'IN_PROGRESS'],
};

export function newState({ workflowId } = {}) {
  const at = nowIso();
  return {
    schema_version: 1,
    workflow_id: workflowId || `WF-${at.slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6)}`,
    state: 'DRAFT',
    created_at: at,
    updated_at: at,
    history: [{ at, from: null, to: 'DRAFT', actor: 'engine:init', reason: 'workspace initialized' }],
    tasks: {},
    release: { status: 'NOT_STARTED', version: null, updated_at: null },
    counters: {},
  };
}

export function loadState(root) {
  const state = readJson(workspace(root).state, null);
  if (!state) return null;
  const errors = validateWith('workflow-state', state);
  if (errors.length) throw new Error(`state.json is invalid: ${errors.slice(0, 5).join('; ')}`);
  return state;
}

/** Can `actor` move the workflow from `from` to `to`? Returns null or a reason string. */
export function transitionError(from, to, actor) {
  if (!WORKFLOW_STATES.includes(to)) return `Unknown state "${to}"`;
  if (from === to) return null;
  if (to === 'BLOCKED') {
    return ENGINE['*->BLOCKED'].includes(actor) ? null : `Only the engine or a human can set BLOCKED (actor ${actor})`;
  }
  if (to === 'FAILED') {
    return ENGINE['*->FAILED'].includes(actor) ? null : `Only a human can set FAILED (actor ${actor})`;
  }
  const key = `${from}->${to}`;
  if (RESTRICTED[key]) {
    return RESTRICTED[key].includes(actor) ? null : `${key} is reserved for ${RESTRICTED[key].join(' / ')} (actor ${actor})`;
  }
  if (from === 'PLANNING' && to === 'READY' && actor !== 'engine:plan') {
    return 'PLANNING->READY happens only via `aieos plan check --submit` when approval is not required';
  }
  if (to === 'COMPLETED' && actor !== 'engine:gate') {
    return 'COMPLETED is set only by `aieos gate --complete` after all gates pass';
  }
  if (!(WORKFLOW_TRANSITIONS[from] || []).includes(to)) {
    return `Illegal transition ${from} -> ${to}`;
  }
  return null;
}

/** Transition the workflow state under lock. Throws on an illegal transition. */
export function setWorkflowState(root, to, { actor, reason = '' }) {
  let from = null;
  const result = updateJson(workspace(root).state, null, (state) => {
    if (!state) throw new Error('No AI-EOS workspace (run `aieos init`)');
    const err = transitionError(state.state, to, actor);
    if (err) throw new Error(err);
    if (state.state !== to) {
      const at = nowIso();
      from = state.state;
      state.history.push({ at, from: state.state, to, actor, reason });
      state.state = to;
      state.updated_at = at;
    }
    return state.state;
  });
  // The event and the progress refresh happen after the record is written, outside its lock.
  if (from !== null) {
    appendEvent(root, 'state', { from, to, actor, reason });
    refreshProgress(root);
    // BLOCKED / COMPLETED reach the developer outside the terminal (lib/notify.mjs; a no-op without channels).
    notifyTransition(root, { from, to, reason });
  }
  return result;
}

export function taskTransitionError(from, to) {
  if (!TASK_STATES.includes(to)) return `Unknown task state "${to}"`;
  if (from === to) return null;
  if (!(TASK_TRANSITIONS[from] || []).includes(to)) return `Illegal task transition ${from} -> ${to}`;
  return null;
}

/** Mutate a task's live state. `extra` fields (report_captured_at, report_invalid) are merged. */
export function setTaskState(root, taskId, to, { actor, reason = '', extra = {} }) {
  let from = null;
  const task = updateJson(workspace(root).state, null, (state) => {
    if (!state) throw new Error('No AI-EOS workspace (run `aieos init`)');
    const at = nowIso();
    const task = state.tasks[taskId] || { state: 'PENDING', updated_at: at, history: [] };
    const err = taskTransitionError(task.state, to);
    if (err) throw new Error(`${taskId}: ${err}`);
    if (task.state !== to) {
      from = task.state;
      task.history.push({ at, from: task.state, to, actor, reason });
      task.state = to;
    }
    Object.assign(task, extra);
    task.updated_at = at;
    state.tasks[taskId] = task;
    state.updated_at = at;
    return task;
  });
  if (from !== null) {
    appendEvent(root, 'task', { task_id: taskId, from, to, actor, reason });
    refreshProgress(root);
  }
  return task;
}

export function taskState(state, taskId) {
  return state?.tasks?.[taskId]?.state || 'PENDING';
}

export function bumpCounter(root, name) {
  return updateJson(workspace(root).state, null, (state) => {
    if (!state) return 0;
    state.counters = state.counters || {};
    state.counters[name] = (state.counters[name] || 0) + 1;
    return state.counters[name];
  });
}

export function setReleaseStatus(root, status, { version } = {}) {
  return updateJson(workspace(root).state, null, (state) => {
    if (!state) throw new Error('No AI-EOS workspace');
    state.release.status = status;
    if (version !== undefined) state.release.version = version;
    state.release.updated_at = nowIso();
    return state.release;
  });
}
