// Unit tests: known-failure baselines (`aieos check baseline`, runCheck with checks[].baseline, recovery, the gate).
// A baseline never makes a FAIL pass: it only keeps failures that predate the workflow from opening recovery.
// The check runs a toy runner that prints the TAP lines in results.txt and exits 1 when any line is "not ok".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { evaluateGate } from '../../plugins/ai-eos/scripts/lib/gate.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const RUNNER = [
  "const fs = require('fs');",
  "const text = fs.readFileSync('results.txt', 'utf8');",
  'process.stdout.write(text);',
  'process.exit(/^not ok/m.test(text) ? 1 : 0);',
  '',
].join('\n');

/** A project with one configured check, CHK-TOY, whose output is whatever results.txt holds. */
function project(results, { checks } = {}) {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', {
    schema_version: 1, require_plan_approval: false,
    checks: checks || [{ check_id: 'CHK-TOY', name: 'toy tests', command: 'node runner.cjs', category: 'unit', mandatory: true }],
  });
  write(dir, 'runner.cjs', RUNNER);
  write(dir, 'results.txt', results);
  return dir;
}

const setResults = (dir, text) => fs.writeFileSync(path.join(dir, 'results.txt'), text);
const configOf = (dir) => readJson(dir, 'engineering/ai-eos.config.json');

const FAILING = 'TAP version 13\nok 1 - multiplies\nnot ok 2 - adds numbers\nnot ok 3 - subtracts\n# fail 2\n';

describe('check baseline', () => {
  test('refuses a check that PASSES', () => {
    const dir = project('TAP version 13\nok 1 - adds\n');
    const r = aieos(dir, ['check', 'baseline', 'CHK-TOY']);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /PASSES/);
    assert.equal(configOf(dir).checks[0].baseline, undefined);
  });

  test('refuses a check that is not in the config checks', () => {
    const dir = project(FAILING);
    const r = aieos(dir, ['check', 'baseline', 'CHK-NOPE']);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /not in engineering\/ai-eos\.config\.json "checks"/);
  });

  test('refuses a FAIL that names no failing test, and writes nothing', () => {
    const dir = project('Error: the runner crashed before any test ran\n');
    // Make the runner exit non-zero without a "not ok" line.
    write(dir, 'runner.cjs', "process.stdout.write(require('fs').readFileSync('results.txt','utf8')); process.exit(1);\n");
    const r = aieos(dir, ['check', 'baseline', 'CHK-TOY']);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /names no failing test/);
    assert.equal(configOf(dir).checks[0].baseline, undefined);
  });

  test('records the failing tests of the FAIL in checks[].baseline', () => {
    const dir = project(FAILING);
    const r = aieos(dir, ['check', 'baseline', 'CHK-TOY', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const baseline = configOf(dir).checks[0].baseline;
    assert.equal(baseline.evidence_id, 'EV-0001');
    assert.deepEqual(baseline.failing_tests, ['adds numbers', 'subtracts']);
    assert.match(baseline.recorded_at, /^\d{4}-\d{2}-\d{2}T/);
    const config = configOf(dir);
    assert.deepEqual(Object.keys(config.checks[0]).sort(), ['baseline', 'category', 'check_id', 'command', 'mandatory', 'name']);
  });

  test('re-baselining runs the check without its baseline, so a PASS is still refused', () => {
    const dir = project(FAILING);
    assert.equal(aieos(dir, ['check', 'baseline', 'CHK-TOY']).code, 0);
    setResults(dir, 'TAP version 13\nnot ok 2 - adds numbers\n');
    // Only "adds numbers" fails now: "subtracts" is no longer a known failure, but the check itself still FAILs.
    const again = aieos(dir, ['check', 'baseline', 'CHK-TOY', '--json']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.deepEqual(configOf(dir).checks[0].baseline.failing_tests, ['adds numbers']);
    setResults(dir, 'TAP version 13\nok 2 - adds numbers\n');
    const pass = aieos(dir, ['check', 'baseline', 'CHK-TOY']);
    assert.notEqual(pass.code, 0);
    assert.match(pass.stdout + pass.stderr, /PASSES/);
  });
});

describe('runCheck with a baseline', () => {
  test('known failures stay a FAIL, with the baseline and the known/new split on the evidence', () => {
    const dir = project(FAILING);
    assert.equal(aieos(dir, ['check', 'baseline', 'CHK-TOY']).code, 0);
    const r = aieos(dir, ['check', 'run', 'CHK-TOY', '--json']);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const e = r.json.evidence;
    assert.equal(e.verdict, 'FAIL', 'a baseline never turns a FAIL into a PASS');
    assert.equal(e.baseline.evidence_id, 'EV-0001');
    assert.match(e.actual_result, /only known failures: 2 \(baseline EV-0001\); still FAIL/);
    assert.deepEqual(e.known_failures, ['adds numbers', 'subtracts']);
    assert.deepEqual(e.new_failures, []);
    assert.deepEqual(e.failure_signature.tests, ['adds numbers', 'subtracts']);
  });

  test('a new failure is listed in new_failures; only the new test is named as new', () => {
    const dir = project(FAILING);
    assert.equal(aieos(dir, ['check', 'baseline', 'CHK-TOY']).code, 0);
    setResults(dir, 'TAP version 13\nnot ok 1 - adds numbers\nnot ok 2 - subtracts\nnot ok 3 - divides\n');
    const r = aieos(dir, ['check', 'run', 'CHK-TOY', '--json']);
    assert.equal(r.code, 1);
    assert.equal(r.json.evidence.verdict, 'FAIL');
    assert.deepEqual(r.json.evidence.new_failures, ['divides']);
    assert.deepEqual(r.json.evidence.known_failures, ['adds numbers', 'subtracts']);
    assert.match(r.json.evidence.actual_result, /new failures: 1 \(baseline EV-0001\)/);
  });

  test('a failure that names no test is never a known failure, even with a baseline', () => {
    const dir = project(FAILING);
    assert.equal(aieos(dir, ['check', 'baseline', 'CHK-TOY']).code, 0);
    write(dir, 'runner.cjs', "process.stdout.write('segfault\\n'); process.exit(139);\n");
    const r = aieos(dir, ['check', 'run', 'CHK-TOY', '--json']);
    assert.equal(r.code, 1);
    assert.equal(r.json.evidence.verdict, 'FAIL');
    assert.equal(r.json.evidence.baseline, undefined);
  });

  test('without a baseline the same FAIL records its failure signature', () => {
    const dir = project(FAILING);
    const r = aieos(dir, ['check', 'run', 'CHK-TOY', '--json']);
    assert.equal(r.code, 1);
    assert.equal(r.json.evidence.verdict, 'FAIL');
    assert.deepEqual(r.json.evidence.failure_signature.tests, ['adds numbers', 'subtracts']);
    assert.match(r.json.evidence.failure_signature.hash, /^[0-9a-f]{64}$/);
    assert.equal(r.json.evidence.baseline, undefined);
  });

  test('a PASS carries an empty failure signature', () => {
    const dir = project('TAP version 13\nok 1 - adds\n');
    const r = aieos(dir, ['check', 'run', 'CHK-TOY', '--json']);
    assert.equal(r.json.evidence.verdict, 'PASS');
    assert.deepEqual(r.json.evidence.failure_signature, { tests: [], files: [], hash: null });
  });
});

describe('what a baseline does and does not excuse', () => {
  test('recovery does not open for a FAIL of known failures only, and opens when a new test fails', () => {
    const dir = project(FAILING);
    assert.equal(aieos(dir, ['check', 'baseline', 'CHK-TOY']).code, 0);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-TOY']).code, 1);
    const refused = aieos(dir, ['recovery', 'open', '--check', 'CHK-TOY', '--category', 'test']);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stdout + refused.stderr, /known failure/);
    assert.deepEqual(readJson(dir, 'engineering/.ai-eos/recovery.json').items, []);

    setResults(dir, 'TAP version 13\nnot ok 1 - adds numbers\nnot ok 3 - divides\n');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-TOY']).code, 1);
    const opened = aieos(dir, ['recovery', 'open', '--check', 'CHK-TOY', '--category', 'test', '--json']);
    assert.equal(opened.code, 0, opened.stdout + opened.stderr);
  });

  test('the gate still requires a PASS: a known-failure FAIL of a mandatory check is unmet', () => {
    const dir = project(FAILING);
    assert.equal(aieos(dir, ['check', 'baseline', 'CHK-TOY']).code, 0);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-TOY']).code, 1);
    const gate = evaluateGate(dir);
    assert.ok(gate.unmet.some((u) => /CHK-TOY latest verdict is FAIL/.test(u)), gate.unmet.join(' | '));
    assert.ok(gate.unmet.some((u) => /unit/.test(u)), 'the mandatory category is unmet too: ' + gate.unmet.join(' | '));
    const complete = aieos(dir, ['gate', '--complete']);
    assert.notEqual(complete.code, 0);
  });

  test('an invalid baseline entry in the config is rejected by the schema', () => {
    const dir = project(FAILING, { checks: [{ check_id: 'CHK-TOY', name: 'toy tests', command: 'node runner.cjs', category: 'unit', mandatory: true, baseline: { failing_tests: ['x'] } }] });
    const r = aieos(dir, ['config', 'validate']);
    assert.notEqual(r.code, 0);
  });
});
