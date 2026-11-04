// Plan loading, hashing, validation and execution-wave computation.
import fs from 'node:fs';
import path from 'node:path';
import { anyOverlap, matchAny, staticPrefix } from './glob.mjs';
import { readText, sha256Text } from './io.mjs';
import { workspace } from './paths.mjs';
import { INACTIVE_STATUSES, loadRequirements } from './requirements.mjs';
import { validateWith } from './schema.mjs';
import { overlappingGlobs, parallelism } from './schedule.mjs';

import { IMPLEMENTATION_AGENTS, READ_ONLY_AGENTS } from './agents.mjs';

export { AGENTS, IMPLEMENTATION_AGENTS, PLUGIN_PREFIX, READ_ONLY_AGENTS } from './agents.mjs';

// Paths no task may own: secrets, VCS internals, and the engine's own records.
export const UNOWNABLE = [
  '.env', '.env.*', '**/*.pem', '**/*.key', '.git/**', 'engineering/.ai-eos/**', 'engineering/checks.md',
  'engineering/recovery-log.md',
];

const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };
const ANCHORED = { anchored: true };

export function loadPlan(root) {
  const ws = workspace(root);
  const text = readText(ws.tasks, null);
  if (text === null) return { plan: null, errors: ['engineering/.ai-eos/tasks.json does not exist'] };
  let plan;
  try {
    plan = JSON.parse(text);
  } catch (err) {
    return { plan: null, errors: [`tasks.json is not valid JSON: ${err.message}`] };
  }
  const errors = validateWith('task', plan).map((e) => `tasks.json${e}`);
  return { plan, errors };
}

/** Plan markdown minus generated sections (they hold live status and must not affect the hash). */
export function stripGenerated(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/<!-- ai-eos:begin ([\w-]+) -->[\s\S]*?<!-- ai-eos:end \1 -->/g, '')
    .trim();
}

/** SHA-256 over plan.md (narrative only) and canonical tasks.json. Null when no plan exists. */
export function planHash(root) {
  const ws = workspace(root);
  const tasksText = readText(ws.tasks, null);
  if (tasksText === null) return null;
  let canonical;
  try {
    canonical = JSON.stringify(JSON.parse(tasksText));
  } catch {
    canonical = tasksText;
  }
  const md = stripGenerated(readText(ws.md('plan.md'), ''));
  return sha256Text(`${md}\n\u0000\n${canonical}`);
}

function byPriority(a, b) {
  const pa = PRIORITY_RANK[a.priority] ?? 9;
  const pb = PRIORITY_RANK[b.priority] ?? 9;
  return pa - pb || a.task_id.localeCompare(b.task_id);
}

/**
 * Schedule tasks into waves. A task enters a wave once all dependencies are in
 * earlier waves and its file ownership cannot overlap another task in the same wave.
 */
export function computeWaves(tasks) {
  const ids = new Set(tasks.map((t) => t.task_id));
  const remaining = [...tasks].filter((t) => t.depends_on.every((d) => ids.has(d)));
  const done = new Set();
  const waves = [];
  const serialized = [];
  while (remaining.length) {
    const ready = remaining.filter((t) => t.depends_on.every((d) => done.has(d))).sort(byPriority);
    if (!ready.length) {
      return { waves, serialized, cycle: remaining.map((t) => t.task_id).sort() };
    }
    const wave = [];
    for (const task of ready) {
      const clash = wave.find((w) => anyOverlap(w.files_owned, task.files_owned, ANCHORED));
      if (clash) {
        serialized.push({ task: task.task_id, conflicts_with: clash.task_id });
        continue;
      }
      wave.push(task);
    }
    for (const t of wave) {
      done.add(t.task_id);
      remaining.splice(remaining.indexOf(t), 1);
    }
    waves.push(wave.map((t) => t.task_id));
  }
  return { waves, serialized, cycle: null };
}

// ---------------------------------------------------------------- advisory plan-shape warnings (1.10.0)
// Warnings only: none of these is an error, none blocks approval or submission. They steer the plan toward
// small tasks that run side by side and checks whose PASS is reused (path-fresh) instead of re-run in full.

/** More XS tasks than this share of the plan (once it has more than XS_MIN_TASKS tasks) is a merge candidate. */
export const XS_SHARE_LIMIT = 0.4;
export const XS_MIN_TASKS = 8;
/** `time_budget_minutes` used when the config has none (null or absent): ~8 h. */
export const DEFAULT_TIME_BUDGET_MINUTES = 480;
// Whole-repo checks by nature (a build, a lint, a typecheck, a dependency or secret scan are always affected).
const WHOLE_REPO_CATEGORIES = new Set(['build', 'lint', 'typecheck', 'dependency', 'security']);

const idList = (ids, max = 3) => (ids.length > max ? `${ids.slice(0, max).join(', ')} and ${ids.length - max} more` : ids.join(', '));

/** Effective time budget in minutes: the configured positive number, else DEFAULT_TIME_BUDGET_MINUTES. */
export function timeBudgetMinutes(config) {
  const n = Number(config?.time_budget_minutes);
  return config?.time_budget_minutes != null && Number.isFinite(n) && n > 0 ? { minutes: n, source: 'config' } : { minutes: DEFAULT_TIME_BUDGET_MINUTES, source: 'default' };
}

/**
 * Advisory shape warnings over normalized tasks (pure):
 * - a check (catalog of config.checks and the tasks' validation) without `paths` and without `scoped_command`
 *   re-runs in full at every stage instead of reusing a path-fresh PASS (whole-repo categories are exempt);
 * - more than XS_SHARE_LIMIT of the tasks are XS when there are more than XS_MIN_TASKS tasks: merge them;
 * - an XL task on the critical path (`criticalPath`: task IDs) delays every dependent.
 */
export function planShapeWarnings(tasks, { config = null, criticalPath = [] } = {}) {
  const warnings = [];
  const byId = new Map(tasks.map((t) => [t.task_id, t]));

  const checks = new Map();
  const entry = (id) => {
    if (!checks.has(id)) checks.set(id, { paths: false, scoped: false, whole: false, tasks: [] });
    return checks.get(id);
  };
  for (const c of config?.checks || []) {
    if (!c?.check_id) continue;
    const e = entry(c.check_id);
    e.paths ||= Array.isArray(c.paths) && c.paths.length > 0;
    e.scoped ||= Boolean(c.scoped_command);
    e.whole ||= WHOLE_REPO_CATEGORIES.has(c.category);
  }
  for (const t of tasks) {
    for (const v of t.validation || []) {
      if (!v?.check_id) continue;
      const e = entry(v.check_id);
      e.paths ||= Array.isArray(v.paths) && v.paths.length > 0;
      e.scoped ||= Boolean(v.scoped_command);
      e.whole ||= WHOLE_REPO_CATEGORIES.has(v.category);
      if (!e.tasks.includes(t.task_id)) e.tasks.push(t.task_id);
    }
  }
  for (const [checkId, e] of checks) {
    if (!e.tasks.length || e.paths || e.scoped || e.whole) continue;
    warnings.push(`${checkId} (${idList(e.tasks)}) has neither paths nor scoped_command, so integration, the gate and recovery re-run it in full instead of reusing a path-fresh PASS: add \`paths\` (root-anchored globs of the code and tests it covers) and, where the runner takes file arguments, a \`scoped_command\` with {files} (a deliberate whole-repo check may stay as it is)`);
  }

  const xs = tasks.filter((t) => t.complexity === 'XS');
  if (tasks.length > XS_MIN_TASKS && xs.length / tasks.length > XS_SHARE_LIMIT) {
    warnings.push(`${xs.length} of ${tasks.length} tasks (${Math.round((xs.length / tasks.length) * 100)}%) are XS, more than ${Math.round(XS_SHARE_LIMIT * 100)}%: merge adjacent trivial tasks (same agent, neighbouring files) into one S/M task, since every task costs a dispatch, a report and a verification (${idList(xs.map((t) => t.task_id), 8)})`);
  }

  const xl = criticalPath.filter((id) => byId.get(id)?.complexity === 'XL');
  if (xl.length) {
    warnings.push(`${xl.join(', ')} ${xl.length > 1 ? 'are' : 'is'} XL on the critical path (${criticalPath.join(' → ')}): split ${xl.length > 1 ? 'them' : 'it'} into S/M tasks with narrow ownership so the dependents can start sooner`);
  }
  return warnings;
}

/** Full deterministic plan validation. Returns { ok, errors, warnings, waves, plan, hash }. */
export function planCheck(root, config) {
  const errors = [];
  const warnings = [];
  const ws = workspace(root);
  const { plan, errors: loadErrors } = loadPlan(root);
  errors.push(...loadErrors);
  if (readText(ws.md('plan.md'), null) === null) errors.push('engineering/plan.md does not exist');
  if (!plan || !Array.isArray(plan.tasks)) {
    return { ok: false, errors, warnings, waves: [], serialized: [], parallelism: null, plan, hash: null };
  }
  // Normalize so a schema-invalid task is reported, never crashes the analysis.
  const tasks = plan.tasks.filter((t) => t && typeof t.task_id === 'string').map((t) => ({
    ...t,
    depends_on: Array.isArray(t.depends_on) ? t.depends_on : [],
    requirement_ids: Array.isArray(t.requirement_ids) ? t.requirement_ids : [],
    files_owned: Array.isArray(t.files_owned) ? t.files_owned : [],
    validation: Array.isArray(t.validation) ? t.validation : [],
  }));
  const ids = new Map();
  for (const t of tasks) {
    if (ids.has(t.task_id)) errors.push(`Duplicate task ID ${t.task_id}`);
    ids.set(t.task_id, t);
  }

  const { requirements, duplicates } = loadRequirements(root);
  for (const d of duplicates) errors.push(`requirements.md defines ${d} more than once`);
  const reqById = new Map(requirements.map((r) => [r.id, r]));
  const covered = new Set();

  const checkCommands = new Map();
  for (const c of config?.checks || []) checkCommands.set(c.check_id, { command: c.command, from: 'config' });

  for (const t of tasks) {
    const where = t.task_id;
    for (const dep of t.depends_on || []) {
      if (dep === t.task_id) errors.push(`${where} depends on itself`);
      else if (!ids.has(dep)) errors.push(`${where} depends on unknown task ${dep}`);
    }
    for (const req of t.requirement_ids || []) {
      const r = reqById.get(req);
      if (!r) errors.push(`${where} references ${req}, which is not defined in requirements.md`);
      else if (INACTIVE_STATUSES.has(r.status)) errors.push(`${where} references ${req}, whose status is ${r.status}`);
      covered.add(req);
    }
    if (t.status !== 'PENDING') errors.push(`${where} has status ${t.status}; planned tasks must be PENDING`);
    const owned = t.files_owned || [];
    if (IMPLEMENTATION_AGENTS.includes(t.agent) && owned.length === 0) {
      errors.push(`${where} is assigned to ${t.agent} but owns no files (files_owned is empty)`);
    }
    if (READ_ONLY_AGENTS.includes(t.agent)) {
      const outside = owned.filter((g) => !String(g).replace(/^\.\//, '').startsWith('engineering/'));
      if (outside.length) errors.push(`${where}: ${t.agent} is read-only but owns ${outside.join(', ')}`);
    }
    for (const d of t.files_deleted || []) {
      if (!anyOverlap([d], owned, ANCHORED) || !matchAny(String(d).replace(/\*+/g, 'x'), owned, ANCHORED)) {
        errors.push(`${where}: files_deleted ${d} is not inside the task's files_owned`);
      }
    }
    for (const g of owned) {
      // A typo in an ownership glob means every edit by the agent is denied; catch it at planning time.
      const prefix = staticPrefix(g);
      if (prefix && !fs.existsSync(path.join(root, prefix))) {
        warnings.push(`${where} owns ${g} but ${prefix} does not exist yet (fine if the task creates it; otherwise a typo that would block every edit)`);
      }
      if (matchAny(String(g).replace(/\*+/g, 'x'), UNOWNABLE) || anyOverlap([g], ['engineering/.ai-eos/**', '.git/**'], ANCHORED)) {
        errors.push(`${where} claims protected path ${g}`);
      }
    }
    if ((t.validation || []).length === 0 && !t.validation_waiver) {
      errors.push(`${where} has no validation commands and no validation_waiver`);
    }
    for (const v of t.validation || []) {
      const seen = checkCommands.get(v.check_id);
      if (seen && seen.command !== v.command) {
        errors.push(`${v.check_id} has conflicting commands ("${seen.command}" in ${seen.from} vs "${v.command}" in ${where})`);
      } else if (!seen) {
        checkCommands.set(v.check_id, { command: v.command, from: where });
      }
    }
  }

  for (const r of requirements) {
    if (!INACTIVE_STATUSES.has(r.status) && !covered.has(r.id)) {
      errors.push(`${r.id} (${r.title}) is not covered by any task`);
    }
  }
  if (requirements.length === 0) errors.push('requirements.md defines no requirements (## REQ-NNN — Title)');

  const { waves, serialized, cycle } = computeWaves(tasks);
  if (cycle) errors.push(`Dependency cycle among: ${cycle.join(', ')}`);
  for (const s of serialized) {
    // Name the overlapping globs so the planner can narrow ownership and get the pair running in parallel.
    const globs = overlappingGlobs(ids.get(s.task)?.files_owned, ids.get(s.conflicts_with)?.files_owned)
      .map(([a, b]) => (a === b ? `\`${a}\`` : `\`${a}\` ↔ \`${b}\``));
    warnings.push(`${s.task} serialized after ${s.conflicts_with} (file ownership may overlap${globs.length ? `: ${globs.join(', ')}` : ''})`);
  }

  const par = parallelism({ tasks }, waves);
  warnings.push(...planShapeWarnings(tasks, { config, criticalPath: par.critical_path }));

  const unique = [...new Set(errors)];
  return {
    ok: unique.length === 0,
    schemaValid: loadErrors.length === 0,
    errors: unique,
    warnings: [...new Set(warnings)],
    waves,
    serialized,
    parallelism: par,
    plan,
    hash: planHash(root),
  };
}

export function taskById(plan, taskId) {
  return plan?.tasks?.find((t) => t.task_id === taskId) || null;
}
