// Model routing: which model each agent dispatch uses. Deterministic, so the same task always gets the
// same model and the choice is explainable. The orchestrator passes the result as the Agent tool's
// `model` on every dispatch; agent files declare `model: inherit`, so a dispatch without a model
// (routing disabled) runs on the session model.
//
// Principle: fast models for well-specified, mechanical work; the strongest model where judgment and
// missed issues are expensive (architecture, security, review, large or sensitive tasks, failed fixes).
import { IMPLEMENTATION_AGENTS } from './agents.mjs';

/** Aliases accepted by Claude Code's Agent tool / agent frontmatter, weakest to strongest where ordered. */
export const LADDER = ['haiku', 'sonnet', 'opus'];
export const MODEL_VALUES = ['haiku', 'sonnet', 'opus', 'fable', 'inherit'];

export const AGENT_DEFAULT_MODELS = Object.freeze({
  // Structured extraction and evidence gathering over many files: fast and accurate enough.
  'requirement-analyst': 'sonnet',
  'repository-analyst': 'sonnet',
  // Judgment-heavy: trade-offs, threat analysis, finding subtle defects. Misses are costly.
  'architecture-analyst': 'opus',
  // Planning fan-out: one planner per requirement group decomposes work into tasks (P12).
  'task-planner': 'opus',
  'security-engineer': 'opus',
  'code-reviewer': 'opus',
  // Implementation defaults; per-task routing by complexity overrides these (see BY_COMPLEXITY).
  'frontend-engineer': 'sonnet',
  'backend-engineer': 'sonnet',
  'qa-engineer': 'sonnet',
  // Templated release notes/checklists from recorded evidence.
  'release-engineer': 'sonnet',
});

export const BY_COMPLEXITY = Object.freeze({ XS: 'haiku', S: 'sonnet', M: 'sonnet', L: 'opus', XL: 'opus' });

export const MODEL_DEFAULTS = Object.freeze({
  enabled: true,
  agents: {},
  by_complexity: { ...BY_COMPLEXITY },
  // Most agents of ANY kind (task agents, analysts, planners, reviewers) running at once per model family; null = no
  // limit of its own (max_parallel_agents is the overall safety ceiling). A family that is full spills eligible work
  // down to the next cheaper family (see `spill`, lib/capacity.mjs).
  max_concurrent: { fable: 5, opus: 5, sonnet: 5, haiku: null },
  // Spill-down when a family is at its cap: the work runs on the next cheaper family with room instead of waiting,
  // but never below its floor. Never spilled (they wait for their own model): P2 tasks, critical priority, recovery
  // work, regulated security/code review. floor_by_complexity applies to implementation tasks (XL: opus = waits);
  // floor_by_agent to analysts, planners and reviewers (null = never spills). enabled=false restores plain waiting.
  spill: {
    enabled: true,
    floor_by_complexity: { XS: 'haiku', S: 'haiku', M: 'haiku', L: 'sonnet', XL: 'opus' },
    floor_by_agent: {
      'repository-analyst': 'haiku', 'task-planner': 'sonnet', 'code-reviewer': 'sonnet',
      'requirement-analyst': null, 'architecture-analyst': null, 'security-engineer': null, 'release-engineer': null,
    },
  },
  sensitive_min: 'opus',
  escalate_on_recovery: true,
  // Reviews of small diffs that touch no sensitive (P2) file run on review_small_model (0 disables).
  review_small_diff_lines: 150,
  review_small_model: 'sonnet',
});

export const REVIEWERS = ['code-reviewer', 'security-engineer', 'architecture-analyst'];

const rank = (m) => LADDER.indexOf(m);
const atLeast = (m, min) => (rank(m) !== -1 && rank(min) !== -1 && rank(m) < rank(min) ? min : m);

/**
 * Resolve the model for one dispatch.
 * @param {object} config  project config (config.models optional)
 * @param {object} p       { agent, task?, recoveryLevel? (0 = first try, 1 = first correction, …), regulated? }
 * @returns {{ model: string, reason: string }}  model 'inherit' means: omit `model`, use the session's.
 */
export function resolveModel(config, { agent, task = null, recoveryLevel = 0 }) {
  const m = { ...MODEL_DEFAULTS, ...(config?.models || {}) };
  m.by_complexity = { ...BY_COMPLEXITY, ...(config?.models?.by_complexity || {}) };
  if (m.enabled === false) return { model: 'inherit', reason: 'model routing disabled (models.enabled=false)' };

  let model;
  let reason;
  if (m.agents?.[agent]) {
    model = m.agents[agent];
    reason = `configured for ${agent} (models.agents)`;
  } else if (task && IMPLEMENTATION_AGENTS.includes(agent) && m.by_complexity[task.complexity]) {
    model = m.by_complexity[task.complexity];
    reason = `complexity ${task.complexity}`;
  } else {
    model = AGENT_DEFAULT_MODELS[agent] || 'inherit';
    reason = `default for ${agent || 'unknown agent'}`;
  }

  // Sensitive work (P2: auth, migrations, dependencies, CI) and critical-priority tasks get the strong model.
  if (task && m.sensitive_min && (task.permission_level === 'P2' || task.priority === 'critical')) {
    const next = atLeast(model, m.sensitive_min);
    if (next !== model) {
      reason += `; raised to ${next} (${task.permission_level === 'P2' ? 'P2 sensitive' : 'critical priority'})`;
      model = next;
    }
  }
  if (config?.regulated && ['security-engineer', 'code-reviewer'].includes(agent)) {
    const next = atLeast(model, 'opus');
    if (next !== model) { reason += '; raised to opus (regulated project)'; model = next; }
  }

  // A failed check means the first model was not enough: step up the ladder for each correction.
  if (m.escalate_on_recovery !== false && recoveryLevel > 0 && rank(model) !== -1) {
    const next = LADDER[Math.min(LADDER.length - 1, rank(model) + recoveryLevel)];
    if (next !== model) {
      reason += `; escalated to ${next} for recovery (level ${recoveryLevel})`;
      model = next;
    }
  }
  return { model, reason };
}

/**
 * Recovery level for a task: 1 once a check of it failed and is under recovery, +1 per failed
 * correction; +1 when the previous agent ended without a valid report or reported `failed`
 * (the model did not manage the task, so the next dispatch steps up).
 */
export function recoveryLevel(recovery, taskId, state = null) {
  let level = 0;
  for (const item of recovery?.items || []) {
    if (item.status !== 'OPEN' || !(item.task_ids || []).includes(taskId)) continue;
    const failed = (item.attempts || []).filter((a) => a.verdict !== 'PASS').length;
    level = Math.max(level, 1 + failed);
  }
  const t = state?.tasks?.[taskId];
  if (t && (t.report_invalid === true || t.state === 'FAILED')) level += 1;
  return level;
}

/** Routing table for every agent (no task context), for analysts and reviewers. */
export function agentModels(config) {
  return Object.fromEntries(Object.keys(AGENT_DEFAULT_MODELS).map((a) => [a, resolveModel(config, { agent: a })]));
}

/**
 * Reviewer models for a diff: the defaults (opus) for large or sensitive changes, a faster model for
 * small ones. A configured models.agents entry and the regulated floor always win.
 * @param {{ lines: number, sensitive: string[] }} diff  changed lines and P2 files in the diff
 */
export function reviewModels(config, diff) {
  const m = { ...MODEL_DEFAULTS, ...(config?.models || {}) };
  const small = Number(m.review_small_diff_lines) > 0 && diff.lines <= Number(m.review_small_diff_lines) && diff.sensitive.length === 0;
  return Object.fromEntries(REVIEWERS.map((agent) => {
    const base = resolveModel(config, { agent });
    if (!small || m.enabled === false || m.agents?.[agent] || (config?.regulated && agent !== 'architecture-analyst')) {
      const why = small ? base.reason : `${base.reason}; diff ${diff.lines} lines${diff.sensitive.length ? `, sensitive: ${diff.sensitive.slice(0, 3).join(', ')}` : ''}`;
      return [agent, { model: base.model, reason: why }];
    }
    return [agent, { model: m.review_small_model, reason: `small diff (${diff.lines} lines ≤ ${m.review_small_diff_lines}, no sensitive files)` }];
  }));
}

/**
 * Per-family concurrency limits { fable: 5, opus: 5, sonnet: 5 } from config.models.max_concurrent merged over the
 * defaults. Only integers >= 1 are limits: null (haiku by default) and anything else mean no limit of its own, and
 * 'inherit' (the session model) is never capped. Routing disabled (models.enabled=false): no limits.
 */
export function modelCaps(config) {
  if (config?.models?.enabled === false) return {};
  const raw = { ...MODEL_DEFAULTS.max_concurrent, ...(config?.models?.max_concurrent || {}) };
  const out = {};
  for (const [k, v] of Object.entries(raw)) if (k !== 'inherit' && Number.isInteger(v) && v >= 1) out[k] = v;
  return out;
}
