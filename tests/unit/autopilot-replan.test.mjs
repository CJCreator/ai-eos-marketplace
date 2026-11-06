// Unit tests: the re-plan allowance of `aieos autopilot replan <TASK>` (1.11.0). While the recovery item awaits the re-plan,
// the orchestrator may edit tasks.json and plan.md without a question. The allowance names the replanned task, is cleared
// by plan check --submit, and is in force only while the workflow stays RECOVERING. Other files keep their rules.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { actorOf } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import {
  clearReplanAllowance, grantReplanAllowance, guardContext, replanAllowance, replanAllowancePath,
} from '../../plugins/ai-eos/scripts/lib/guardctx.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const WS = 'engineering/.ai-eos';
const MAIN = actorOf(null, null);
let dir;

function setState(state) {
  const st = readJson(dir, `${WS}/state.json`);
  st.state = state;
  st.history = [
    { at: '2026-03-01T10:00:00.000Z', from: null, to: 'IN_PROGRESS', actor: 'test', reason: 'start' },
    { at: '2026-03-01T10:05:00.000Z', from: 'IN_PROGRESS', to: state, actor: 'test', reason: 'fixture' },
  ];
  write(dir, `${WS}/state.json`, st);
}
const decide = (rel) => guardContext(dir, { actor: MAIN }).writeCheck(rel);

before(() => {
  dir = tempProject('node-web');
  setState('RECOVERING');
});
after(() => cleanup(dir));

test('without an allowance the plan files are a re-plan question, as before', () => {
  clearReplanAllowance(dir);
  for (const rel of ['engineering/plan.md', 'engineering/.ai-eos/tasks.json']) {
    const d = decide(rel);
    assert.equal(d.decision, 'ask', rel);
    assert.equal(d.tag, 'replan', rel);
  }
});

test('the grant lets tasks.json and plan.md change for the replanned task, and nothing else', () => {
  const rec = grantReplanAllowance(dir, { taskId: 'BE-001', reason: 'split the failing task' });
  assert.equal(rec.task_id, 'BE-001');
  assert.equal(replanAllowance(dir).task_id, 'BE-001');
  assert.ok(fs.existsSync(replanAllowancePath(dir)), 'the grant is written to the workspace');
  assert.ok(readJson(dir, `${WS}/replan-allowance.json`).granted_at);
  for (const rel of ['engineering/plan.md', 'engineering/.ai-eos/tasks.json']) {
    const d = decide(rel);
    assert.equal(d.decision, 'allow', rel);
    assert.match(d.reason, /re-plan of BE-001/);
  }
  const other = decide('src/server/handler.js');
  assert.notEqual(other.decision, 'allow', 'an ordinary file is not covered by the re-plan grant');
  assert.doesNotMatch(other.reason || '', /re-plan of/);
});

test('plan check --submit clears the allowance; the question returns', () => {
  clearReplanAllowance(dir);
  assert.equal(replanAllowance(dir), null);
  assert.equal(decide('engineering/plan.md').tag, 'replan');
  clearReplanAllowance(dir);
});

test('the allowance is in force only while RECOVERING; a workflow that moved on does not keep it', () => {
  grantReplanAllowance(dir, { taskId: 'BE-002', reason: 'narrow the task' });
  assert.equal(replanAllowance(dir).task_id, 'BE-002');
  setState('AWAITING_APPROVAL');
  assert.equal(replanAllowance(dir), null, 'the re-plan keeps RECOVERING; once the plan moves the workflow on, the grant is spent');
  assert.doesNotMatch(decide('engineering/plan.md').reason || '', /re-plan of BE-002/, 'no grant reason once the workflow moved on');
  setState('RECOVERING');
  clearReplanAllowance(dir);
});

test('a refused re-plan (no valid autopilot policy) grants nothing', () => {
  clearReplanAllowance(dir);
  const refused = aieos(dir, ['autopilot', 'replan', 'BE-009', '--reason', 'no policy here']);
  assert.equal(refused.code, 1);
  assert.equal(replanAllowance(dir), null);
  assert.equal(fs.existsSync(replanAllowancePath(dir)), false, 'no allowance file');
});
