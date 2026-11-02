// Unit tests: the progress model (weights, per-state values, phase shares) and refreshProgress.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { eventsPath, readEvents } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { computeProgress, refreshProgress, WEIGHTS } from '../../plugins/ai-eos/scripts/lib/progress.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const chk = (id) => ({ check_id: id, name: id, command: 'true', category: 'unit' });
const plan = {
  tasks: [
    { task_id: 'A', complexity: 'XS', validation: [chk('CHK-A')] },
    { task_id: 'B', complexity: 'L', validation: [chk('CHK-B1'), chk('CHK-B2')] },
  ],
};
const state = (phase, tasks = {}) => ({ state: phase, tasks: Object.fromEntries(Object.entries(tasks).map(([k, v]) => [k, { state: v }])) });
const ev = (pairs) => new Map(Object.entries(pairs).map(([k, v]) => [k, { check_id: k, verdict: v }]));

test('weights by complexity and weighted mean of task progress', () => {
  assert.deepEqual(WEIGHTS, { XS: 1, S: 2, M: 3, L: 5, XL: 8 });
  const p = computeProgress({ plan, state: state('IN_PROGRESS', { A: 'VERIFIED', B: 'PENDING' }) });
  assert.deepEqual(p.tasks, { A: { weight: 1, progress: 1 }, B: { weight: 5, progress: 0 } });
  // 85 * (1*1 + 5*0) / 6 = 14.1666 -> 14.2
  assert.equal(p.percent, 14.2);
  assert.equal(p.phase, 'IN_PROGRESS');
});

test('each task state maps to its value; IN_PROGRESS grows with its own passing checks', () => {
  const one = { tasks: [{ task_id: 'B', complexity: 'M', validation: [chk('CHK-B1'), chk('CHK-B2')] }] };
  const at = (s, latest = new Map(), previous = null) => computeProgress({ plan: one, state: state('IN_PROGRESS', { B: s }), latestEvidence: latest, previous }).tasks.B.progress;
  assert.equal(at('PENDING'), 0);
  assert.equal(at('READY'), 0.05);
  assert.equal(at('IN_PROGRESS'), 0.35);
  assert.equal(at('IN_PROGRESS', ev({ 'CHK-B1': 'PASS', 'CHK-B2': 'FAIL' })), 0.475);
  assert.equal(at('IN_PROGRESS', ev({ 'CHK-B1': 'PASS', 'CHK-B2': 'PASS' })), 0.6);
  assert.equal(at('REPORTED'), 0.7);
  assert.equal(at('VERIFIED'), 1);
});

test('FAILED and BLOCKED keep the previously recorded progress (else 0.35)', () => {
  const one = { tasks: [{ task_id: 'B', complexity: 'M', validation: [] }] };
  const prev = { percent: 0, phase: 'IN_PROGRESS', tasks: { B: { weight: 3, progress: 0.7 } } };
  assert.equal(computeProgress({ plan: one, state: state('IN_PROGRESS', { B: 'FAILED' }), previous: prev }).tasks.B.progress, 0.7);
  assert.equal(computeProgress({ plan: one, state: state('IN_PROGRESS', { B: 'BLOCKED' }), previous: prev }).tasks.B.progress, 0.7);
  assert.equal(computeProgress({ plan: one, state: state('IN_PROGRESS', { B: 'FAILED' }) }).tasks.B.progress, 0.35);
});

test('phase shares: INTEGRATING +2.5, VERIFYING +5 +10 x passing catalog checks, COMPLETED = 100', () => {
  const done = { A: 'VERIFIED', B: 'VERIFIED' };
  assert.equal(computeProgress({ plan, state: state('IN_PROGRESS', done) }).percent, 85);
  assert.equal(computeProgress({ plan, state: state('INTEGRATING', done) }).percent, 87.5);
  const half = ev({ 'CHK-A': 'PASS', 'CHK-B1': 'FAIL' }); // CHK-B2 not run: 1 of 3 catalog checks pass
  const p = computeProgress({ plan, state: state('VERIFYING', done), latestEvidence: half, catalog: ['CHK-A', 'CHK-B1', 'CHK-B2', 'CHK-X'] });
  assert.equal(p.percent, 92.5); // 85 + 5 + 10 * 1/4
  const two = ev({ 'CHK-A': 'PASS', 'CHK-B1': 'PASS', 'CHK-B2': 'FAIL', 'CHK-X': 'FAIL' });
  assert.equal(computeProgress({ plan, state: state('RECOVERING', done), latestEvidence: two }).percent, 95); // half of 4 pass
  // Everything passing in VERIFYING stops at 99.9: only COMPLETED shows 100.
  assert.equal(computeProgress({ plan, state: state('VERIFYING', done), latestEvidence: ev({ 'CHK-A': 'PASS', 'CHK-B1': 'PASS', 'CHK-B2': 'PASS' }) }).percent, 99.9);
  assert.equal(computeProgress({ plan, state: state('COMPLETED', { A: 'PENDING' }) }).percent, 100);
  assert.equal(computeProgress({ plan, state: state('BLOCKED', done) }).percent, 85);
  assert.equal(computeProgress({ plan: null, state: state('DRAFT') }).percent, 0);
});

let dir;
before(() => { dir = tempProject('node-web'); });
after(() => cleanup(dir));

test('refreshProgress writes state.progress and appends one progress event per integer change', () => {
  const unit = { check_id: 'CHK-NODE-UNIT', name: 'unit', command: 'npm test', category: 'unit' };
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1, plan_id: 'PLAN-001',
    tasks: [{
      task_id: 'BE-001', requirement_ids: ['REQ-001'], title: 't', description: 'd', agent: 'backend-engineer', priority: 'high',
      depends_on: [], files_owned: ['src/server/**'], acceptance_criteria: ['x'], validation: [unit], expected_outputs: ['y'], complexity: 'XL', status: 'PENDING',
    }],
  });
  fs.rmSync(eventsPath(dir), { force: true });
  const p1 = refreshProgress(dir);
  assert.deepEqual(Object.keys(p1).sort(), ['at', 'eta_ms', 'percent', 'phase', 'tasks']);
  assert.equal(p1.eta_ms, 62 * 60000, 'one XL task: 60 min work + 2 min verification');
  assert.deepEqual(p1.tasks, { 'BE-001': { weight: 8, progress: 0 } });
  assert.equal(p1.percent, 0);
  const stored = readJson(dir, 'engineering/.ai-eos/state.json').progress;
  assert.equal(stored.percent, 0);
  assert.equal(stored.phase, 'DRAFT');
  assert.equal(readEvents(dir, { types: ['progress'] }).length, 1);
  refreshProgress(dir); // unchanged: no event
  assert.equal(readEvents(dir, { types: ['progress'] }).length, 1);

  // A task transition through the engine refreshes progress and logs the change (READY = 0.05 -> 4.3 %).
  const st = readJson(dir, 'engineering/.ai-eos/state.json');
  st.tasks['BE-001'] = { state: 'READY', updated_at: st.updated_at, history: [] };
  write(dir, 'engineering/.ai-eos/state.json', st);
  assert.equal(refreshProgress(dir).percent, 4.3);
  const events = readEvents(dir, { types: ['progress'] });
  assert.equal(events.length, 2);
  assert.deepEqual(events.at(-1).percent, 4.3);
  const get = aieos(dir, ['state', 'get']);
  assert.match(get.stdout, /Progress: 4\.3 % \(phase DRAFT\)/);
  assert.equal(aieos(dir, ['state', 'get', '--json']).json.progress.percent, 4.3);
});
