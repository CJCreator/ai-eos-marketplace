// The settle and review config keys, the schema for them, the review-required flag
// (`reviewRequired`), the `review pending` due flag and the gate's code-review requirement.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { DEFAULTS, loadConfig, reviewRequired } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { evaluateGate } from '../../plugins/ai-eos/scripts/lib/gate.mjs';
import { validateWith } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const dir = tempProject('node-web');
after(() => cleanup(dir));

const task = (id, extra = {}) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: id, description: `Implement ${id}.`, agent: 'backend-engineer',
  priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`], acceptance_criteria: ['It works'],
  validation: [{ check_id: 'CHK-NODE-UNIT', name: 'unit', command: 'npm test', category: 'unit' }],
  expected_outputs: ['code'], complexity: 'S', status: 'PENDING', ...extra,
});

describe('config keys', () => {
  test('DEFAULTS carry the settle block and review.required_for, scheduling stays rolling', () => {
    const { async, debounce_s: debounce, max_complexity: max, agent_tests_from: from } = DEFAULTS.settle;
    assert.deepEqual({ async, debounce, max, from }, { async: true, debounce: 20, max: 'L', from: 'L' });
    assert.deepEqual(DEFAULTS.review, { min_pending: 8, required_for: ['P2', 'critical'] });
    assert.equal(DEFAULTS.scheduling, 'rolling');
  });

  test('a partial review or settle block merges over the defaults', () => {
    const cfgDir = tempProject(null, { git: false, init: false });
    try {
      write(cfgDir, 'engineering/ai-eos.config.json', {
        schema_version: 1, review: { min_pending: 3 }, settle: { debounce_s: 5, max_complexity: 'M' },
      });
      const { config, errors } = loadConfig(cfgDir);
      assert.deepEqual(errors, []);
      assert.equal(config.review.min_pending, 3);
      assert.deepEqual(config.review.required_for, ['P2', 'critical']);
      assert.equal(config.settle.debounce_s, 5);
      assert.equal(config.settle.max_complexity, 'M');
      assert.equal(config.settle.async, true);
    } finally {
      cleanup(cfgDir);
    }
  });

  test('the schema accepts the new keys and rejects out-of-range values', () => {
    const base = { schema_version: 1 };
    assert.deepEqual(validateWith('config', {
      ...base,
      review: { min_pending: 8, required_for: ['P2', 'critical'] },
      settle: { async: false, debounce_s: 0, max_complexity: 'M', agent_tests_from: 'XS' },
    }), []);
    assert.ok(validateWith('config', { ...base, settle: { max_complexity: 'Z' } }).length > 0);
    assert.ok(validateWith('config', { ...base, settle: { debounce_s: -1 } }).length > 0);
    assert.ok(validateWith('config', { ...base, settle: { unknown: true } }).length > 0);
    assert.ok(validateWith('config', { ...base, review: { required_for: 'P2' } }).length > 0);
  });
});

describe('reviewRequired', () => {
  test('P2 and critical tasks need a review by default; plain tasks do not', () => {
    assert.equal(reviewRequired({ task_id: 'A', permission_level: 'P2', priority: 'high', complexity: 'S' }), true);
    assert.equal(reviewRequired({ task_id: 'B', permission_level: 'P1', priority: 'critical', complexity: 'S' }), true);
    assert.equal(reviewRequired({ task_id: 'C', permission_level: 'P1', priority: 'high', complexity: 'M' }), false);
    assert.equal(reviewRequired(null), false);
  });

  test('an explicit review_required flag on the task or its state entry always counts', () => {
    assert.equal(reviewRequired({ task_id: 'D', permission_level: 'P1', priority: 'low', review_required: true }), true);
    assert.equal(reviewRequired({ task_id: 'E', permission_level: 'P1', priority: 'low' }, DEFAULTS, { review_required: true }), true);
    assert.equal(reviewRequired({ task_id: 'F', permission_level: 'P1', priority: 'low' }, DEFAULTS, { review_required: false }), false);
  });

  test('review.required_for decides which levels, priorities or complexities count', () => {
    const config = { review: { required_for: ['XL'] } };
    assert.equal(reviewRequired({ permission_level: 'P2', priority: 'critical', complexity: 'S' }, config), false);
    assert.equal(reviewRequired({ permission_level: 'P1', priority: 'high', complexity: 'XL' }, config), true);
  });
});

describe('review pending due flag and the gate', () => {
  test('setup: a P2 task and a plain task, both VERIFIED, with no review records', () => {
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
      task('SEC-001', { permission_level: 'P2' }),
      task('UI-001', { agent: 'frontend-engineer', files_owned: ['src/ui-001/**'] }),
    ] });
    const state = readJson(dir, 'engineering/.ai-eos/state.json');
    state.tasks['SEC-001'] = { state: 'VERIFIED', updated_at: new Date().toISOString(), history: [] };
    state.tasks['UI-001'] = { state: 'VERIFIED', updated_at: new Date().toISOString(), history: [] };
    fs.writeFileSync(path.join(dir, 'engineering/.ai-eos/state.json'), JSON.stringify(state, null, 2));
  });

  test('review pending is due at once for the pending P2 task, far below min_pending', () => {
    const r = aieos(dir, ['review', 'pending', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.json.pending.map((p) => p.task_id).sort(), ['SEC-001', 'UI-001']);
    assert.equal(r.json.min_pending, 8);
    assert.deepEqual(r.json.review_required, ['SEC-001']);
    assert.equal(r.json.due, true);
  });

  test('review pending is not due when only plain tasks are pending', () => {
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
      task('UI-001', { agent: 'frontend-engineer', files_owned: ['src/ui-001/**'] }),
    ] });
    const r = aieos(dir, ['review', 'pending', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.json.review_required, []);
    assert.equal(r.json.due, false);
  });

  test('the gate refuses a VERIFIED P2 task without a code review, and a skip record does not satisfy it', () => {
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
      task('SEC-001', { permission_level: 'P2' }),
    ] });
    const gateUnmet = () => evaluateGate(dir).unmet.filter((u) => /needs a code review/.test(u));
    assert.equal(gateUnmet().length, 1);
    assert.match(gateUnmet()[0], /^SEC-001 needs a code review/);

    const skipped = aieos(dir, ['review', 'mark', 'SEC-001', '--reason', 'skipped-low-risk']);
    assert.equal(skipped.code, 0, skipped.stderr);
    assert.equal(gateUnmet().length, 1, 'a skipped-low-risk record is not a code review');

    const reviewed = aieos(dir, ['review', 'mark', 'SEC-001', '--reviewer', 'REVIEW-001']);
    assert.equal(reviewed.code, 0, reviewed.stderr);
    assert.equal(gateUnmet().length, 0);
  });

  test('a plain VERIFIED task never needs a review for the gate', () => {
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
      task('UI-001', { agent: 'frontend-engineer', files_owned: ['src/ui-001/**'] }),
    ] });
    assert.equal(evaluateGate(dir).unmet.filter((u) => /needs a code review/.test(u)).length, 0);
  });
});

describe('gate wording for known failures', () => {
  test('a mandatory FAIL that only repeats baseline failures says so, and stays unmet', () => {
    const gateDir = tempProject('node-web');
    try {
      const unit = { check_id: 'CHK-UNIT', name: 'unit', command: 'npm test', category: 'unit', mandatory: true };
      write(gateDir, 'engineering/ai-eos.config.json', { schema_version: 1, checks: [unit] });
      const ev = (extra) => write(gateDir, 'engineering/.ai-eos/evidence/EV-0001.json', {
        evidence_id: 'EV-0001', check_id: unit.check_id, category: unit.category, verdict: 'FAIL', recorded_at: new Date().toISOString(), ...extra,
      });
      ev({});
      const plain = evaluateGate(gateDir).unmet.find((u) => u.startsWith(`${unit.check_id} latest verdict is FAIL`));
      assert.ok(plain, JSON.stringify(evaluateGate(gateDir).unmet));
      assert.doesNotMatch(plain, /known failures only/);
      ev({ baseline: { evidence_id: 'EV-0000', recorded_at: new Date().toISOString() }, known_failures: ['a > b'], new_failures: [] });
      const known = evaluateGate(gateDir);
      const line = known.unmet.find((u) => u.startsWith(`${unit.check_id} latest verdict is FAIL`));
      assert.match(line, /known failures only \(baseline EV-0000\): fix them or have the developer waive the category/);
      assert.equal(known.ok, false);
      ev({ baseline: { evidence_id: 'EV-0000', recorded_at: new Date().toISOString() }, known_failures: ['a > b'], new_failures: ['c > d'] });
      assert.doesNotMatch(evaluateGate(gateDir).unmet.find((u) => u.startsWith(`${unit.check_id} latest verdict is FAIL`)), /known failures only/);
    } finally {
      cleanup(gateDir);
    }
  });
});
