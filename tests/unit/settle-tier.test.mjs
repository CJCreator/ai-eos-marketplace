// Settle eligibility and review tier (1.12.0): L tasks and spilled-down M tasks settle on passing agent tests, P2 and
// critical tasks settle and are listed in review_required, XL and untested L stay with the orchestrator, a FAIL is
// classified by attributionOf (a concurrent FAIL is skipped), and planCheckRuns scopes a check with test_glob to the
// tests its changes map to.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  DEFAULT_REVIEW_REQUIRED_FOR, agentTestsPassed, eligibilityReasons, planCheckRuns, requiresReview, settleTasks,
} from '../../plugins/ai-eos/scripts/lib/settle.mjs';
import { aieos, cleanup, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const CHECKER = "const fs = require('fs'); process.exit(process.argv.slice(2).every((f) => fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes('BAD')) ? 0 : 1);\n";
const chk = (id, ...files) => ({ check_id: id, name: id, command: `node chk.cjs ${files.join(' ')}`, category: 'unit' });
const task = (id, owned, validation, extra = {}) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `${id} work`, description: `Implement ${id}.`, agent: 'backend-engineer', priority: 'high',
  depends_on: [], files_owned: owned, acceptance_criteria: ['It works'], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
  validation, ...extra,
});
const checkIdOf = (id) => `CHK-${id.replace(/\W/g, '')}`;

/** A project; each [id, dirName, extra] task owns src/<dirName>/** and has one passing-unless-BAD check on its file. */
function project(defs) {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'] });
  write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
  const tasks = defs.map(([id, d, extra = {}]) => task(id, [`src/${d}/**`], [chk(checkIdOf(id), `src/${d}/f.js`)], extra));
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  write(dir, 'chk.cjs', CHECKER);
  for (const [, d] of defs) write(dir, `src/${d}/f.js`, `export const ${d} = 1;\n`);
  write(dir, 'README.md', '# demo\n');
  return dir;
}

const PASSING = [{ name: 'unit', command: 'node chk.cjs', result: 'passed' }];

/** Mark a task REPORTED with a valid completed report; `extra` overrides report fields (e.g. tests_executed). */
function reported(dir, taskId, d, extra = {}) {
  const at = new Date(Date.now() - 1000).toISOString();
  write(dir, `engineering/.ai-eos/reports/${taskId}.json`, {
    task_id: taskId, agent: 'backend-engineer', status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: [`src/${d}/f.js`],
    files_created: [], files_modified: [`src/${d}/f.js`], implementation_summary: 'Implemented the change.',
    tests_executed: PASSING, evidence: [], blockers: [], risks: [], handoff: '', ...extra,
    _captured: { at, agent_id: null, agent_type: 'ai-eos:backend-engineer' },
  });
  const file = path.join(dir, 'engineering/.ai-eos/state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.state = 'IN_PROGRESS';
  state.tasks[taskId] = { state: 'REPORTED', updated_at: at, history: [], report_captured_at: at };
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}

const settle = (dir) => aieos(dir, ['tasks', 'settle', '--json', '--sync']);
const attention = (r, id) => r.json.needs_attention.find((a) => a.task_id === id);
const stateOf = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, 'engineering/.ai-eos/state.json'), 'utf8')).tasks[id]?.state;

/** settleTasks with fake check runs and `task done`: `verdicts` maps check id to the run result. */
function fakeIo(verdicts = {}) {
  return {
    guardCheck: () => null,
    planRuns: (tasks) => ({ full: [...new Set(tasks.flatMap((t) => (t.validation || []).map((v) => v.check_id)))], scoped: [] }),
    runChecks: async (runs) => new Map(runs.full.map((id) => [id, verdicts[id] ?? { verdict: 'PASS', evidence_id: 'EV-0001' }])),
    markDone: (id) => ({ evidence: [id] }),
  };
}

describe('settle tiers: complexity and agent tests (CLI)', () => {
  test('an L task with passing agent tests settles; without them it stays with the orchestrator', () => {
    const dir = project([['LG-001', 'a', { complexity: 'L' }], ['LG-002', 'b', { complexity: 'L' }], ['LG-003', 'c', { complexity: 'L' }]]);
    reported(dir, 'LG-001', 'a');
    reported(dir, 'LG-002', 'b', { tests_executed: [] });
    reported(dir, 'LG-003', 'c', { tests_executed: [...PASSING, { name: 'slow', command: 'node slow.cjs', result: 'failed' }] });
    const r = settle(dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.settled, ['LG-001']);
    assert.equal(stateOf(dir, 'LG-001'), 'VERIFIED');
    assert.match(attention(r, 'LG-002').reasons[0], /^complexity L needs passing agent tests \(tests_executed\): orchestrator diff review required$/);
    assert.match(attention(r, 'LG-003').reasons[0], /^complexity L needs passing agent tests/);
    assert.equal(stateOf(dir, 'LG-002'), 'REPORTED');
  });

  test('a spilled-down M task settles on passing tests; without them it stays with the orchestrator; an unspilled M needs no tests', () => {
    const dir = project([['SP-001', 'a', { complexity: 'M' }], ['SP-002', 'b', { complexity: 'M' }], ['SP-003', 'c', { complexity: 'M' }]]);
    reported(dir, 'SP-001', 'a');
    reported(dir, 'SP-002', 'b', { tests_executed: [{ name: 'x', command: 'node x.cjs', result: 'error' }] });
    reported(dir, 'SP-003', 'c', { tests_executed: [] });
    const dispatch = (task_id) => ({ ts: new Date().toISOString(), seq: 1, type: 'dispatch', task_id, model: 'small-tier', spilled: true, spilled_from: 'base-tier' });
    write(dir, 'engineering/.ai-eos/events.jsonl', [dispatch('SP-001'), dispatch('SP-002'), { ts: new Date().toISOString(), seq: 2, type: 'dispatch', task_id: 'SP-003', model: 'base-tier' }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const r = settle(dir);
    assert.deepEqual(r.json.settled, ['SP-001', 'SP-003']);
    assert.match(attention(r, 'SP-002').reasons[0], /^M task dispatched on a spilled-down model \(spilled from base-tier to small-tier\) needs passing agent tests/);
    assert.equal(r.json.needs_attention.length, 1);
  });

  test('XL needs attention even with passing tests', () => {
    const dir = project([['XL-001', 'a', { complexity: 'XL' }]]);
    reported(dir, 'XL-001', 'a');
    const r = settle(dir);
    assert.deepEqual(r.json.settled, []);
    assert.equal(attention(r, 'XL-001').reasons[0], 'complexity XL is above L: orchestrator diff review required');
  });

  test('P2 and critical tasks settle on the same evidence and are listed in review_required; a plain task is not', () => {
    const dir = project([['PV-001', 'a', { permission_level: 'P2' }], ['PV-002', 'b', { priority: 'critical' }], ['PV-003', 'c']]);
    for (const [id, d] of [['PV-001', 'a'], ['PV-002', 'b'], ['PV-003', 'c']]) reported(dir, id, d);
    const r = settle(dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.settled, ['PV-001', 'PV-002', 'PV-003']);
    assert.deepEqual(r.json.review_required, ['PV-001', 'PV-002']);
    assert.deepEqual(r.json.needs_attention, []);
  });
});

describe('settle tiers: pure decisions', () => {
  const base = { reportProblems: [], openRecovery: [], changes: { files: ['src/a.js'], outside: [] }, blockers: [], spilled: null, agentTests: true };

  test('agentTestsPassed: non-empty and every entry passed', () => {
    assert.equal(agentTestsPassed(undefined), false);
    assert.equal(agentTestsPassed({}), false);
    assert.equal(agentTestsPassed({ tests_executed: [] }), false);
    assert.equal(agentTestsPassed({ tests_executed: [{ result: 'failed' }] }), false);
    assert.equal(agentTestsPassed({ tests_executed: [{ result: 'passed' }, { result: 'error' }] }), false);
    assert.equal(agentTestsPassed({ tests_executed: [{ result: 'passed' }, { result: 'passed' }] }), true);
  });

  test('requiresReview follows review.required_for (default P2 and critical)', () => {
    assert.deepEqual(DEFAULT_REVIEW_REQUIRED_FOR, ['P2', 'critical']);
    assert.equal(requiresReview({ permission_level: 'P2' }), true);
    assert.equal(requiresReview({ priority: 'critical' }), true);
    assert.equal(requiresReview({ permission_level: 'P1', priority: 'high' }), false);
    assert.equal(requiresReview({ priority: 'critical' }, ['P2']), false);
    assert.equal(requiresReview({ permission_level: 'P2' }, ['P2']), true);
  });

  test('the complexity cap and the agent-tests threshold are facts, with L and L as defaults', () => {
    assert.deepEqual(eligibilityReasons({ complexity: 'L' }, base), []);
    assert.deepEqual(eligibilityReasons({ complexity: 'L' }, { ...base, maxComplexity: 'M' }), ['complexity L is above M: orchestrator diff review required']);
    assert.deepEqual(eligibilityReasons({ complexity: 'XL' }, { ...base, maxComplexity: 'XL' }), []);
    assert.equal(eligibilityReasons({ complexity: 'XL' }, { ...base, maxComplexity: 'XL', agentTests: false }).length, 1, 'XL within the cap still needs agent tests');
    assert.deepEqual(eligibilityReasons({ complexity: 'M' }, { ...base, agentTests: false }), [], 'M needs no tests by default');
    assert.equal(eligibilityReasons({ complexity: 'M' }, { ...base, agentTests: false, agentTestsFrom: 'M' }).length, 1);
  });
});

describe('settle tiers: settings from the config', () => {
  test('settle.max_complexity lowers the cap for the batch', async () => {
    const dir = project([['CF-001', 'a', { complexity: 'L' }], ['CF-002', 'b', { complexity: 'M' }]]);
    reported(dir, 'CF-001', 'a');
    reported(dir, 'CF-002', 'b');
    const r = await settleTasks(dir, fakeIo(), { config: { settle: { max_complexity: 'M' } }, dryRun: true });
    assert.deepEqual(r.would_settle, ['CF-002']);
    assert.match(r.needs_attention[0].reasons[0], /^complexity L is above M/);
  });

  test('review.required_for decides which settled tasks are flagged', async () => {
    const dir = project([['RQ-001', 'a', { permission_level: 'P2' }], ['RQ-002', 'b', { priority: 'critical' }]]);
    reported(dir, 'RQ-001', 'a');
    reported(dir, 'RQ-002', 'b');
    const r = await settleTasks(dir, fakeIo(), { config: { review: { required_for: ['critical'] } } });
    assert.deepEqual(r.settled, ['RQ-001', 'RQ-002']);
    assert.deepEqual(r.review_required, ['RQ-002']);
  });
});

describe('settle tiers: check results classified by attribution', () => {
  test('environment, flaky, real and ERROR need attention with their next step; a concurrent FAIL is skipped; review_required lists settled tasks only', async () => {
    const dir = project([
      ['ENV-001', 'a'], ['FLK-002', 'b'], ['REAL-003', 'c'], ['CON-004', 'd'], ['ERR-005', 'e'], ['PV-006', 'f', { permission_level: 'P2' }],
    ]);
    for (const [id, d] of [['ENV-001', 'a'], ['FLK-002', 'b'], ['REAL-003', 'c'], ['CON-004', 'd'], ['ERR-005', 'e'], ['PV-006', 'f']]) reported(dir, id, d);
    const verdicts = {
      'CHK-ENV001': { verdict: 'FAIL', evidence_id: 'EV-0001', attribution: 'environment', attribution_reason: 'node missing' },
      'CHK-FLK002': { verdict: 'FAIL', evidence_id: 'EV-0002', attribution: 'flaky' },
      'CHK-REAL003': { verdict: 'FAIL', evidence_id: 'EV-0003', attribution: 'real' },
      'CHK-CON004': { verdict: 'FAIL', evidence_id: 'EV-0004', concurrent: true },
      'CHK-ERR005': { verdict: 'ERROR', error: 'boom' },
      'CHK-PV006': { verdict: 'PASS', evidence_id: 'EV-0006' },
    };
    const r = await settleTasks(dir, fakeIo(verdicts));
    assert.deepEqual(r.settled, ['PV-006']);
    assert.deepEqual(r.review_required, ['PV-006']);
    const env = r.needs_attention.find((a) => a.task_id === 'ENV-001');
    assert.equal(env.next, 'environment');
    assert.match(env.reasons[0], /^CHK-ENV001 FAIL \(environment\) EV-0001: the failure comes from the environment, not the change \(node missing\)/);
    assert.equal(r.needs_attention.find((a) => a.task_id === 'FLK-002').next, 'rerun');
    assert.equal(r.needs_attention.find((a) => a.task_id === 'REAL-003').next, 'failure-recovery');
    assert.match(r.needs_attention.find((a) => a.task_id === 'ERR-005').reasons[0], /^CHK-ERR005 could not run: boom/);
    assert.equal(r.needs_attention.find((a) => a.task_id === 'CON-004'), undefined, 'not needs_attention');
    assert.match(r.skipped.find((s) => s.task_id === 'CON-004').reason, /^CHK-CON004 FAIL \(concurrent\) EV-0004/);
    assert.equal(stateOf(dir, 'CON-004'), 'REPORTED');
    assert.equal(r.ok, false);
  });
});

describe('planCheckRuns: checks with test_glob', () => {
  const catalog = new Map([
    ['CHK-T', { check_id: 'CHK-T', scoped_command: 'run {files}', paths: ['src/**'], test_glob: ['test/**/*.test.mjs'] }],
    ['CHK-NOSCOPE', { check_id: 'CHK-NOSCOPE', paths: ['src/**'], test_glob: ['test/**/*.test.mjs'] }],
  ]);
  const tasks = [{ task_id: 'T-1', validation: [{ check_id: 'CHK-T' }] }, { task_id: 'T-2', validation: [{ check_id: 'CHK-T' }] }];
  const filesOf = (t) => (t.task_id === 'T-1' ? ['src/a.js', 'docs/x.md'] : ['src/b.js']);
  const inputs = { root: '/r', tasks, catalog, impact: true, reusable: () => false, filesOf, exists: () => true };

  test('scopes to the union of the mapped tests, asking testsFor only about changes under the paths', () => {
    const calls = [];
    const testsFor = (root, check, changed, opts) => {
      calls.push({ root, check: check.check_id, changed, exists: typeof opts.exists });
      const map = { 'src/a.js': 'test/a.test.mjs', 'src/b.js': 'test/b.test.mjs' };
      return { tests: changed.map((f) => map[f]), covers: changed, uncovered: [], mapped_by: 'test' };
    };
    const plan = planCheckRuns({ ...inputs, testsFor });
    assert.deepEqual(plan, { full: [], scoped: [{ check_id: 'CHK-T', files: ['test/a.test.mjs', 'test/b.test.mjs'], task_ids: ['T-1', 'T-2'] }] });
    assert.deepEqual(calls.map((c) => [c.root, c.check, c.changed]), [['/r', 'CHK-T', ['src/a.js']], ['/r', 'CHK-T', ['src/b.js']]]);
  });

  test('uncovered changes run the check in full', () => {
    const testsFor = (root, check, changed) => ({ tests: [], covers: [], uncovered: changed, mapped_by: null });
    assert.deepEqual(planCheckRuns({ ...inputs, testsFor }).full, ['CHK-T']);
  });

  test('a partly uncovered task runs the check in full', () => {
    const testsFor = (root, check, changed) => (changed[0] === 'src/b.js'
      ? { tests: [], covers: [], uncovered: changed, mapped_by: null }
      : { tests: ['test/a.test.mjs'], covers: changed, uncovered: [], mapped_by: 'test' });
    assert.deepEqual(planCheckRuns({ ...inputs, testsFor }).full, ['CHK-T']);
  });

  test('a mapping with no tests runs the check in full', () => {
    const testsFor = (root, check, changed) => ({ tests: [], covers: changed, uncovered: [], mapped_by: 'test' });
    assert.deepEqual(planCheckRuns({ ...inputs, testsFor }).full, ['CHK-T']);
  });

  test('the default mapping maps nothing until implemented: the check runs in full', () => {
    assert.deepEqual(planCheckRuns(inputs).full, ['CHK-T']);
  });

  test('a deleted changed file or a check without scoped_command runs in full', () => {
    const testsFor = () => ({ tests: ['test/a.test.mjs'], covers: [], uncovered: [], mapped_by: 'test' });
    assert.deepEqual(planCheckRuns({ ...inputs, testsFor, exists: (f) => f !== 'src/b.js' }).full, ['CHK-T']);
    assert.deepEqual(planCheckRuns({ ...inputs, testsFor, tasks: [{ task_id: 'T-9', validation: [{ check_id: 'CHK-NOSCOPE' }] }] }).full, ['CHK-NOSCOPE']);
  });
});
