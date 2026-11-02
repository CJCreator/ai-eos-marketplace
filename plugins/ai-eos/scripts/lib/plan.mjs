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

  const unique = [...new Set(errors)];
  return {
    ok: unique.length === 0,
    schemaValid: loadErrors.length === 0,
    errors: unique,
    warnings: [...new Set(warnings)],
    waves,
    serialized,
    parallelism: parallelism({ tasks }, waves),
    plan,
    hash: planHash(root),
  };
}

export function taskById(plan, taskId) {
  return plan?.tasks?.find((t) => t.task_id === taskId) || null;
}
