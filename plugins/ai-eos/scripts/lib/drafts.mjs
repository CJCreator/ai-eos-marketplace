// Planning fan-out (P12): task-planner drafts (engineering/.ai-eos/drafts/PLANDR-NNN.json, `{ tasks: [...] }`)
// merged into tasks.json. Pure merge logic here; the CLI (`aieos plan merge`) applies the workflow rules.
import fs from 'node:fs';
import { workspace } from './paths.mjs';
import { loadSchema, validate } from './schema.mjs';

export const draftsDir = (root) => `${workspace(root).dot}/drafts`;
const DRAFT_FILE = /^(PLANDR-(\d{3,}))\.json$/;

/** Schema of one draft: the plan schema's task definition, wrapped as `{ tasks: [task, …] }`. */
function draftSchema() {
  const plan = loadSchema('task');
  return {
    $defs: plan.$defs,
    type: 'object',
    required: ['tasks'],
    additionalProperties: false,
    properties: {
      summary: { type: 'string' },
      tasks: { type: 'array', minItems: 1, items: { $ref: '#/$defs/task' } },
    },
  };
}

/** Every draft, sorted by number: [{ id, file, tasks, errors }]. A draft that does not parse or validate has errors. */
export function loadDrafts(root) {
  const dir = draftsDir(root);
  if (!fs.existsSync(dir)) return [];
  const schema = draftSchema();
  return fs.readdirSync(dir)
    .map((f) => DRAFT_FILE.exec(f))
    .filter(Boolean)
    .sort((a, b) => Number(a[2]) - Number(b[2]) || a[1].localeCompare(b[1]))
    .map((m) => {
      const file = `${dir}/${m[0]}`;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        return { id: m[1], file, tasks: [], errors: [`not valid JSON: ${err.message}`] };
      }
      const errors = validate(schema, data);
      return { id: m[1], file, tasks: errors.length ? [] : data.tasks, errors };
    });
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Merge drafts into the existing task list. Existing tasks are kept; a draft task identical to an
 * existing one is skipped (re-running a merge is a no-op). Refusals are returned, never thrown.
 * @param {object[]} existing  tasks already in tasks.json
 * @param {{ id: string, tasks: object[], errors: string[] }[]} drafts
 * @returns {{ tasks, added: string[], unchanged: string[], invalid: {draft, errors}[],
 *             duplicates: {task_id, sources: string[]}[], unresolved: {task_id, depends_on: string[]}[] }}
 */
export function mergeDrafts(existing, drafts) {
  const invalid = drafts.filter((d) => d.errors.length).map((d) => ({ draft: d.id, errors: d.errors }));
  const sources = new Map(); // task_id -> [{ source, task }]
  for (const t of existing) {
    if (!sources.has(t.task_id)) sources.set(t.task_id, []);
    sources.get(t.task_id).push({ source: 'tasks.json', task: t });
  }
  const added = [];
  const unchanged = [];
  const newTasks = [];
  for (const d of drafts) {
    for (const t of d.tasks) {
      const seen = sources.get(t.task_id) || [];
      const fromTasks = seen.find((s) => s.source === 'tasks.json');
      seen.push({ source: d.id, task: t });
      sources.set(t.task_id, seen);
      if (fromTasks && seen.length === 2 && same(fromTasks.task, t)) {
        unchanged.push(t.task_id);
        continue;
      }
      newTasks.push(t);
    }
  }
  const duplicates = [];
  for (const [taskId, list] of sources) {
    if (list.length < 2) continue;
    // One copy in tasks.json plus one identical copy in a single draft is an earlier merge, not a clash.
    if (list.length === 2 && list[0].source === 'tasks.json' && same(list[0].task, list[1].task)) continue;
    duplicates.push({ task_id: taskId, sources: list.map((s) => s.source) });
  }
  const tasks = [...existing, ...newTasks.filter((t) => !duplicates.some((d) => d.task_id === t.task_id))];
  for (const t of newTasks) if (!duplicates.some((d) => d.task_id === t.task_id)) added.push(t.task_id);
  const ids = new Set([...existing, ...newTasks].map((t) => t.task_id));
  const unresolved = [];
  for (const t of tasks) {
    const missing = (t.depends_on || []).filter((dep) => !ids.has(dep));
    if (missing.length) unresolved.push({ task_id: t.task_id, depends_on: missing });
  }
  return { tasks, added, unchanged, invalid, duplicates, unresolved };
}
