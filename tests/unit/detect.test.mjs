// Stack detection on both fixtures (two technology stacks): stack, tests and candidate checks come from real files.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { detect } from '../../plugins/ai-eos/scripts/lib/detect.mjs';
import { FIXTURES } from '../helpers/env.mjs';

const checksOf = (d) => Object.fromEntries(d.candidate_checks.map((c) => [c.check_id, c]));

test('node-web is detected as Node.js with npm scripts as candidate checks', () => {
  const d = detect(path.join(FIXTURES, 'node-web'));
  assert.deepEqual(d.stacks.map((s) => s.name), ['JavaScript / Node.js']);
  assert.deepEqual(d.stacks[0].evidence, ['package.json']);
  assert.deepEqual(d.package_managers, ['npm']);
  assert.ok(d.test_frameworks.includes('node:test'));
  const checks = checksOf(d);
  assert.deepEqual(Object.keys(checks).sort(), ['CHK-NODE-BUILD', 'CHK-NODE-LINT', 'CHK-NODE-UNIT']);
  assert.equal(checks['CHK-NODE-LINT'].command, 'npm run lint');
  assert.match(checks['CHK-NODE-BUILD'].source, /package\.json scripts\.build/);
});

test('python-service is detected as Python with unittest and a compile check', () => {
  const d = detect(path.join(FIXTURES, 'python-service'));
  assert.deepEqual(d.stacks.map((s) => s.name), ['Python']);
  assert.deepEqual(d.stacks[0].evidence, ['pyproject.toml']);
  assert.deepEqual(d.test_frameworks, ['unittest']);
  const checks = checksOf(d);
  assert.deepEqual(Object.keys(checks).sort(), ['CHK-PY-BUILD', 'CHK-PY-UNIT']);
  assert.match(checks['CHK-PY-UNIT'].command, /^python3? -m unittest discover/, 'the interpreter name found on PATH');
  assert.equal(checks['CHK-PY-UNIT'].category, 'unit');
  assert.equal(checks['CHK-PY-BUILD'].category, 'build');
});

test('neither fixture is mistaken for the other stack', () => {
  const node = detect(path.join(FIXTURES, 'node-web'));
  const py = detect(path.join(FIXTURES, 'python-service'));
  assert.ok(!node.stacks.some((s) => /python/i.test(s.name)));
  assert.ok(!py.stacks.some((s) => /node/i.test(s.name)));
  assert.ok(!Object.keys(checksOf(py)).some((id) => id.startsWith('CHK-NODE')));
});
