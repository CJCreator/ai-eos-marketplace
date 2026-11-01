// Model routing: which model each agent dispatch uses. Deterministic, so the same task always gets the
// same model and the choice is explainable. The orchestrator passes the result as the Agent tool's
// `model`; agent frontmatter carries the same per-agent defaults for dispatches that omit it.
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
  sensitive_min: 'opus',
  escalate_on_recovery: true,
});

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

/** Recovery level for a task: 1 once a check of it failed and is under recovery, +1 per failed correction. */
export function recoveryLevel(recovery, taskId) {
  let level = 0;
  for (const item of recovery?.items || []) {
    if (item.status !== 'OPEN' || !(item.task_ids || []).includes(taskId)) continue;
    const failed = (item.attempts || []).filter((a) => a.verdict !== 'PASS').length;
    level = Math.max(level, 1 + failed);
  }
  return level;
}

/** Routing table for every agent (no task context), for analysts and reviewers. */
export function agentModels(config) {
  return Object.fromEntries(Object.keys(AGENT_DEFAULT_MODELS).map((a) => [a, resolveModel(config, { agent: a })]));
}
