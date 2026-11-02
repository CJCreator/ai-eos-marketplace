// Agent roster. Kept dependency-free so the PreToolUse guards load fast.
export const PLUGIN_PREFIX = 'ai-eos:';
export const AGENTS = [
  'requirement-analyst', 'repository-analyst', 'architecture-analyst', 'frontend-engineer',
  'backend-engineer', 'qa-engineer', 'security-engineer', 'code-reviewer', 'release-engineer', 'task-planner',
];
export const IMPLEMENTATION_AGENTS = ['frontend-engineer', 'backend-engineer', 'qa-engineer', 'release-engineer'];
export const READ_ONLY_AGENTS = AGENTS.filter((a) => !IMPLEMENTATION_AGENTS.includes(a));
