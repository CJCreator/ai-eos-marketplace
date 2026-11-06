// Stop hook with teeth (1.11.0): in an active workflow state the hook blocks once when actionable work is left
// (ready tasks, reported tasks, failing mandatory checks); it does not block in AWAITING_APPROVAL; when it does not
// block and agents are running it appends a `stall` event with the lock ids and the state.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { actionableWork } from '../../plugins/ai-eos/scripts/lib/actionable.mjs';
import { readEvents } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { cleanup, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const STATE = 'engineering/.ai-eos/state.json';
const LOCKS = 'engineering/.ai-eos/locks.json';
const TASKS = 'engineering/.ai-eos/tasks.json';
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();

/**
 * A project whose plan has the given task ids (no dependencies), with the workflow in `state` and the
 * tasks in `states` ({ id: TASK_STATE }).
 */
function project({ state = 'IN_PROGRESS', ids = ['BE-001'], states = {}, locks = [] } = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const plan = ids.map((id) => ({
    task_id: id, requirement_ids: ['REQ-001'], title: `${id} work`, description: `Implement ${id}.`, agent: 'backend-engineer',
    priority: 'high', depends_on: [], files_owned: [`src/${id}/**`], acceptance_criteria: ['It works'], expected_outputs: ['code'],
    complexity: 'S', status: 'PENDING', validation: [],
  }));
  write(dir, TASKS, { schema_version: 1, plan_id: 'PLAN-001', tasks: plan });
  const st = readJson(dir, STATE);
  st.state = state;
  for (const [id, s] of Object.entries(states)) st.tasks[id] = { state: s, updated_at: ago(1), history: [] };
  write(dir, STATE, st);
  if (locks.length) {
    write(dir, LOCKS, { locks: locks.map((id) => ({
      task_id: id, agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: [`src/${id}/**`],
      acquired_at: ago(1), agent_id: null, bound_at: null,
    })) });
  }
  return dir;
}

const stop = (dir, extra = {}) => hook('stop', { cwd: dir, hook_event_name: 'Stop', stop_hook_active: false, ...extra });

test('ST-1: IN_PROGRESS with a reported task blocks once and names the task', () => {
  const dir = project({ states: { 'BE-001': 'REPORTED' } });
  assert.deepEqual(actionableWork(dir).settle, ['BE-001']);
  const r = stop(dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json?.decision, 'block', r.stdout);
  assert.match(r.json.reason, /BE-001/);
  const again = stop(dir, { stop_hook_active: true });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.json, null, 'a second stop attempt is not blocked again');
});

test('ST-2: READY with a task ready to dispatch blocks; the same task held by a running agent does not', () => {
  const ready = project({ state: 'READY', states: { 'BE-001': 'READY' } });
  assert.deepEqual(actionableWork(ready).dispatchable, ['BE-001']);
  assert.equal(stop(ready).json?.decision, 'block');

  const held = project({ state: 'IN_PROGRESS', states: { 'BE-001': 'IN_PROGRESS' }, locks: ['BE-001'] });
  assert.deepEqual(actionableWork(held).dispatchable, [], 'a locked task is not dispatchable');
  assert.equal(stop(held).json, null);
});

test('ST-3: AWAITING_APPROVAL and BLOCKED never block, even with reported tasks', () => {
  for (const state of ['AWAITING_APPROVAL', 'BLOCKED']) {
    const dir = project({ state, states: { 'BE-001': 'REPORTED' } });
    const r = stop(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json, null, `${state} must not block`);
  }
});

test('ST-4: nothing actionable but agents running: no block, a stall event with the lock ids and the state', () => {
  const dir = project({ state: 'IN_PROGRESS', states: { 'BE-001': 'IN_PROGRESS' }, locks: ['BE-001'] });
  const r = stop(dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json, null, 'nothing to block on');
  const [stall] = readEvents(dir, { types: ['stall'] });
  assert.ok(stall, 'a stall event is recorded');
  assert.equal(stall.state, 'IN_PROGRESS');
  assert.deepEqual(stall.locks, ['BE-001']);
});

test('ST-5: nothing actionable and no agents running: no block and no stall event', () => {
  const dir = project({ state: 'IN_PROGRESS', states: { 'BE-001': 'VERIFIED' } });
  const r = stop(dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json, null);
  assert.deepEqual(readEvents(dir, { types: ['stall'] }), []);
});
