// `tasks settle` in async mode: a detached worker runs the settle of a batch while the command returns at once.
// Covers the early return, the worker's VERIFIED and event, single-flight joins, `--sync`, dead workers and activeBatch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { evaluateGate } from '../../plugins/ai-eos/scripts/lib/gate.mjs';
import { runWorker } from '../../plugins/ai-eos/scripts/cmd/settle-worker.mjs';
import { activeBatch, deadBatches, TOKEN_ENV } from '../../plugins/ai-eos/scripts/lib/settle-batch.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const SLEEP_3S = 'node -e "setTimeout(()=>{},3000)"';
const SLEEP_1S = 'node -e "setTimeout(()=>{},1000)"';
const check = (id, command) => ({ check_id: id, name: id, command, category: 'unit' });
const task = (id, dirName, validation) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `${id} work`, description: `Implement ${id}.`, agent: 'backend-engineer',
  priority: 'high', depends_on: [], files_owned: [`src/${dirName}/**`], acceptance_criteria: ['It works'],
  expected_outputs: ['code'], complexity: 'S', status: 'PENDING', validation,
});

/** A project whose tasks each have one check with the given command. */
function project(defs) {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'], settle: { debounce_s: 1 } });
  write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
  const tasks = defs.map(([id, dirName, command]) => task(id, dirName, [check(`CHK-${id.replace(/\W/g, '')}`, command)]));
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  for (const [, dirName] of defs) write(dir, `src/${dirName}/f.js`, `export const ${dirName} = 1;\n`);
  write(dir, 'README.md', '# demo\n');
  return dir;
}

const stateFile = (dir) => path.join(dir, 'engineering/.ai-eos/state.json');
const taskStateOf = (dir, id) => readJson(dir, 'engineering/.ai-eos/state.json').tasks[id]?.state;

/** Mark a task REPORTED with a valid captured report (the same shape settle.test.mjs uses). */
function reported(dir, taskId, files) {
  const at = new Date(Date.now() - 1000).toISOString();
  write(dir, `engineering/.ai-eos/reports/${taskId}.json`, {
    task_id: taskId, agent: 'backend-engineer', status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: files,
    files_created: [], files_modified: files, implementation_summary: 'Implemented the change.',
    tests_executed: [{ name: 'chk', command: 'node -e', result: 'passed' }], evidence: [], blockers: [], risks: [], handoff: '',
    _captured: { at, agent_id: null, agent_type: 'ai-eos:backend-engineer' },
  });
  const state = JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
  state.tasks[taskId] = { state: 'REPORTED', updated_at: new Date().toISOString(), history: [], report_captured_at: at };
  state.state = 'IN_PROGRESS';
  fs.writeFileSync(stateFile(dir), JSON.stringify(state, null, 2));
}

const settle = (dir, ...extra) => aieos(dir, ['tasks', 'settle', '--json', ...extra]);
const batchFile = (dir, id) => path.join(dir, 'engineering/.ai-eos/settle', `${id}.json`);
const batchOf = (dir, id) => readJson(dir, `engineering/.ai-eos/settle/${id}.json`);
const settleEvents = (dir) => fs.readFileSync(path.join(dir, 'engineering/.ai-eos/events.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'settle');
/** Start a task-less `tasks settle --wait`: waits for the running batch and prints its result. */
const waitForBatch = (dir) => settle(dir, '--wait');

describe('settle async: the command returns at once and the worker verifies', () => {
  test('tasks settle returns in under 2 s while the check sleeps, and the batch then verifies the task', () => {
    const dir = project([['FE-001', 'a', SLEEP_3S]]);
    reported(dir, 'FE-001', ['src/a/f.js']);
    const t0 = Date.now();
    const r = settle(dir);
    const elapsed = Date.now() - t0;
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(elapsed < 2000, `tasks settle took ${elapsed} ms`);
    assert.equal(r.json.batch, 'SB-0001');
    assert.equal(r.json.status, 'running');
    assert.deepEqual(r.json.tasks, ['FE-001']);
    assert.equal(taskStateOf(dir, 'FE-001'), 'REPORTED', 'nothing is settled inline');

    const w = waitForBatch(dir);
    assert.equal(w.code, 0, w.stdout + w.stderr);
    assert.equal(w.json.status, 'done');
    assert.deepEqual(w.json.settled, ['FE-001']);
    assert.equal(taskStateOf(dir, 'FE-001'), 'VERIFIED');
    assert.equal(batchOf(dir, 'SB-0001').status, 'done');
    assert.equal(batchOf(dir, 'SB-0001').pid !== null, true);
  });

  test('the worker appends a settle event with the batch id and mode async', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    reported(dir, 'FE-001', ['src/a/f.js']);
    assert.equal(settle(dir).json.batch, 'SB-0001');
    const w = waitForBatch(dir);
    assert.equal(w.json.status, 'done');
    const events = settleEvents(dir);
    assert.equal(events.length, 1, JSON.stringify(events));
    assert.equal(events[0].batch, 'SB-0001');
    assert.equal(events[0].mode, 'async');
    assert.deepEqual(events[0].settled, ['FE-001']);
  });

  test('a second settle while a batch waits joins it, and the same worker settles the joined task', () => {
    const dir = project([['FE-001', 'a', SLEEP_1S], ['BE-002', 'b', SLEEP_1S]]);
    // A held task lock makes the worker wait out its debounce (settle.debounce_s, 1 s here) before it starts checks.
    write(dir, 'engineering/.ai-eos/locks.json', { locks: [{ task_id: 'OTHER-000', acquired_at: new Date().toISOString() }] });
    reported(dir, 'FE-001', ['src/a/f.js']);
    const first = settle(dir);
    assert.equal(first.json.batch, 'SB-0001');
    assert.equal(first.json.joined_existing, false);

    reported(dir, 'BE-002', ['src/b/f.js']);
    const second = settle(dir);
    assert.equal(second.code, 0, second.stdout + second.stderr);
    assert.equal(second.json.batch, 'SB-0001', 'the second settle joins the running batch');
    assert.equal(second.json.joined_existing, true);
    assert.deepEqual(second.json.tasks, ['FE-001', 'BE-002']);
    assert.deepEqual(second.json.late_tasks, []);
    assert.equal(fs.readdirSync(path.join(dir, 'engineering/.ai-eos/settle')).filter((f) => f.endsWith('.json')).length, 1, 'no second batch');

    const w = waitForBatch(dir);
    assert.equal(w.json.status, 'done');
    assert.deepEqual(w.json.settled.sort(), ['BE-002', 'FE-001']);
    assert.equal(taskStateOf(dir, 'BE-002'), 'VERIFIED');
  });

  test('--sync settles inline, writes no batch and records a sync settle event', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    reported(dir, 'FE-001', ['src/a/f.js']);
    const r = settle(dir, '--sync');
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.settled, ['FE-001']);
    assert.equal(r.json.batch, undefined);
    assert.equal(taskStateOf(dir, 'FE-001'), 'VERIFIED');
    assert.equal(fs.existsSync(path.join(dir, 'engineering/.ai-eos/settle')), false);
    const events = settleEvents(dir);
    assert.equal(events.length, 1);
    assert.equal(events[0].mode, undefined, 'sync events keep their 1.10 shape');
  });

  test('--dry-run stays synchronous and runs nothing', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    reported(dir, 'FE-001', ['src/a/f.js']);
    const r = settle(dir, '--dry-run');
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.would_settle, ['FE-001']);
    assert.equal(taskStateOf(dir, 'FE-001'), 'REPORTED');
  });
});

describe('settle async: batch files, liveness and activeBatch', () => {
  test('a batch whose worker pid is dead is marked failed with "worker died"', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    const gone = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
    write(dir, 'engineering/.ai-eos/settle/SB-0001.json', {
      id: 'SB-0001', status: 'running', created_at: new Date().toISOString(), tasks: ['FE-001'], pid: gone,
    });
    assert.equal(activeBatch(dir), null);
    const batch = batchOf(dir, 'SB-0001');
    assert.equal(batch.status, 'failed');
    assert.equal(batch.error, 'worker died');
    assert.ok(batch.finished_at);
  });

  test('activeBatch returns the running batch while its worker is alive, and null once it is done', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    write(dir, 'engineering/.ai-eos/settle/SB-0001.json', {
      id: 'SB-0001', status: 'running', created_at: new Date().toISOString(), tasks: ['FE-001'], pid: process.pid,
    });
    const active = activeBatch(dir);
    assert.equal(active?.id, 'SB-0001');
    assert.equal(active?.status, 'running');
    assert.deepEqual(active?.tasks, ['FE-001']);
    write(dir, 'engineering/.ai-eos/settle/SB-0001.json', {
      id: 'SB-0001', status: 'done', created_at: new Date().toISOString(), tasks: ['FE-001'], pid: process.pid,
    });
    assert.equal(activeBatch(dir), null);
  });

  test('tasks settle with nothing REPORTED starts no batch and gives the empty result', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    const r = settle(dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json, { ok: true, settled: [], needs_attention: [], skipped: [], review_required: [], checks: { full: [], scoped: [], results: [] }, evidence: {} });
    assert.equal(fs.existsSync(batchFile(dir, 'SB-0001')), false);
  });
});

describe('settle async: gate, workflow change, token and doctor', () => {
  const liveBatch = (dir, extra = {}) => write(dir, 'engineering/.ai-eos/settle/SB-0001.json', {
    id: 'SB-0001', status: 'running', created_at: new Date().toISOString(), tasks: ['FE-001'], pid: process.pid, token: 'secret-token', ...extra,
  });

  test('the completion gate refuses while a batch is queued or running', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    liveBatch(dir);
    const unmet = evaluateGate(dir).unmet.filter((u) => /Settle batch/.test(u));
    assert.equal(unmet.length, 1);
    assert.match(unmet[0], /^Settle batch SB-0001 is running \(tasks FE-001\); wait for it/);
    liveBatch(dir, { status: 'done' });
    assert.equal(evaluateGate(dir).unmet.filter((u) => /Settle batch/.test(u)).length, 0);
  });

  test('a batch of another workflow is reaped as "workflow changed" and does not block', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    liveBatch(dir, { workflow_id: 'WF-other' });
    assert.equal(activeBatch(dir), null);
    assert.equal(batchOf(dir, 'SB-0001').error, 'workflow changed');
  });

  test('the worker does nothing without the batch token, and stops when the workflow changed', async () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    reported(dir, 'FE-001', ['src/a/f.js']);
    liveBatch(dir, { status: 'queued', pid: null });
    assert.equal(await runWorker(dir, 'SB-0001', undefined), null);
    assert.equal(await runWorker(dir, 'SB-0001', 'wrong'), null);
    assert.equal(batchOf(dir, 'SB-0001').status, 'queued');
    assert.equal(taskStateOf(dir, 'FE-001'), 'REPORTED');
    liveBatch(dir, { status: 'queued', pid: null, workflow_id: 'WF-other' });
    const done = await runWorker(dir, 'SB-0001', 'secret-token');
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'workflow changed');
    assert.equal(taskStateOf(dir, 'FE-001'), 'REPORTED', 'nothing was settled into the other workflow');
  });

  test('running the worker script by hand without the token exits 2 and changes nothing', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    reported(dir, 'FE-001', ['src/a/f.js']);
    liveBatch(dir, { status: 'queued', pid: null });
    const script = path.join(process.cwd(), 'plugins/ai-eos/scripts/cmd/settle-worker.mjs');
    const env = { ...process.env };
    delete env[TOKEN_ENV];
    const r = spawnSync(process.execPath, [script, 'SB-0001', '--root', dir], { encoding: 'utf8', env });
    assert.equal(r.status, 2, r.stderr);
    assert.equal(batchOf(dir, 'SB-0001').status, 'queued');
    assert.equal(taskStateOf(dir, 'FE-001'), 'REPORTED');
  });

  test('--wait output never carries the worker token', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    reported(dir, 'FE-001', ['src/a/f.js']);
    settle(dir);
    const w = waitForBatch(dir);
    assert.equal(w.json.status, 'done');
    assert.equal('token' in w.json, false);
    assert.ok(batchOf(dir, 'SB-0001').token);
  });

  test('doctor reports a dead worker and --repair marks the batch failed', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    const gone = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
    liveBatch(dir, { pid: gone });
    assert.deepEqual(deadBatches(dir).map((d) => d.id), ['SB-0001']);
    const r = aieos(dir, ['doctor', '--json']);
    assert.ok(r.json.findings.some((f) => f.code === 'dead-settle-worker'), r.stdout);
    assert.equal(batchOf(dir, 'SB-0001').status, 'running', 'doctor alone does not change it');
    aieos(dir, ['doctor', '--repair', '--json']);
    assert.equal(batchOf(dir, 'SB-0001').status, 'failed');
  });

  test('the runtime directory is git-ignored', () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    assert.match(fs.readFileSync(path.join(dir, 'engineering/.ai-eos/.gitignore'), 'utf8'), /^settle\/$/m);
  });

  test('archiving stops a running worker and removes the batch files', async () => {
    const dir = project([['FE-001', 'a', 'node -e "process.exit(0)"']]);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      liveBatch(dir, { pid: child.pid });
      const exited = new Promise((resolve) => child.once('exit', resolve));
      const r = aieos(dir, ['archive', '--force', '--reason', 'test', '--json']);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      let timer;
      await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 5000); })]);
      clearTimeout(timer); // a pending timer would keep this test file's process alive for the full 5 s
      assert.notEqual(child.exitCode === null && child.signalCode === null, true, 'the worker was stopped');
      assert.equal(fs.existsSync(path.join(dir, 'engineering/.ai-eos/settle')), false, 'the live runtime directory is gone');
      const archived = fs.readdirSync(path.join(dir, 'engineering/archive'));
      assert.equal(archived.length, 1);
      assert.equal(fs.existsSync(path.join(dir, 'engineering/archive', archived[0], '.ai-eos/settle')), false, 'batch files are never archived');
    } finally {
      child.kill();
    }
  });
});
