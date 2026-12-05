// Persistence (docs/invariants.md, INV-70 .. INV-75): what the engine writes validates against its schema, and what a
// crash between the two steps of a two-file update leaves behind.
//
// Schemas: checked on the records of two real fixtures (a workspace taken to a passing gate; a workspace with an
// approved autopilot envelope) and, for state.json, in every state of the explorations of invariant-task-locks and
// invariant-inbox-tasks (bounded by those models).
// Crashes: the engine has no transaction across files; each update is "write A, then write B" in one process. The
// windows enumerated here are the ones the code allows for the lock / task-state / workflow / inbox files: the crash is
// reproduced by running the first step with the same library function the command uses and stopping. Bounded: one
// crash per command, one task. `aieos doctor` and the documented repair command are then run for real.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { runDoctor } from '../../plugins/ai-eos/scripts/cmd/doctor.mjs';
import { run as lockCmd, acquireLock, sweepZombieLocks } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { approveAutopilot, proposeAutopilot } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { loadConfig, reviewRequired } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { answerItem, openItem } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { addLock, loadLocks, removeLock } from '../../plugins/ai-eos/scripts/lib/locks.mjs';
import { loadPlan, taskById } from '../../plugins/ai-eos/scripts/lib/plan.mjs';
import { applyResume, resumeReport } from '../../plugins/ai-eos/scripts/lib/resume.mjs';
import { validateWith } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { loadState, setTaskState, setWorkflowState } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { cleanup } from '../helpers/env.mjs';
import { T1, gateProject, modelProject, planTask } from '../helpers/engine-model.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const project = () => { const d = modelProject(); dirs.push(d); return d; };
const OUT = { print() {} };
const dot = (dir, rel) => path.join(dir, 'engineering', '.ai-eos', rel);
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const task = (dir) => taskById(loadPlan(dir).plan, T1);
/** The codes of doctor findings that are not "ok". */
const doctor = (dir) => runDoctor(dir).findings.filter((f) => f.level !== 'ok').map((f) => `${f.level}:${f.code}`);
const shape = (dir) => ({ workflow: loadState(dir).state, task: loadState(dir).tasks[T1]?.state ?? 'PENDING', locked: loadLocks(dir).locks.some((l) => l.task_id === T1) });

describe('INV-70 every JSON record the engine wrote validates against its schema', () => {
  let dir;
  before(async () => { dir = await gateProject(); dirs.push(dir); });
  test('a workspace taken to a passing gate: state, tasks, config, evidence, approvals, agent report', () => {
    assert.deepEqual(validateWith('workflow-state', json(dot(dir, 'state.json'))), []);
    assert.deepEqual(validateWith('workflow-state', json(dot(dir, 'state.json.bak'))), [], 'the backup copy too');
    assert.deepEqual(validateWith('task', json(dot(dir, 'tasks.json'))), []);
    assert.deepEqual(validateWith('config', json(path.join(dir, 'engineering/ai-eos.config.json'))), []);
    const evidence = fs.readdirSync(dot(dir, 'evidence')).filter((f) => /^EV-\d+\.json$/.test(f));
    assert.equal(evidence.length, 1);
    for (const f of evidence) assert.deepEqual(validateWith('evidence', json(dot(dir, `evidence/${f}`))), []);
    assert.deepEqual(validateWith('approval', json(dot(dir, 'approvals.json'))), []);
    const { _captured: captured, ...report } = json(dot(dir, `reports/${T1}.json`));
    assert.ok(captured?.at);
    assert.deepEqual(validateWith('agent-report', report), []);
    assert.deepEqual(doctor(dir), []);
  });
  test('a workspace with a recorded approval (autopilot envelope): config and approvals', () => {
    const d = project();
    proposeAutopilot(d, { config: loadConfig(d).config });
    assert.equal(approveAutopilot(d, { source: 'UserPromptExpansion', sessionId: 's1' }).ok, true);
    const approvals = json(dot(d, 'approvals.json'));
    assert.ok(JSON.stringify(approvals).includes('autopilot'));
    assert.deepEqual(validateWith('approval', approvals), []);
    assert.deepEqual(validateWith('config', json(path.join(d, 'engineering/ai-eos.config.json'))), []);
  });
  // state.json / tasks.json in every state of a model exploration: invariant-inbox-tasks.test.mjs (INV-70).
});

describe('INV-71 the schemas admit every field the code reads', () => {
  const entry = () => ({ ...planTask(T1, ['src/**']), review_required: true });
  test('COUNTEREXAMPLE: lib/config.mjs reviewRequired() honours task.review_required, but neither schema lets it be stored', () => {
    assert.equal(reviewRequired(entry(), undefined, null), true, 'the code reads the flag from the plan task');
    assert.equal(reviewRequired(planTask(T1, ['src/**']), undefined, { review_required: true }), true, '... and from the state entry');
    assert.deepEqual(validateWith('task', { schema_version: 1, plan_id: 'PLAN-001', tasks: [entry()] }), ['/tasks/0: unexpected property "review_required"']);
    const state = json(dot(project(), 'state.json'));
    state.tasks[T1] = { state: 'PENDING', updated_at: state.updated_at, history: [], review_required: true };
    assert.deepEqual(validateWith('workflow-state', state), [`/tasks/${T1}: unexpected property "review_required"`]);
  });
  test('a plan task may carry review_required: true', { todo: 'INV-71: schemas/task.schema.json (and workflow-state.schema.json) reject review_required, so the flag described in lib/config.mjs and config.schema.json (review.required_for) can never reach reviewRequired(); only priority/permission level/complexity trigger a required review' }, () => {
    assert.deepEqual(validateWith('task', { schema_version: 1, plan_id: 'PLAN-001', tasks: [entry()] }), []);
  });
});

describe('INV-72 a crash between the two steps of a two-file update: what doctor says, and what repairs it', () => {
  test('acquire, crash after the lock was written (task still PENDING): `lock acquire` again completes it', () => {
    const dir = project();
    addLock(dir, task(dir));
    assert.deepEqual(shape(dir), { workflow: 'READY', task: 'PENDING', locked: true });
    assert.deepEqual(doctor(dir), []);
    const lock = acquireLock(dir, task(dir), { config: loadConfig(dir).config });
    assert.equal(lock.resumed, true);
    assert.deepEqual(shape(dir), { workflow: 'IN_PROGRESS', task: 'IN_PROGRESS', locked: true });
  });
  test('acquire, crash after the task state was written (workflow still READY): nothing moves the workflow until another dispatch', () => {
    const dir = project();
    addLock(dir, task(dir));
    setTaskState(dir, T1, 'IN_PROGRESS', { actor: 'orchestrator', reason: 'lock acquired' });
    assert.deepEqual(shape(dir), { workflow: 'READY', task: 'IN_PROGRESS', locked: true });
    assert.deepEqual(doctor(dir), []);
    assert.throws(() => acquireLock(dir, task(dir), { config: loadConfig(dir).config }), /Cannot start|already locked/);
    applyResume(dir);
    sweepZombieLocks(dir);
    assert.deepEqual(shape(dir), { workflow: 'READY', task: 'IN_PROGRESS', locked: true }, 'left as it is: harmless (READY is a runnable state), and the next `state set` / dispatch fixes it');
    setWorkflowState(dir, 'IN_PROGRESS', { actor: 'orchestrator', reason: 'manual' });
  });
  test('report, crash after the task state was written (lock still held): `lock sweep` drops the zombie lock', () => {
    const dir = project();
    acquireLock(dir, task(dir), { config: loadConfig(dir).config });
    setTaskState(dir, T1, 'REPORTED', { actor: 'hook:subagent-stop', reason: 'report status completed' });
    assert.deepEqual(shape(dir), { workflow: 'IN_PROGRESS', task: 'REPORTED', locked: true });
    assert.deepEqual(doctor(dir), []);
    assert.deepEqual(sweepZombieLocks(dir).map((z) => z.task_id), [T1]);
    assert.deepEqual(shape(dir), { workflow: 'IN_PROGRESS', task: 'REPORTED', locked: false });
  });
  test('release, crash after the lock was removed (task still IN_PROGRESS): only `resume` sees it; `resume --apply` repairs it', async () => {
    const dir = project();
    acquireLock(dir, task(dir), { config: loadConfig(dir).config });
    removeLock(dir, T1);
    assert.deepEqual(shape(dir), { workflow: 'IN_PROGRESS', task: 'IN_PROGRESS', locked: false });
    assert.deepEqual(doctor(dir), []);
    // The commands one would try first do not repair it.
    await lockCmd({ root: dir, args: ['release', T1], flags: {}, out: OUT });
    assert.throws(() => acquireLock(dir, task(dir), { config: loadConfig(dir).config }), /Cannot start/);
    assert.deepEqual(sweepZombieLocks(dir), []);
    assert.equal(shape(dir).task, 'IN_PROGRESS');
    assert.deepEqual(resumeReport(dir).tasks_in_progress_unlocked, [T1]);
    applyResume(dir);
    assert.deepEqual(shape(dir), { workflow: 'IN_PROGRESS', task: 'READY', locked: false });
  });
  test('decide, crash after the answer was written (task still BLOCKED): `lock release <T>` re-applies the answer', async () => {
    const dir = project();
    const item = openItem(dir, { kind: 'other', summary: 'Decide about the server', blocks: [T1], options: ['ok', 'deny'] });
    setTaskState(dir, T1, 'BLOCKED', { actor: 'orchestrator', reason: `held by ${item.id}` });
    // The first step of answerItem alone: the item is answered in inbox.json, freeBlockedTasks never ran.
    const file = dot(dir, 'inbox.json');
    const inbox = json(file);
    Object.assign(inbox.items[0], { status: 'answered', answer: { option: 'ok', text: null, by: 'dev', at: new Date().toISOString() } });
    fs.writeFileSync(file, JSON.stringify(inbox, null, 2));
    assert.equal(shape(dir).task, 'BLOCKED');
    assert.deepEqual(doctor(dir), []);
    assert.throws(() => answerItem(dir, item.id, 'ok', { by: 'dev' }), /already answered/, 'the answer cannot simply be given again');
    await lockCmd({ root: dir, args: ['release', T1], flags: {}, out: OUT });
    assert.equal(shape(dir).task, 'READY');
  });
  test('a crash inside one file write: a corrupt state.json IS detected by doctor and restored from state.json.bak', () => {
    const dir = project();
    setWorkflowState(dir, 'IN_PROGRESS', { actor: 'orchestrator', reason: 'so a backup exists' });
    fs.writeFileSync(dot(dir, 'state.json'), '{"schema_version": 1, "state": "IN_PRO');
    fs.writeFileSync(dot(dir, 'locks.json.lock'), JSON.stringify({ pid: 2 ** 22 + 4321, at: '2020-01-01T00:00:00.000Z' }));
    fs.utimesSync(dot(dir, 'locks.json.lock'), new Date('2020-01-01'), new Date('2020-01-01'));
    const found = doctor(dir);
    assert.ok(found.includes('error:json-parse'), found.join(','));
    assert.ok(found.includes('warn:stale-lock'), found.join(','));
    const repaired = runDoctor(dir, { repair: true });
    assert.equal(repaired.repaired, true);
    assert.ok(['READY', 'IN_PROGRESS'].includes(loadState(dir).state), 'state.json loads again (the backup is the content before the last write)');
    assert.equal(fs.existsSync(dot(dir, 'locks.json.lock')), false);
  });
  test('`aieos doctor` reports a lock / task-state mismatch left by a crash', { todo: 'INV-72: doctor checks each file on its own (JSON, schema, stale .lock/.tmp, dead settle workers); none of the four cross-file crash states above produces a finding. They are repaired by re-running the command, `lock sweep`, `resume --apply` or `lock release <T>`' }, () => {
    const dir = project();
    acquireLock(dir, task(dir), { config: loadConfig(dir).config });
    removeLock(dir, T1);
    assert.notDeepEqual(doctor(dir), []);
  });
});
