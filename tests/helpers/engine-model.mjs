// A bounded model of the AI-EOS engine for tests/unit/invariant-*.test.mjs, driven by the SHIPPED code: every action
// calls the real library / command function against a temp workspace. tests/helpers/explore.mjs does the search.
//
// A model state is the content of the engine's record files (engineering/.ai-eos/**, minus logs); before an action
// runs, the files of its source state are written back, so the BFS can branch. The state KEY is an abstraction:
//   workflow state · each task's state (+ whether recovery blocked it) · locks (task, bound agent) · inbox items
//   (status, blocks, refusal)
// Two disk states with the same key are merged (the first one found represents both). What the key leaves out
// (timestamps, histories, reports, snapshots, events) is therefore NOT explored exhaustively.
//
// Bounds: 2 tasks (BE-001; FE-001 depends on BE-001 unless `independent`), 2 agent instances, at most `items` inbox
// items. Verification is abstracted: `verify:<T>` sets REPORTED -> VERIFIED directly, without the check evidence
// `aieos task done` demands (invariant-workflow-gate.test.mjs covers the evidence side).
import fs from 'node:fs';
import path from 'node:path';
import { run as lockCmd, acquireLock, sweepZombieLocks } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { run as taskCmd } from '../../plugins/ai-eos/scripts/cmd/task.mjs';
import { loadConfig } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { answerItem, openItem, REFUSALS } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { bindAgent } from '../../plugins/ai-eos/scripts/lib/locks.mjs';
import { loadPlan, taskById } from '../../plugins/ai-eos/scripts/lib/plan.mjs';
import { rejectReport, storeReport } from '../../plugins/ai-eos/scripts/lib/reports.mjs';
import { setTaskState, setWorkflowState, transitionError } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { aieos, cleanup, readJson, tempProject, write } from './env.mjs';

export const DEEP = process.env.AIEOS_DEEP === '1';
// A memory-backed temp dir when the platform has one: the model does thousands of small file writes.
const FAST_TMP = (() => { try { fs.accessSync('/dev/shm', fs.constants.W_OK); return '/dev/shm'; } catch { return null; } })();
/** True when the model runs on a memory-backed directory (faster); the default explorations complete either way. */
export const FAST = Boolean(FAST_TMP);
function fastTempProject(fixture, opts) {
  const before = process.env.TMPDIR;
  if (FAST_TMP) process.env.TMPDIR = FAST_TMP;
  try { return tempProject(fixture, opts); } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
  }
}

export const T1 = 'BE-001';
export const T2 = 'FE-001';
export const AGENTS = ['agent-A', 'agent-B'];
export const AGENT_TYPE = 'ai-eos:backend-engineer';
const REQS = '# Requirements\n\n## REQ-001 — Health endpoint\n\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const CHECK = { check_id: 'CHK-UNIT', name: 'unit tests', command: 'node -e ""', category: 'unit' };

export const planTask = (id, owned, deps = []) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
  agent: 'backend-engineer', priority: 'high', depends_on: deps, files_owned: owned, acceptance_criteria: ['It works'],
  validation: [CHECK], expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING',
});

export const reportOf = (taskId, status) => ({
  task_id: taskId, agent: 'backend-engineer', status, requirements_addressed: ['REQ-001'], files_inspected: [],
  files_created: [], files_modified: [], implementation_summary: 'Implemented the task as specified.', tests_executed: [],
  evidence: [], blockers: status === 'blocked' ? ['waiting for a decision'] : [], risks: [], handoff: 'none',
});

/** A project whose plan is submitted (no approval required): workflow READY. `git: false` keeps the model fast. */
export function modelProject({ tasks = null, git = false, independent = false } = {}) {
  const dir = fastTempProject('node-web', { git });
  write(dir, 'engineering/requirements.md', REQS);
  const config = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...config, require_plan_approval: false });
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1, plan_id: 'PLAN-001',
    tasks: tasks || [planTask(T1, ['src/server/**']), planTask(T2, ['src/frontend/**'], independent ? [] : [T1])],
  });
  setWorkflowState(dir, 'ANALYZING', { actor: 'orchestrator', reason: 'model' });
  setWorkflowState(dir, 'PLANNING', { actor: 'orchestrator', reason: 'model' });
  const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
  if (r.code !== 0) throw new Error(`model setup: plan submit failed: ${r.stdout}${r.stderr}`);
  return dir;
}

const SKIP = /(^|\/)(events[^/]*\.jsonl|prompts\.jsonl|progress\.json|[^/]*\.lock|[^/]*\.tmp|[^/]*\.bak)$|(^|\/)(snapshots|speculative|checkpoints|reports\/history|reports\/rejected)(\/|$)/;

function capture(dot) {
  const files = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(dot, full).split(path.sep).join('/');
      if (SKIP.test(rel)) continue;
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) files[rel] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dot);
  return files;
}

function restore(dot, files, last) {
  for (const rel of Object.keys(last)) if (!(rel in files)) fs.rmSync(path.join(dot, rel), { force: true });
  for (const [rel, text] of Object.entries(files)) {
    if (last[rel] === text) continue;
    fs.mkdirSync(path.dirname(path.join(dot, rel)), { recursive: true });
    fs.writeFileSync(path.join(dot, rel), text);
  }
}

const parse = (files, rel, fallback) => {
  try { return rel in files ? JSON.parse(files[rel]) : fallback; } catch { return fallback; }
};

/** The abstract view of a disk state: what the invariants read. */
export function view(files) {
  const state = parse(files, 'state.json', {});
  const locks = parse(files, 'locks.json', { locks: [] }).locks || [];
  const inbox = parse(files, 'inbox.json', { items: [] }).items || [];
  const plan = parse(files, 'tasks.json', { tasks: [] }).tasks || [];
  const tasks = {};
  for (const t of plan) {
    const e = state.tasks?.[t.task_id];
    tasks[t.task_id] = { state: e?.state || 'PENDING', by_recovery: e?.history?.at(-1)?.actor === 'engine:recovery' };
  }
  return {
    workflow: state.state,
    tasks,
    locks: locks.map((l) => ({ task: l.task_id, agent: l.agent_id || null, files: l.files_owned })).sort((a, b) => a.task.localeCompare(b.task)),
    items: inbox.map((i) => ({ id: i.id, status: i.status, blocks: [...(i.blocks || [])].sort(), refused: i.status === 'answered' && REFUSALS.has(String(i.answer?.option || '').toLowerCase()), deferred: (i.deferred || []).map((d) => d.task_id).sort() })),
  };
}

const OUT = { print() {} };

// Durability is not part of the model: fsync is the bulk of an action's cost, so the model process skips it. (This
// patches node:fs in the TEST process only; the engine's code is untouched and still calls fs.fsyncSync.)
let fsyncOff = false;
function skipFsync() {
  if (fsyncOff) return;
  fsyncOff = true;
  fs.fsyncSync = () => {};
}

/**
 * Build the model. Options: `items` (max inbox items, default 1), `agents` (agent instance ids, default two), `workflowMoves` (true, or the list of target states: the orchestrator also moves the
 * workflow between its running states and to AWAITING_APPROVAL, and a human approves / blocks it), `independent`
 * (FE-001 has no dependency), `tasks` (replace the plan). Returns { dir, initial, actions, key, view, taskIds, close }.
 */
export function engineModel({ items = 1, workflowMoves = false, independent = false, tasks = null, git = false, agents = AGENTS } = {}) {
  const dir = modelProject({ tasks, git, independent });
  skipFsync();
  const dot = path.join(dir, 'engineering', '.ai-eos');
  const { config } = loadConfig(dir);
  const plan = loadPlan(dir).plan;
  const taskIds = plan.tasks.map((t) => t.task_id);
  let onDisk = capture(dot);
  const initial = { files: onDisk };
  const key = (s) => JSON.stringify(view(s.files));

  const moves = (v) => {
    const list = [];
    for (const id of taskIds) {
      const task = taskById(plan, id);
      const lock = v.locks.find((l) => l.task === id);
      list.push([`lock acquire ${id}`, () => acquireLock(dir, task, { config })]);
      list.push([`lock release ${id}`, () => lockCmd({ root: dir, args: ['release', id], flags: {}, out: OUT })]);
      for (const s of ['READY', 'BLOCKED', 'PENDING']) list.push([`task set ${id} ${s}`, () => taskCmd({ root: dir, args: ['set', id, s], flags: { reason: 'model' }, out: OUT })]);
      list.push([`verify ${id}`, () => { if (v.tasks[id].state === 'REPORTED') setTaskState(dir, id, 'VERIFIED', { actor: 'orchestrator', reason: 'model: task done' }); }]);
      if (lock) {
        for (const a of agents) list.push([`claim ${id} by ${a}`, () => bindAgent(dir, id, a, AGENT_TYPE)]);
        for (const status of ['completed', 'partial', 'blocked', 'failed']) list.push([`report ${id} ${status}`, () => storeReport(dir, reportOf(id, status), { agentId: lock.agent, agentType: AGENT_TYPE })]);
        if (lock.agent) list.push([`invalid report by ${lock.agent}`, () => rejectReport(dir, { message: 'no json', errors: ['no report'], agentId: lock.agent, agentType: AGENT_TYPE })]);
      }
      if (v.items.length < items) list.push([`inbox park (blocks ${id})`, () => openItem(dir, { kind: 'other', summary: `Decide about ${id}`, blocks: [id], options: ['ok', 'deny'], key: `model:${id}` })]);
    }
    list.push(['lock sweep', () => sweepZombieLocks(dir)]);
    for (const it of v.items.filter((i) => i.status === 'open')) {
      for (const option of ['ok', 'deny']) list.push([`decide ${it.id} ${option}`, () => answerItem(dir, it.id, option, { by: 'dev' })]);
    }
    if (workflowMoves) {
      for (const to of Array.isArray(workflowMoves) ? workflowMoves : ['IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'AWAITING_APPROVAL']) {
        if (to !== v.workflow && !transitionError(v.workflow, to, 'orchestrator')) list.push([`state set ${to}`, () => setWorkflowState(dir, to, { actor: 'orchestrator', reason: 'model' })]);
      }
      if (v.workflow === 'AWAITING_APPROVAL') list.push(['approve plan', () => setWorkflowState(dir, 'READY', { actor: 'human', reason: 'model' })]);
    }
    return list;
  };

  const actions = (s) => {
    const v = view(s.files);
    const from = key(s);
    const out = [];
    for (const [label, fn] of moves(v)) {
      restore(dot, s.files, onDisk);
      let threw = false;
      try {
        // The command functions are async but do all their work before their first await: the effect is on disk when
        // the call returns; a rejection (a refused command) is swallowed.
        const r = fn();
        if (r && typeof r.then === 'function') r.then(() => {}, () => {});
      } catch { threw = true; }
      onDisk = capture(dot);
      const next = { files: onDisk };
      // A refused or no-op command leaves the abstract state as it was: no edge. A command that throws AFTER it
      // changed something is kept, marked, so a partial effect shows up in traces.
      if (key(next) !== from) out.push({ label: threw ? `${label} (throws after a partial effect)` : label, next });
    }
    return out;
  };
  /** Put a state's files on disk (to run real commands against the state a trace ended in). */
  const load = (s) => { restore(dot, s.files, onDisk); onDisk = capture(dot); };
  return { dir, initial, actions, key, view: (s) => view(s.files), taskIds, load, close: () => cleanup(dir) };
}

// ---------------------------------------------------------------- a workspace whose completion gate passes

const GATE_CHECK = { check_id: 'CHK-AA', name: 'unit aa', command: 'node chk.cjs', category: 'unit', paths: ['src/**'] };

/**
 * A git project with one task (BE-001 owns src/**, priority critical: a code review is required) taken through the real commands up to a passing
 * completion gate: locked, reported `completed`, its check run (PASS evidence), `task done`, code review recorded,
 * workflow VERIFYING. Returns the directory; `evaluateGate(dir).ok` is true. The caller cleans it up.
 */
export async function gateProject() {
  const { spawnSync } = await import('node:child_process');
  const { runCheck } = await import('../../plugins/ai-eos/scripts/lib/checks.mjs');
  const { markReviewed } = await import('../../plugins/ai-eos/scripts/lib/review.mjs');
  const { markTaskDone } = await import('../../plugins/ai-eos/scripts/cmd/task.mjs');
  const dir = fastTempProject(null);
  write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'] });
  write(dir, 'engineering/requirements.md', REQS);
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1, plan_id: 'PLAN-001',
    tasks: [{ ...planTask(T1, ['src/**']), validation: [GATE_CHECK], priority: 'critical' }],
  });
  write(dir, 'chk.cjs', 'process.exit(0);\n');
  write(dir, 'src/x.js', 'export const a = 1;\n');
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  setWorkflowState(dir, 'ANALYZING', { actor: 'orchestrator', reason: 'model' });
  setWorkflowState(dir, 'PLANNING', { actor: 'orchestrator', reason: 'model' });
  const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
  if (r.code !== 0) throw new Error(`gateProject: plan submit failed: ${r.stdout}${r.stderr}`);
  acquireLock(dir, taskById(loadPlan(dir).plan, T1), { config: loadConfig(dir).config });
  storeReport(dir, reportOf(T1, 'completed'), { agentType: AGENT_TYPE });
  await new Promise((resolve) => setTimeout(resolve, 20)); // the evidence must start after the report
  runCheck(dir, 'CHK-AA');
  markTaskDone(dir, T1);
  const reviewed = markReviewed(dir, [T1], { reviewer: 'code-reviewer' });
  if (reviewed.errors.length) throw new Error(`gateProject: ${reviewed.errors.join('; ')}`);
  setWorkflowState(dir, 'INTEGRATING', { actor: 'orchestrator', reason: 'model' });
  setWorkflowState(dir, 'VERIFYING', { actor: 'orchestrator', reason: 'model' });
  return dir;
}

/** Save / put back every file of a project (outside .git): lets one fixture serve many single-fault cases. */
export function snapshotTree(dir) {
  const files = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) files[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full); // '/' on every platform
    }
  };
  walk(dir);
  return files;
}

export function restoreTree(dir, files) {
  const now = snapshotTree(dir);
  for (const rel of Object.keys(now)) if (!(rel in files)) fs.rmSync(path.join(dir, rel), { force: true });
  for (const [rel, buf] of Object.entries(files)) {
    if (now[rel] && Buffer.compare(now[rel], buf) === 0) continue;
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), buf);
  }
}
