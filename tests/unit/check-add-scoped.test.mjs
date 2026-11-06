// `check add` records the scoped-test keys (1.12.0): --test-glob and --coverage-map land in the config entry.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { aieos, cleanup, readJson, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

test('check add stores test_glob and coverage_map', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const r = aieos(dir, ['check', 'add', 'CHK-SCOPED', '--name', 'scoped unit', '--command', 'node --test', '--category', 'unit',
    '--mandatory', '--scoped-command', 'node --test {files}', '--test-glob', 'test/**/*.test.js,tests/**/*.test.js',
    '--coverage-map', 'node scripts/map.js {files}']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const entry = readJson(dir, 'engineering/ai-eos.config.json').checks.find((c) => c.check_id === 'CHK-SCOPED');
  assert.deepEqual(entry.test_glob, ['test/**/*.test.js', 'tests/**/*.test.js']);
  assert.equal(entry.coverage_map, 'node scripts/map.js {files}');
});
