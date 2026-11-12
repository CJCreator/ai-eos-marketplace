// Unit tests: the re-plan allowance of `aieos autopilot replan <TASK>`. While a recovery item awaits its re-plan, the main
// session may edit tasks.json and plan.md without the `replan` question. The allowance names the replanned task, belongs to
// one workflow, is in force only while that workflow is RECOVERING under a valid approved autopilot policy and a valid
// config, never applies to a subagent or to another file, and is cleared by plan check --submit and by an archive.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { approveAutopilot } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { actorOf, ENGINE_PROTECTED, isEngineProtected } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { applyConfigGate, clearReplanAllowance, grantReplanAllowance, guardContext, replanAllowance, replanAllowancePath } from '../../plugins/ai-eos/scripts/lib/guardctx.mjs';
import { IGNORED } from '../../plugins/ai-eos/scripts/lib/gitignore.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const WS = 'engineering/.ai-eos';
const MAIN = actorOf(null, null);
const IMPL = actorOf('ai-eos:backend-engineer', 'agent-1');
const PLAN_FILES = ['engineering/plan.md', `${WS}/tasks.json`];
const dirs = [];
after(() => dirs.forEach(cleanup));

function setState(dir, state, extra = {}) {
  const st = readJson(dir, `${WS}/state.json`);
  st.state = state;
  Object.assign(st, extra);
  st.history = [
    { at: '2026-03-01T10:00:00.000Z', from: null, to: 'IN_PROGRESS', actor: 'test', reason: 'start' },
    { at: '2026-03-01T10:05:00.000Z', from: 'IN_PROGRESS', to: state, actor: 'test', reason: 'fixture' },
  ];
  write(dir, `${WS}/state.json`, st);
}
const decide = (dir, rel, actor = MAIN) => guardContext(dir, { actor }).writeCheck(rel);

function project({ policy = true } = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  if (policy) {
    assert.equal(aieos(dir, ['autopilot', 'propose', '--json']).code, 0);
    assert.equal(approveAutopilot(dir, { source: 'UserPromptExpansion', sessionId: 's1' }).ok, true);
  }
  setState(dir, 'RECOVERING');
  return dir;
}

describe('the re-plan allowance', () => {
  let dir;
  before(() => { dir = project(); });

  test('without an allowance the plan files are a re-plan question, as before', () => {
    clearReplanAllowance(dir);
    for (const rel of PLAN_FILES) {
      const d = decide(dir, rel);
      assert.equal(d.decision, 'ask', rel);
      assert.equal(d.tag, 'replan', rel);
    }
  });

  test('the grant lets tasks.json and plan.md change for the main session, and nothing else', () => {
    const rec = grantReplanAllowance(dir, { taskId: 'BE-001', reason: 'split the failing task' });
    assert.equal(rec.task_id, 'BE-001');
    assert.equal(rec.workflow_id, readJson(dir, `${WS}/state.json`).workflow_id);
    assert.equal(replanAllowance(dir).task_id, 'BE-001');
    assert.ok(fs.existsSync(replanAllowancePath(dir)));
    for (const rel of PLAN_FILES) {
      const d = decide(dir, rel);
      assert.equal(d.decision, 'allow', rel);
      assert.match(d.reason, /re-plan of BE-001/);
    }
    const other = decide(dir, 'src/server/handler.js');
    assert.doesNotMatch(other.reason || '', /re-plan of/);
    for (const rel of [`${WS}/state.json`, `${WS}/approvals.json`, `${WS}/replan-allowance.json`, 'engineering/ai-eos.config.json']) {
      assert.notEqual(decide(dir, rel).decision, 'allow', `${rel} is not covered by the re-plan grant`);
    }
  });

  test('a subagent never gets the allowance', () => {
    grantReplanAllowance(dir, { taskId: 'BE-001', reason: 'split the failing task' });
    for (const actor of [IMPL, actorOf('some-other-agent', 'agent-9')]) {
      for (const rel of PLAN_FILES) assert.doesNotMatch(decide(dir, rel, actor).reason || '', /re-plan of/, `${actor.kind} ${rel}: no grant reason`);
    }
  });

  test('the allowance is the engine record: the write guard denies editing it, git ignores it, archive removes it', () => {
    assert.ok(ENGINE_PROTECTED.includes(`${WS}/replan-allowance.json`));
    assert.ok(isEngineProtected(`${WS}/replan-allowance.json`));
    assert.equal(decide(dir, `${WS}/replan-allowance.json`).decision, 'deny');
    assert.ok(IGNORED.includes('replan-allowance.json'));
  });

  test('plan check --submit clears the allowance; the question returns', () => {
    const d2 = project();
    write(d2, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Health\n| Field | Value |\n|---|---|\n| Status | approved |\n');
    write(d2, `${WS}/tasks.json`, { schema_version: 1, plan_id: 'PLAN-001', tasks: [{
      task_id: 'BE-001', requirement_ids: ['REQ-001'], title: 'Health', description: 'Implement the health endpoint as specified.', agent: 'backend-engineer',
      priority: 'high', depends_on: [], files_owned: ['src/be-001/**'], acceptance_criteria: ['It works'],
      validation: [{ check_id: 'CHK-UNIT', name: 'unit', command: 'npm test', category: 'unit' }], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
    }] });
    grantReplanAllowance(d2, { taskId: 'BE-001', reason: 'split the failing task' });
    assert.equal(decide(d2, 'engineering/plan.md').decision, 'allow');
    const r = aieos(d2, ['plan', 'check', '--submit', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(replanAllowancePath(d2)), false, 'the submit cleared the allowance');
    assert.equal(replanAllowance(d2), null);
    // Back in RECOVERING (as after a failed re-plan), the question returns.
    setState(d2, 'RECOVERING');
    assert.equal(decide(d2, 'engineering/plan.md').tag, 'replan');
  });

  test('a failed plan check --submit keeps the allowance (the plan is not re-submitted yet)', () => {
    const d2 = project();
    write(d2, `${WS}/tasks.json`, { schema_version: 1, plan_id: 'PLAN-001', tasks: [{ task_id: 'bad' }] });
    grantReplanAllowance(d2, { taskId: 'BE-001', reason: 'split the failing task' });
    assert.equal(aieos(d2, ['plan', 'check', '--submit']).code, 1);
    assert.equal(fs.existsSync(replanAllowancePath(d2)), true);
  });

  test('the allowance is in force only while RECOVERING', () => {
    grantReplanAllowance(dir, { taskId: 'BE-002', reason: 'narrow the task' });
    assert.equal(replanAllowance(dir).task_id, 'BE-002');
    setState(dir, 'AWAITING_APPROVAL');
    assert.equal(replanAllowance(dir), null);
    setState(dir, 'IN_PROGRESS');
    assert.equal(replanAllowance(dir), null);
    assert.equal(decide(dir, 'engineering/plan.md').tag, 'replan', 'IN_PROGRESS still asks: the grant is void outside RECOVERING');
    setState(dir, 'RECOVERING');
    assert.equal(replanAllowance(dir).task_id, 'BE-002');
  });

  test('the allowance belongs to the workflow that granted it', () => {
    grantReplanAllowance(dir, { taskId: 'BE-002', reason: 'narrow the task' });
    setState(dir, 'RECOVERING', { workflow_id: 'WF-OTHER' });
    assert.equal(replanAllowance(dir), null);
    assert.equal(decide(dir, 'engineering/plan.md').tag, 'replan');
    // A record without a workflow_id is not honoured either.
    write(dir, `${WS}/replan-allowance.json`, { task_id: 'BE-002', granted_at: '2026-03-01T10:00:00.000Z' });
    setState(dir, 'RECOVERING', { workflow_id: readJson(dir, `${WS}/state.json`).workflow_id });
    assert.equal(replanAllowance(dir), null);
    clearReplanAllowance(dir);
  });

  test('a changed autopilot policy voids the allowance', () => {
    grantReplanAllowance(dir, { taskId: 'BE-002', reason: 'narrow the task' });
    assert.ok(replanAllowance(dir));
    const cfg = readJson(dir, 'engineering/ai-eos.config.json');
    cfg.autopilot = { ...cfg.autopilot, max_tasks: (cfg.autopilot.max_tasks || 10) + 1 };
    write(dir, 'engineering/ai-eos.config.json', cfg);
    assert.equal(replanAllowance(dir), null, 'the envelope changed since approval');
    assert.equal(decide(dir, 'engineering/plan.md').tag, 'replan');
    clearReplanAllowance(dir);
  });

  test('an invalid config ignores the allowance and the config gate still asks', () => {
    const d2 = project();
    grantReplanAllowance(d2, { taskId: 'BE-001', reason: 'split the failing task' });
    fs.writeFileSync(`${d2}/engineering/ai-eos.config.json`, '{ not json');
    const ctx = guardContext(d2, { actor: MAIN });
    assert.equal(ctx.configInvalid, true);
    assert.equal(ctx.writeCheck('engineering/plan.md').tag, 'replan');
    assert.equal(applyConfigGate({ decision: 'allow', reason: 'x' }, ctx).decision, 'ask');
  });

  test('no autopilot policy: nothing is granted or honoured', () => {
    const d2 = project({ policy: false });
    const refused = aieos(d2, ['autopilot', 'replan', 'BE-009', '--reason', 'no policy here']);
    assert.equal(refused.code, 1);
    assert.equal(fs.existsSync(replanAllowancePath(d2)), false);
    grantReplanAllowance(d2, { taskId: 'BE-009', reason: 'forced' });
    assert.equal(replanAllowance(d2), null, 'a record without a valid policy is not honoured');
    assert.equal(decide(d2, 'engineering/plan.md').tag, 'replan');
  });

  test('an archive removes the allowance', () => {
    const d2 = project();
    grantReplanAllowance(d2, { taskId: 'BE-001', reason: 'split the failing task' });
    const r = aieos(d2, ['archive', '--force', '--reason', 'test']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(replanAllowancePath(d2)), false);
  });
});

describe('aieos autopilot replan grants the allowance', () => {
  test('only for a task whose recovery item awaits the re-plan', () => {
    const dir = project();
    write(dir, `${WS}/recovery.json`, { items: [{ id: 'REC-001', check_id: 'CHK-X', category: 'test', status: 'BLOCKED', awaiting_replan: ['BE-001'], task_ids: ['BE-001'], agents: [], attempts: [], notes: [], max_attempts: 1 }] });
    const r = aieos(dir, ['autopilot', 'replan', 'BE-001', '--reason', 'split the failing task', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.allowance?.task_id, 'BE-001');
    assert.equal(readJson(dir, `${WS}/replan-allowance.json`).task_id, 'BE-001');
  });

  test('a replan of a task not awaiting one grants nothing', () => {
    const dir = project();
    write(dir, `${WS}/recovery.json`, { items: [{ id: 'REC-001', check_id: 'CHK-X', category: 'test', status: 'BLOCKED', task_ids: ['BE-001'], agents: [], attempts: [], notes: [], max_attempts: 1 }] });
    const r = aieos(dir, ['autopilot', 'replan', 'BE-001', '--reason', 'split the failing task', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.allowance, null);
    assert.equal(fs.existsSync(replanAllowancePath(dir)), false);
  });
});
