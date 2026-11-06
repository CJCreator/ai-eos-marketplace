// Recovery scope (1.11.0): a failing shared check blocks only the tasks it was reported for. VERIFIED siblings keep
// their state, the workflow stays RECOVERING while other work can run, and settle makes a sibling that only shares the
// check wait for the item instead of needing attention.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { settleWorkflowAfterBlock } from '../../plugins/ai-eos/scripts/lib/recovery.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const CHECKER = "const fs = require('fs'); process.exit(process.argv.slice(2).every((f) => !fs.readFileSync(f, 'utf8').includes('BAD')) ? 0 : 1);\n";
const UNIT = { check_id: 'CHK-UNIT', name: 'shared unit check', command: 'node chk.cjs src/a/x.js src/b/y.js src/c/z.js', category: 'unit' };
const task = (id, dirName) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `${id} work`, description: `Implement ${id}.`, agent: 'backend-engineer', priority: 'high',
  depends_on: [], files_owned: [`src/${dirName}/**`], acceptance_criteria: ['It works'], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
  validation: [UNIT],
});

/** Three tasks share CHK-UNIT: T-A owns src/a/**, T-B src/b/**, T-C src/c/**. One correction attempt, then BLOCKED. */
function project() {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'], max_recovery_attempts: 1 });
  write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [task('TA-001', 'a'), task('TB-002', 'b'), task('TC-003', 'c')] });
  write(dir, 'chk.cjs', CHECKER);
  for (const d of ['a', 'b', 'c']) write(dir, `src/${d}/${d === 'a' ? 'x' : d === 'b' ? 'y' : 'z'}.js`, `export const ${d} = 1;\n`);
  write(dir, 'README.md', '# demo\n');
  return dir;
}

const stateFile = (dir) => path.join(dir, 'engineering/.ai-eos/state.json');
const readState = (dir) => readJson(dir, 'engineering/.ai-eos/state.json');
const recoveryOf = (dir) => readJson(dir, 'engineering/.ai-eos/recovery.json');
const iso = (ms) => new Date(ms).toISOString();

/** Test shortcut: set task states (and the workflow state) directly in state.json. */
function setStates(dir, tasks, workflow) {
  const state = readState(dir);
  for (const [id, spec] of Object.entries(tasks)) {
    state.tasks[id] = { state: spec.state, updated_at: iso(Date.now()), history: [], ...(spec.report_captured_at ? { report_captured_at: spec.report_captured_at } : {}) };
  }
  if (workflow) state.state = workflow;
  fs.writeFileSync(stateFile(dir), JSON.stringify(state, null, 2));
}

describe('recovery is per task, not per check', () => {
  test('a failure blocks only the reported task; the VERIFIED sibling stays VERIFIED and the workflow waits for the READY one', () => {
    const dir = project();
    // A PASS first; T-A was reported and verified before it, T-B reports after it.
    const pass = aieos(dir, ['check', 'run', 'CHK-UNIT', '--json']);
    assert.equal(pass.json.evidence.verdict, 'PASS', pass.stdout + pass.stderr);
    const passMs = Date.parse(pass.json.evidence.finished_at);
    setStates(dir, {
      'TA-001': { state: 'VERIFIED', report_captured_at: iso(passMs - 2000) },
      'TB-002': { state: 'REPORTED', report_captured_at: iso(passMs + 2000) },
      'TC-003': { state: 'READY' },
    }, 'VERIFYING');

    write(dir, 'src/b/y.js', 'export const b = 2; // BAD\n');
    const fail = aieos(dir, ['check', 'run', 'CHK-UNIT', '--json']);
    assert.equal(fail.json.evidence.verdict, 'FAIL');
    const opened = aieos(dir, ['recovery', 'open', '--check', 'CHK-UNIT', '--category', 'test', '--json']);
    assert.equal(opened.code, 0, opened.stdout + opened.stderr);
    assert.deepEqual(opened.json.item.task_ids, ['TB-002'], 'only the reported task is named');
    assert.deepEqual(opened.json.item.attribution, { method: 'reported_since_pass' });
    assert.equal(readState(dir).state, 'RECOVERING');

    // One correction attempt that still fails: the reported task is BLOCKED, the sibling is untouched.
    write(dir, 'src/b/y.js', 'export const b = 3; // BAD still\n');
    const attempt = aieos(dir, ['recovery', 'attempt', opened.json.item.id, '--json']);
    assert.equal(attempt.json.recovery.status, 'BLOCKED', attempt.stdout + attempt.stderr);
    let state = readState(dir);
    assert.equal(state.tasks['TB-002'].state, 'BLOCKED');
    assert.equal(state.tasks['TA-001'].state, 'VERIFIED', 'a VERIFIED sibling is never blocked');
    assert.equal(state.tasks['TC-003'].state, 'READY');
    assert.equal(state.state, 'RECOVERING', 'T-C is READY, so other work can still run');

    // Nothing else can run any more: the workflow becomes BLOCKED.
    setStates(dir, { 'TC-003': { state: 'VERIFIED' } });
    assert.equal(settleWorkflowAfterBlock(dir).state, 'BLOCKED');
    state = readState(dir);
    assert.equal(state.state, 'BLOCKED');
    assert.equal(state.tasks['TA-001'].state, 'VERIFIED');
    assert.equal(recoveryOf(dir).items[0].status, 'BLOCKED');
  });

  test('without a PASS, every task that reported is named; a task that never reported is not', () => {
    const dir = project();
    setStates(dir, {
      'TA-001': { state: 'REPORTED', report_captured_at: iso(Date.now() - 60000) },
      'TB-002': { state: 'REPORTED', report_captured_at: iso(Date.now() - 30000) },
      'TC-003': { state: 'PENDING' },
    }, 'VERIFYING');
    write(dir, 'src/a/x.js', 'export const a = 2; // BAD\n');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-UNIT', '--json']).json.evidence.verdict, 'FAIL');
    const opened = aieos(dir, ['recovery', 'open', '--check', 'CHK-UNIT', '--category', 'test', '--json']);
    assert.equal(opened.code, 0, opened.stdout + opened.stderr);
    assert.deepEqual(opened.json.item.task_ids, ['TA-001', 'TB-002']);
    assert.equal(opened.json.item.attribution.method, 'reported_since_pass');
  });

  test('no task reported: the failure names every user of the check (all_users)', () => {
    const dir = project();
    write(dir, 'src/a/x.js', 'export const a = 2; // BAD\n');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-UNIT', '--json']).json.evidence.verdict, 'FAIL');
    const opened = aieos(dir, ['recovery', 'open', '--check', 'CHK-UNIT', '--category', 'test', '--json']);
    assert.equal(opened.code, 0, opened.stdout + opened.stderr);
    assert.deepEqual(opened.json.item.task_ids, ['TA-001', 'TB-002', 'TC-003']);
    assert.deepEqual(opened.json.item.attribution, { method: 'all_users' });
  });

  test('settleWorkflowAfterBlock stays RECOVERING while a PENDING task outside the blocked set exists', () => {
    const dir = project();
    setStates(dir, { 'TA-001': { state: 'BLOCKED' }, 'TB-002': { state: 'VERIFIED' }, 'TC-003': { state: 'PENDING' } }, 'RECOVERING');
    write(dir, 'engineering/.ai-eos/recovery.json', {
      items: [{ id: 'REC-001', check_id: 'CHK-UNIT', status: 'BLOCKED', category: 'test', task_ids: ['TA-001'], attempts: [], max_attempts: 1 }],
    });
    assert.equal(settleWorkflowAfterBlock(dir).state, 'RECOVERING');
    setStates(dir, { 'TC-003': { state: 'VERIFIED' } });
    assert.equal(settleWorkflowAfterBlock(dir).state, 'BLOCKED', 'a BLOCKED task outside the set does not keep it running');
  });

  test('settleWorkflowAfterBlock moves a VERIFYING workflow to RECOVERING when work remains, and returns terminal states unchanged', () => {
    const dir = project();
    setStates(dir, { 'TA-001': { state: 'BLOCKED' }, 'TB-002': { state: 'REPORTED', report_captured_at: iso(Date.now()) }, 'TC-003': { state: 'VERIFIED' } }, 'VERIFYING');
    write(dir, 'engineering/.ai-eos/recovery.json', {
      items: [{ id: 'REC-001', check_id: 'CHK-UNIT', status: 'BLOCKED', category: 'test', task_ids: ['TA-001'], attempts: [], max_attempts: 1 }],
    });
    assert.equal(settleWorkflowAfterBlock(dir).state, 'RECOVERING');
    assert.equal(readState(dir).state, 'RECOVERING');
    setStates(dir, { 'TB-002': { state: 'VERIFIED' } }, 'FAILED');
    assert.equal(settleWorkflowAfterBlock(dir).state, 'FAILED');
  });
});

describe('settle: a task waiting on another task\'s recovery item', () => {
  test('a reported sibling that only shares the check is skipped; the named task needs attention', () => {
    const dir = project();
    setStates(dir, {
      'TA-001': { state: 'REPORTED', report_captured_at: iso(Date.now() - 5000) },
      'TB-002': { state: 'BLOCKED' },
      'TC-003': { state: 'REPORTED', report_captured_at: iso(Date.now() - 5000) },
    }, 'RECOVERING');
    write(dir, 'engineering/.ai-eos/recovery.json', {
      items: [{ id: 'REC-001', check_id: 'CHK-UNIT', status: 'OPEN', category: 'test', task_ids: ['TC-003'], attempts: [], max_attempts: 1 }],
    });
    const r = aieos(dir, ['tasks', 'settle', '--json', '--sync']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.skipped, [{ task_id: 'TA-001', reason: 'waits for REC-001 on CHK-UNIT' }]);
    assert.equal(r.json.needs_attention.some((a) => a.task_id === 'TA-001'), false, 'the waiting task is not needs_attention');
    const named = r.json.needs_attention.find((a) => a.task_id === 'TC-003');
    assert.ok(named, 'the named task needs attention');
    assert.ok(named.reasons.some((x) => /^open recovery item REC-001 \(CHK-UNIT\)/.test(x)), named.reasons.join('; '));
    assert.equal(readState(dir).tasks['TA-001'].state, 'REPORTED', 'nothing is verified or blocked by settle here');
  });
});
