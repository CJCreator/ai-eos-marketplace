// Scoped test selection (1.12.0): testsFor maps changed files to the test files that cover them (convention, test_glob,
// coverage_map), and `check run <CHK> --for-task <TASK>` runs only those, refusing when a changed source has no test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { testsFor } from '../../plugins/ai-eos/scripts/lib/testmap.mjs';
import { latestForIntegration, listEvidence } from '../../plugins/ai-eos/scripts/lib/checks.mjs';
import { aieos, cleanup, read, readJson, tempDir, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const scratch = () => {
  const dir = tempDir('aieos-testmap-');
  dirs.push(dir);
  return dir;
};
/** A root with the given files (empty content) written under it. */
function tree(files) {
  const root = scratch();
  for (const f of files) write(root, f, '// test\n');
  return root;
}
const TEST_GLOB = ['**/*.test.js', '**/*.spec.ts', '**/*.spec.js', '**/test_*.py', '**/*_test.py', '**/*_test.go', '**/tests/**/*.rs'];

describe('testsFor: convention candidates', () => {
  const cases = [
    ['beside the source as foo.test.js', ['src/lib/foo.test.js'], 'src/lib/foo.js', 'src/lib/foo.test.js'],
    ['beside a TypeScript source as foo.spec.ts', ['src/lib/foo.spec.ts'], 'src/lib/foo.ts', 'src/lib/foo.spec.ts'],
    ['in a __tests__ directory', ['src/lib/__tests__/foo.js'], 'src/lib/foo.js', 'src/lib/__tests__/foo.js'],
    ['in a __tests__ directory with a suffix', ['src/lib/__tests__/foo.test.js'], 'src/lib/foo.js', 'src/lib/__tests__/foo.test.js'],
    ['in a test/ mirror of the source directory', ['test/lib/foo.test.js'], 'src/lib/foo.js', 'test/lib/foo.test.js'],
    ['in a tests/ mirror, with the leading source directory dropped', ['tests/lib/foo.spec.js'], 'src/lib/foo.js', 'tests/lib/foo.spec.js'],
    ['beside a Python source as test_foo.py', ['pkg/test_foo.py'], 'pkg/foo.py', 'pkg/test_foo.py'],
    ['as tests/<rel>/test_foo.py', ['tests/pkg/test_foo.py'], 'pkg/foo.py', 'tests/pkg/test_foo.py'],
    ['as foo_test.py beside the source', ['pkg/foo_test.py'], 'pkg/foo.py', 'pkg/foo_test.py'],
    ['every *_test.go in the Go package directory', ['pkg/a_test.go', 'pkg/b_test.go'], 'pkg/foo.go', 'pkg/a_test.go', 'pkg/b_test.go'],
  ];
  for (const [name, files, source, ...expected] of cases) {
    test(`maps ${source} to tests ${name}`, () => {
      const root = tree([...files, source]);
      const r = testsFor(root, {}, [source]);
      assert.deepEqual(r.tests, [...expected].sort());
      assert.deepEqual(r.covers, [source]);
      assert.deepEqual(r.uncovered, []);
      assert.equal(r.mapped_by, 'convention');
    });
  }

  test('a source with no candidate that exists is uncovered, and nothing is mapped', () => {
    const root = tree(['src/lib/bar.js']);
    const r = testsFor(root, {}, ['src/lib/bar.js']);
    assert.deepEqual(r, { tests: [], covers: [], uncovered: ['src/lib/bar.js'], mapped_by: null });
  });

  test('a __tests__ file maps to foo only when it is foo itself, not a longer name', () => {
    const root = tree(['src/lib/__tests__/foobar.js']);
    assert.deepEqual(testsFor(root, {}, ['src/lib/foo.js']).uncovered, ['src/lib/foo.js']);
  });

  test('a candidate that exists but does not match test_glob is not a test for the check', () => {
    const root = tree(['src/lib/foo.test.js']);
    assert.deepEqual(testsFor(root, { test_glob: ['**/*.spec.js'] }, ['src/lib/foo.js']).uncovered, ['src/lib/foo.js']);
    const ok = tree(['src/lib/foo.spec.js']);
    assert.deepEqual(testsFor(ok, { test_glob: ['**/*.spec.js'] }, ['src/lib/foo.js']).tests, ['src/lib/foo.spec.js']);
  });

  test('a changed file matching test_glob maps to itself', () => {
    const root = tree(['src/lib/foo.test.js']);
    const r = testsFor(root, { test_glob: TEST_GLOB }, ['src/lib/foo.test.js']);
    assert.deepEqual(r, { tests: ['src/lib/foo.test.js'], covers: ['src/lib/foo.test.js'], uncovered: [], mapped_by: 'convention' });
  });

  test('without test_glob a changed test file has no test of its own and is uncovered', () => {
    const root = tree(['src/lib/foo.test.js']);
    assert.deepEqual(testsFor(root, {}, ['src/lib/foo.test.js']).uncovered, ['src/lib/foo.test.js']);
  });

  test('the exists predicate decides which candidates count', () => {
    const root = tree(['src/lib/foo.test.js']);
    assert.deepEqual(testsFor(root, {}, ['src/lib/foo.js'], { exists: () => false }).uncovered, ['src/lib/foo.js']);
  });

  test('no changed files map to nothing', () => {
    assert.deepEqual(testsFor(scratch(), {}, []), { tests: [], covers: [], uncovered: [], mapped_by: null });
  });

  test('paths are normalised and deduplicated; a mixed change set reports each file once', () => {
    const root = tree(['src/lib/foo.test.js', 'src/lib/foo.js']);
    const r = testsFor(root, { test_glob: TEST_GLOB }, ['./src/lib/foo.js', 'src/lib/foo.js', 'src/lib/foo.test.js', 'src/lib/bar.js']);
    assert.deepEqual(r.tests, ['src/lib/foo.test.js']);
    assert.deepEqual(r.covers, ['src/lib/foo.js', 'src/lib/foo.test.js']);
    assert.deepEqual(r.uncovered, ['src/lib/bar.js']);
    assert.equal(r.mapped_by, 'convention');
  });
});

describe('testsFor: coverage_map', () => {
  // A coverage map command that prints the test that covers src/odd/thing.js; any other source prints nothing.
  const MAP = "const want = process.argv.slice(2); if (want.includes('src/odd/thing.js')) { console.log('tests/cover.test.js'); console.log('tests/missing.test.js'); console.log('src/not-a-test.js'); }\n";
  const TOUCH = "require('fs').writeFileSync('ran.txt', process.argv.slice(2).join(' '));\n";
  const withMap = (command, extra = {}) => {
    const root = tree(['src/odd/thing.js', 'tests/cover.test.js']);
    write(root, 'tools/map.cjs', MAP);
    write(root, 'tools/fail.cjs', "console.log('tests/cover.test.js'); process.exit(1);\n");
    write(root, 'tools/touch.cjs', TOUCH);
    return { root, check: { test_glob: ['**/*.test.js'], coverage_map: command, ...extra } };
  };

  test('runs with the sources and adds the test paths it prints (existing, matching test_glob)', () => {
    const { root, check } = withMap('node tools/map.cjs {files}');
    const r = testsFor(root, check, ['src/odd/thing.js']);
    assert.deepEqual(r, { tests: ['tests/cover.test.js'], covers: ['src/odd/thing.js'], uncovered: [], mapped_by: 'coverage_map' });
  });

  test('a non-zero exit maps nothing', () => {
    const { root, check } = withMap('node tools/fail.cjs {files}');
    const r = testsFor(root, check, ['src/odd/thing.js']);
    assert.deepEqual(r, { tests: [], covers: [], uncovered: ['src/odd/thing.js'], mapped_by: null });
  });

  test('a source it does not cover stays uncovered, even when the command prints tests', () => {
    const { root, check } = withMap('node tools/map.cjs {files}');
    const r = testsFor(root, check, ['src/other/x.js']);
    assert.deepEqual(r.uncovered, ['src/other/x.js']);
    assert.deepEqual(r.tests, []);
  });

  test('coverage: false does not run the command (task verification reads recorded covers)', () => {
    const { root, check } = withMap('node tools/touch.cjs {files}');
    testsFor(root, check, ['src/odd/thing.js'], { coverage: false });
    assert.equal(fs.existsSync(path.join(root, 'ran.txt')), false);
    testsFor(root, check, ['src/odd/thing.js']);
    assert.equal(read(root, 'ran.txt'), 'src/odd/thing.js', 'the command runs with the quoted source as its argument');
  });

  test('a file name the shell cannot quote is never passed to the command', () => {
    const { root, check } = withMap('node tools/touch.cjs {files}');
    write(root, 'src/odd/a$b.js', '// x\n');
    const r = testsFor(root, check, ['src/odd/a$b.js']);
    assert.equal(fs.existsSync(path.join(root, 'ran.txt')), false);
    assert.deepEqual(r.uncovered, ['src/odd/a$b.js']);
  });

  test('a command without {files} is not run', () => {
    const { root, check } = withMap('node tools/touch.cjs');
    testsFor(root, check, ['src/odd/thing.js']);
    assert.equal(fs.existsSync(path.join(root, 'ran.txt')), false);
  });
});

describe('check run --for-task and task done: scoped by mapping', () => {
  const CHECKER = "const fs = require('fs'); process.exit(process.argv.slice(2).every((f) => fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes('BAD')) ? 0 : 1);\n";
  const CHK = 'CHK-A-UNIT';
  const TASK = 'BE-001';

  /**
   * A git project (so changed files are known) with one task owning src/a/** and a unit check that has a scoped form.
   * `paths` gives the check its `paths` (only changes under src/a/** are its concern when it has them).
   */
  function project({ paths = true } = {}) {
    const dir = tempProject(null);
    dirs.push(dir);
    write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'] });
    write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
    const validation = { check_id: CHK, name: 'Scoped unit', command: 'node chk.cjs src/a/f.js', category: 'unit', scoped_command: 'node chk.cjs {files}' };
    if (paths) validation.paths = ['src/a/**'];
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [{
      task_id: TASK, requirement_ids: ['REQ-001'], title: 'A work', description: 'Implement A.', agent: 'backend-engineer', priority: 'high',
      depends_on: [], files_owned: ['src/a/**'], acceptance_criteria: ['It works'], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
      validation: [validation],
    }] });
    write(dir, 'chk.cjs', CHECKER);
    // The test file is committed: only the source a task changes is under its check. (Without test_glob a changed test
    // file has no test of its own, so the mapping would refuse it; that is the conservative rule.)
    write(dir, 'src/a/f.test.js', "test('f', () => {});\n");
    spawnSync('git', ['add', '-A'], { cwd: dir });
    spawnSync('git', ['commit', '-qm', 'base'], { cwd: dir });
    return dir;
  }
  const evidenceFiles = (dir) => fs.readdirSync(path.join(dir, 'engineering/.ai-eos/evidence')).filter((f) => /^EV-\d+\.json$/.test(f)).sort();
  const lastEvidence = (dir) => readJson(dir, `engineering/.ai-eos/evidence/${evidenceFiles(dir).at(-1)}`);
  const run = (dir, ...args) => aieos(dir, ['check', 'run', CHK, ...args, '--json']);
  /** Mark the task REPORTED with its files, its report captured now, and the workflow in progress. */
  function reported(dir, files) {
    const at = new Date().toISOString();
    write(dir, `engineering/.ai-eos/reports/${TASK}.json`, {
      task_id: TASK, agent: 'backend-engineer', status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: files,
      files_created: files, files_modified: [], implementation_summary: 'Implemented.', tests_executed: [{ name: 'chk', command: 'node chk.cjs', result: 'passed' }],
      evidence: [], blockers: [], risks: [], handoff: '', _captured: { at, agent_id: null, agent_type: 'ai-eos:backend-engineer' },
    });
    const file = path.join(dir, 'engineering/.ai-eos/state.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.state = 'IN_PROGRESS';
    state.tasks[TASK] = { state: 'REPORTED', updated_at: at, report_captured_at: at, history: [] };
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
  }
  const done = (dir) => aieos(dir, ['task', 'done', TASK, '--json']);

  test('runs only the test files that map to the changed files and records the mapping in the evidence', () => {
    const dir = project();
    write(dir, 'src/a/f.js', 'export const f = 1;\n');
    const r = run(dir, '--for-task', TASK);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.evidence.verdict, 'PASS');
    assert.deepEqual(r.json.tests, ['src/a/f.test.js']);
    assert.deepEqual(r.json.evidence.scope, {
      files: ['src/a/f.test.js'], coverage: 'mapped', covers: ['src/a/f.js'], mapped_by: 'convention',
    });
  });

  test('refuses with the uncovered source when a changed source has no test; nothing is run', () => {
    const dir = project();
    write(dir, 'src/a/f.js', 'export const f = 1;\n');
    write(dir, 'src/a/g.js', 'export const g = 1;\n');
    const before = evidenceFiles(dir).length;
    const r = run(dir, '--for-task', TASK);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /no test covers src\/a\/g\.js/);
    assert.match(r.stdout + r.stderr, /without --for-task/);
    assert.equal(evidenceFiles(dir).length, before, 'no evidence is recorded for a refused run');
  });

  test('--for-task and --files cannot be combined', () => {
    const dir = project();
    const r = run(dir, '--for-task', TASK, '--files', 'src/a/f.js');
    assert.equal(r.code, 2, r.stdout + r.stderr);
  });

  test('task done accepts a mapped scoped PASS whose covers include every changed file', () => {
    const dir = project();
    write(dir, 'src/a/f.js', 'export const f = 1;\n');
    assert.equal(run(dir, '--for-task', TASK).code, 0);
    reported(dir, ['src/a/f.js']);
    const r = done(dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.ok, true);
    assert.deepEqual(r.json.scoped_evidence, [lastEvidence(dir).evidence_id]);
  });

  test('task done rejects a mapped scoped PASS when a changed file of the task is not covered by it', () => {
    // The check has no paths here, so the task's reported file src/b/g.js (written before the PASS, outside what the
    // PASS was scoped to) counts as one of its changed files; the mapping does not cover it, so the PASS does not count.
    const dir = project({ paths: false });
    write(dir, 'src/a/f.js', 'export const f = 1;\n');
    write(dir, 'src/b/g.js', 'export const g = 1;\n');
    assert.equal(run(dir, '--for-task', TASK).code, 0);
    reported(dir, ['src/a/f.js', 'src/b/g.js']);
    const r = done(dir);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /scoped PASS .* does not count: its files do not cover src\/b\/g\.js/);
    assert.notEqual(readJson(dir, 'engineering/.ai-eos/state.json').tasks[TASK].state, 'VERIFIED');
  });

  test('mapped scoped evidence never stands in for the whole-tree evidence of the gates', () => {
    const dir = project();
    write(dir, 'src/a/f.js', 'export const f = 1;\n');
    assert.equal(run(dir, '--for-task', TASK).code, 0);
    assert.equal(latestForIntegration(listEvidence(dir)).get(CHK), undefined, 'the integration/gate view skips scoped runs');
  });

  test('check add takes --test-glob and --coverage-map, and rejects a coverage map without {files}', () => {
    const dir = project();
    const add = (...extra) => aieos(dir, ['check', 'add', 'CHK-NEW-UNIT', '--name', 'New unit', '--command', 'node chk.cjs', '--category', 'unit', '--scoped-command', 'node chk.cjs {files}', ...extra, '--json']);
    assert.equal(add('--coverage-map', 'node map.cjs').code, 2, 'no {files} placeholder');
    const ok = add('--test-glob', '**/*.test.js,tests/**', '--coverage-map', 'node map.cjs {files}');
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const entry = readJson(dir, 'engineering/ai-eos.config.json').checks.find((c) => c.check_id === 'CHK-NEW-UNIT');
    assert.deepEqual(entry.test_glob, ['**/*.test.js', 'tests/**']);
    assert.equal(entry.coverage_map, 'node map.cjs {files}');
  });
});
