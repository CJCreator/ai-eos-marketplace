// Project configuration: engineering/ai-eos.config.json merged over safe defaults.
import { readJson, sha256Text } from './io.mjs';
import { MODEL_DEFAULTS } from './models.mjs';
import { workspace } from './paths.mjs';
import { validateWith } from './schema.mjs';

export const CATEGORIES = [
  'build', 'lint', 'typecheck', 'unit', 'integration', 'e2e', 'regression', 'security',
  'dependency', 'accessibility', 'performance', 'documentation', 'other',
];

export const DEFAULTS = Object.freeze({
  schema_version: 1,
  require_plan_approval: true,
  max_recovery_attempts: 3,
  // Overall safety ceiling on agents running at once (task agents, analysts, planners and reviewers together).
  // The per-model caps in models.max_concurrent are what normally bound the pool.
  max_parallel_agents: 50,
  // "rolling": dispatch any ready task from any wave, critical path first, as soon as a slot frees up.
  // "waves": 1.5.0 behaviour, only tasks of the first wave that has a ready task.
  scheduling: 'rolling',
  // "rolling": verify each task as it reports (PASS evidence scoped to exclude running tasks' ownership).
  // "wave": 1.5.0 behaviour, verify only on a quiet tree (no locks held).
  verification: 'rolling',
  // Impact-based checks: a check that declares `paths` keeps its PASS fresh while the files under those paths are
  // unchanged, and `check run --files` runs its scoped_command for task verification. false = strict full-tree rule.
  impact: { enabled: true },
  // Checks `aieos check run-many` runs at the same time: "auto" = max(2, min(8, cpus - 1)); a number wins.
  parallel_checks: 'auto',
  // A lock older than this with no file activity from its agent counts as stale (agent died silently).
  stale_lock_minutes: 15,
  // Minutes of agent work per task complexity when fewer than 3 earlier durations are recorded for it,
  // plus a fixed verification cost per task (scripts/lib/estimate.mjs).
  estimates: { XS: 5, S: 10, M: 20, L: 35, XL: 60, verify_minutes: 2 },
  // `plan check` warns (and names the L/XL critical-path tasks to split) when the rolling estimate exceeds this.
  // null or absent means the default budget of 480 minutes (plan.mjs timeBudgetMinutes); set a large number to relax it.
  time_budget_minutes: 480,
  // "pointer": `tasks dispatch` returns a short prompt that tells the agent to claim and fetch its own packet
  // (the orchestrator re-emits a few lines, not ~3 KB). "inline": the full packet is the prompt, as before.
  packet_delivery: 'pointer',
  // Review cadence: an incremental review is due once this many verified tasks are pending review (review.mjs).
  // required_for: tasks with one of these permission levels, priorities or complexities need a code-review record
  // before the gate passes (reviewRequired below); a task can also carry review_required: true.
  review: { min_pending: 8, required_for: ['P2', 'critical'] },
  // Batch verification (`aieos tasks settle`, lib/settle.mjs). async: an eligible settle runs in a background batch.
  // debounce_s: wait this long after the last report before a batch starts. max_complexity: the largest complexity
  // settled without an agent review. agent_tests_from: from this complexity a passing agent test run is needed.
  // concurrent_fail_limit: FAILs seen while other tasks run before the verification is parked as concurrent.
  settle: { async: true, debounce_s: 20, max_complexity: 'L', agent_tests_from: 'L', concurrent_fail_limit: 3 },
  // Minutes allowed for the whole final review and verification (reviews, mandatory checks, corrections, re-verification,
  // delta review, gate), counted from the end of implementation (lib/verifyclock.mjs). 0 = no deadline.
  verify_budget_minutes: 20,
  // A running task past overdue_factor × its estimate is OVERDUE (`lock list`, `tasks ready`, status).
  overdue_factor: 2,
  // /ai-eos:go commits the result when true.
  commit_on_ship: false,
  // Hooks auto-allow tool calls the guards have no objection to; deletions and changes outside
  // the approved plan still ask, and deny rules always apply. Set false for prompts as usual.
  auto_allow: true,
  regulated: false,
  mandatory_categories: ['build', 'lint', 'typecheck', 'unit'],
  checks: [],
  guards: {
    extra_protected_paths: [],
    extra_secret_paths: [],
    extra_sensitive_paths: [],
    exempt_paths: [],
    extra_blocked_commands: [],
    extra_sensitive_commands: [],
    extra_deploy_commands: [],
    allow_commands: [],
    protected_branches: ['main', 'master', 'production', 'prod', 'release/*'],
    // "ask": deletions, unplanned P2 and off-plan concerns prompt you. "classifier": in auto mode, leave
    // them to Claude Code's classifier (governance/outward-facing/modified-script concerns still ask).
    concerns: 'ask',
  },
  format: { enabled: false, commands: {}, timeout_s: 15 },
  syntax_checks: true,
  deploy: { commands: [], post_deploy_checks: [] },
  // Model routing per agent and task complexity (scripts/lib/models.mjs).
  models: structuredClone(MODEL_DEFAULTS),
  // Live view inside Claude Code (hooks/register.tsx): the pane and the band above the prompt.
  // motion: full | reduced (no tweens or marquee) | off (static redraw on change). cards: all |
  // milestones (dispatch, verified, failed, blocked, completed) | off. budget_usd is informational.
  live: { enabled: true, auto_open: true, motion: 'full', cards: 'milestones', notify: true, tick_ms: 1000, budget_usd: null },
  // Spending cap in USD for one workflow (usage.json, written by the live view). Under a valid autopilot policy
  // `tasks dispatch` stops at 100 % and parks a `budget` decision; at 80 % a `budget` notification goes out. Without
  // autopilot, or without usage data, it only warns. null = no cap (live.budget_usd, 1.8.x, is read as a fallback).
  budget_usd: null,
  // Notifications outside the terminal (scripts/lib/notify.mjs): no channel = nothing is sent.
  notify: { channels: [], on: ['decision', 'blocked', 'completed', 'overdue', 'budget'], max_per_hour: 30, code_ttl_minutes: 1440 },
  // `autopilot` has no default: absent means 1.7.0 behaviour. `aieos autopilot propose` writes it (lib/autopilot.mjs).
});

/**
 * Whether a task needs a code-review record before the gate passes: the task carries review_required (on the plan
 * task or its workflow-state entry), or its permission level, priority or complexity is listed in review.required_for.
 */
export function reviewRequired(task, config = DEFAULTS, stateEntry = null) {
  if (!task) return false;
  if (task.review_required === true || stateEntry?.review_required === true) return true;
  const listed = new Set(config?.review?.required_for || DEFAULTS.review.required_for);
  return [task.permission_level, task.priority, task.complexity].some((v) => v !== undefined && listed.has(v));
}

// Keys of the autopilot block that are not part of its approval hash (provenance and explanation only).
export const AUTOPILOT_UNHASHED = ['proposed_from', 'summary'];

/** JSON with object keys sorted at every level (arrays keep their order). */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** SHA-256 of the canonical autopilot block without proposed_from and summary; null for no block. */
export function autopilotBlockHash(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  const copy = { ...block };
  for (const k of AUTOPILOT_UNHASHED) delete copy[k];
  return sha256Text(canonicalJson(copy));
}

/**
 * The autopilot block exactly as written in ai-eos.config.json (not merged with anything), with the
 * config's validation errors. { block, errors, present }.
 */
export function rawAutopilot(root) {
  let raw;
  try {
    raw = readJson(workspace(root).config, null);
  } catch (err) {
    return { block: null, errors: [err.message], present: true };
  }
  if (raw === null) return { block: null, errors: [], present: false };
  return { block: raw.autopilot ?? null, errors: validateWith('config', raw), present: true };
}

/**
 * Load config for a project root. Returns { config, errors }. Invalid config never
 * throws inside hooks: callers fall back to defaults and surface the errors.
 */
export function loadConfig(root) {
  const ws = workspace(root);
  let raw;
  try {
    raw = readJson(ws.config, null);
  } catch (err) {
    return { config: structuredClone(DEFAULTS), errors: [err.message], present: true };
  }
  if (raw === null) return { config: structuredClone(DEFAULTS), errors: [], present: false };
  const errors = validateWith('config', raw);
  if (errors.length) return { config: structuredClone(DEFAULTS), errors, present: true };
  const config = structuredClone(DEFAULTS);
  for (const [key, value] of Object.entries(raw)) {
    if (key === '$schema') continue;
    if (['guards', 'format', 'deploy', 'models', 'live', 'estimates', 'impact', 'notify', 'review', 'settle'].includes(key)) {
      config[key] = { ...config[key], ...value };
    } else {
      config[key] = value;
    }
  }
  // protected_branches extends the defaults rather than replacing them.
  config.guards.protected_branches = [
    ...new Set([...DEFAULTS.guards.protected_branches, ...(raw.guards?.protected_branches || [])]),
  ];
  return { config, errors: [], present: true };
}
