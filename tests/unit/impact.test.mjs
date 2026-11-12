// Impact-based checks (Q1): path-scoped freshness, `check affected`, scoped runs (`check run --files`).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { treeFingerprint } from '../../plugins/ai-eos/scripts/lib/fingerprint.mjs';
import { evaluateGate } from '../../plugins/ai-eos/scripts/lib/gate.mjs';
import { aieos, cleanup, readJson, tempDir, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

// Fails when any file given on the command line is missing or contains BAD; prints the files it received.
const CHECKER = [
  "const fs = require('fs');",
  'const files = process.argv.slice(2);',
  "console.log('ARGS:' + JSON.stringify(files));",
  "const ok = (f) => fs.existsSync(f) && (fs.statSync(f).isDirectory() || !fs.readFileSync(f, 'utf8').includes('BAD'));",
  'process.exit(files.every(ok) ? 0 : 1);',
  '',
].join('\n');

const task = (id, agent, owned, validation) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `${id} work`, description: `Implement ${id}.`, agent, priority: 'high',
  depends_on: [], files_owned: owned, acceptance_criteria: ['It works'], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
  validation,
});

/**
 * CHK-AA covers src/a/** (config, with a scoped_command), CHK-BB covers src/b/** (task validation), CHK-ALL declares
 * no paths. FE-001 owns src/a/**, BE-002 owns src/b/**.
 */
function project({ impact, checks } = {}) {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', {
    schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'],
    ...(impact === undefined ? {} : { impact: { enabled: impact } }),
    checks: checks || [
      { check_id: 'CHK-AA', name: 'a tests', command: 'node chk.cjs src/a/x.js src/a/x.test.js', category: 'unit', mandatory: true,
        paths: ['src/a/**'], scoped_command: 'node chk.cjs {files}' },
      { check_id: 'CHK-ALL', name: 'all tests', command: 'node chk.cjs README.md', category: 'unit', mandatory: true },
    ],
  });
  write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1, plan_id: 'PLAN-001',
    tasks: [
      task('FE-001', 'frontend-engineer', ['src/a/**'], [{ check_id: 'CHK-AA', name: 'a tests', command: 'node chk.cjs src/a/x.js src/a/x.test.js', category: 'unit' }]),
      task('BE-002', 'backend-engineer', ['src/b/**'], [{ check_id: 'CHK-BB', name: 'b tests', command: 'node chk.cjs src/b/y.js', category: 'unit', paths: ['src/b/**'] }]),
    ],
  });
  write(dir, 'chk.cjs', CHECKER);
  write(dir, 'src/a/x.js', 'export const a = 1;\n');
  write(dir, 'src/a/x.test.js', '// test a\n');
  write(dir, 'src/a/other.test.js', '// other a test\n');
  write(dir, 'src/b/y.js', 'export const b = 1;\n');
  write(dir, 'README.md', '# demo\n');
  return dir;
}

function setTask(dir, taskId, taskState, extra = {}) {
  const file = path.join(dir, 'engineering/.ai-eos/state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.tasks[taskId] = { state: taskState, updated_at: new Date().toISOString(), history: [], ...extra };
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}

function reported(dir, taskId, agent, files) {
  const at = new Date(Date.now() - 1000).toISOString();
  write(dir, `engineering/.ai-eos/reports/${taskId}.json`, {
    task_id: taskId, agent, status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: files,
    files_created: [], files_modified: files, implementation_summary: 'Implemented the change.',
    tests_executed: [{ name: 'chk', command: 'node chk.cjs', result: 'passed' }], evidence: [], blockers: [], risks: [], handoff: '',
    _captured: { at, agent_type: `ai-eos:${agent}` },
  });
  setTask(dir, taskId, 'REPORTED', { report_captured_at: at });
}

const setConfig = (dir, mutate) => {
  const file = path.join(dir, 'engineering/ai-eos.config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  mutate(config);
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
};

describe('IMP-1: treeFingerprint include', () => {
  for (const git of [true, false]) {
    test(`${git ? 'git' : 'walk'}: only files under the included globs count`, () => {
      const dir = tempDir('aieos-imp-fp-');
      dirs.push(dir);
      if (git) {
        spawnSync('git', ['init', '-q'], { cwd: dir });
        spawnSync('git', ['config', 'user.name', 'T'], { cwd: dir });
        spawnSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
      }
      write(dir, 'src/a/x.js', '1');
      write(dir, 'src/b/y.js', '1');
      write(dir, 'README.md', '#');
      const full = treeFingerprint(dir);
      assert.equal(treeFingerprint(dir, { include: [] }), full, 'empty include: identical to the full fingerprint');
      assert.equal(treeFingerprint(dir, { include: [], exclude: [] }), full);
      const a = treeFingerprint(dir, { include: ['src/a/**'] });
      assert.notEqual(a, full);
      write(dir, 'src/b/y.js', '2');
      write(dir, 'README.md', '# changed');
      assert.notEqual(treeFingerprint(dir), full);
      assert.equal(treeFingerprint(dir, { include: ['src/a/**'] }), a, 'changes outside the paths do not count');
      if (git) {
        spawnSync('git', ['add', '-A'], { cwd: dir });
        spawnSync('git', ['commit', '-qm', 'c'], { cwd: dir });
        assert.equal(treeFingerprint(dir, { include: ['src/a/**'] }), a, 'a commit does not change a paths fingerprint');
      }
      write(dir, 'src/a/new.js', 'new');
      const added = treeFingerprint(dir, { include: ['src/a/**'] });
      assert.notEqual(added, a, 'a new file under the paths counts');
      fs.unlinkSync(path.join(dir, 'src/a/new.js'));
      assert.equal(treeFingerprint(dir, { include: ['src/a/**'] }), a, 'removing it restores the fingerprint');
      write(dir, 'src/a/x.js', '2');
      assert.notEqual(treeFingerprint(dir, { include: ['src/a/**'] }), a, 'an edit under the paths counts');
      // include and exclude combine
      assert.equal(treeFingerprint(dir, { include: ['src/**'], exclude: ['src/a/**'] }) !== null, true);
    });
  }
});

describe('IMP-2: path-scoped freshness', () => {
  test('a PASS stays reusable while only files outside its paths change; strict without paths or with impact off', () => {
    const dir = project();
    const r = aieos(dir, ['check', 'run', 'CHK-AA', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const e = r.json.evidence;
    assert.deepEqual(e.paths, ['src/a/**']);
    assert.match(e.paths_fingerprint, /^git2-paths:/);
    assert.equal(e.scope, undefined);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-ALL']).code, 0);

    write(dir, 'src/b/y.js', 'export const b = 2;\n');
    const reuse = aieos(dir, ['check', 'run', 'CHK-AA', '--if-stale', '--json']);
    assert.equal(reuse.json.reused, true, reuse.stdout);
    assert.equal(reuse.json.fresh_by, 'paths');
    assert.equal(reuse.json.evidence.evidence_id, e.evidence_id);
    const strict = aieos(dir, ['check', 'run', 'CHK-ALL', '--if-stale', '--json']);
    assert.ok(!strict.json.reused, 'a check without paths keeps the full-tree rule');

    // The gate accepts only whole-tree freshness: the path-fresh PASS does not count there (CHK-ALL was re-run in full).
    const gate = evaluateGate(dir);
    assert.ok(gate.unmet.some((u) => /CHK-AA PASS EV-\d+ is stale.*re-run it/.test(u)), gate.unmet.join('\n'));
    assert.ok(!gate.unmet.some((u) => /CHK-ALL/.test(u)), gate.unmet.join('\n'));

    // impact.enabled false restores strict full-tree freshness everywhere.
    setConfig(dir, (c) => { c.impact = { enabled: false }; });
    assert.ok(!aieos(dir, ['check', 'run', 'CHK-AA', '--if-stale', '--json']).json.reused);
  });

  test('a change under the paths, or a changed paths declaration, makes it stale', () => {
    const dir = project();
    assert.equal(aieos(dir, ['check', 'run', 'CHK-AA']).code, 0);
    write(dir, 'src/a/x.js', 'export const a = 2;\n');
    assert.match(evaluateGate(dir).unmet.join('\n'), /CHK-AA PASS EV-\d+ is stale/);
    const rerun = aieos(dir, ['check', 'run', 'CHK-AA', '--if-stale', '--json']);
    assert.ok(!rerun.json.reused);
    write(dir, 'README.md', '# elsewhere\n');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-AA', '--if-stale', '--json']).json.reused, true);
    setConfig(dir, (c) => { c.checks[0].paths = ['src/a/**', 'lib/**']; });
    assert.ok(!aieos(dir, ['check', 'run', 'CHK-AA', '--if-stale', '--json']).json.reused, 'paths declaration changed');
  });

  test('task done accepts a PASS fresh by its paths; catalog merges paths from config and tasks', () => {
    const dir = project();
    reported(dir, 'BE-002', 'backend-engineer', ['src/b/y.js']);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-BB']).code, 0);
    write(dir, 'src/a/x.js', 'export const a = 3;\n');
    const done = aieos(dir, ['task', 'done', 'BE-002', '--json']);
    assert.equal(done.code, 0, done.stdout + done.stderr);
    assert.equal(done.json.paths_evidence.length, 1);
    const list = aieos(dir, ['check', 'list', '--json']).json.checks;
    const aa = list.find((c) => c.check_id === 'CHK-AA');
    assert.deepEqual(aa.paths, ['src/a/**']);
    assert.equal(aa.scoped_command, 'node chk.cjs {files}');
    assert.deepEqual(list.find((c) => c.check_id === 'CHK-BB').paths, ['src/b/**']);
    assert.equal(list.find((c) => c.check_id === 'CHK-ALL').paths, undefined);
  });
});

describe('IMP-3: check affected', () => {
  test('--files, --task and --since-pass', () => {
    const dir = project();
    let r = aieos(dir, ['check', 'affected', '--files', 'src/b/y.js', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.affected, ['CHK-ALL', 'CHK-BB']);
    assert.deepEqual(r.json.unaffected, [{ check_id: 'CHK-AA', reusable_evidence: null }]);
    assert.deepEqual(r.json.changed_files, ['src/b/y.js']);

    const e = aieos(dir, ['check', 'run', 'CHK-AA', '--json']).json.evidence;
    r = aieos(dir, ['check', 'affected', '--files', 'README.md', '--json']);
    assert.deepEqual(r.json.affected, ['CHK-ALL']);
    assert.deepEqual(r.json.unaffected, [
      { check_id: 'CHK-AA', reusable_evidence: e.evidence_id },
      { check_id: 'CHK-BB', reusable_evidence: null },
    ]);

    reported(dir, 'BE-002', 'backend-engineer', ['src/b/y.js']);
    r = aieos(dir, ['check', 'affected', '--task', 'BE-002', '--json']);
    assert.deepEqual(r.json.changed_files, ['src/b/y.js']);
    assert.deepEqual(r.json.affected, ['CHK-ALL', 'CHK-BB']);

    write(dir, 'src/b/y.js', 'export const b = 9;\n');
    r = aieos(dir, ['check', 'affected', '--since-pass', '--json']);
    assert.ok(r.json, r.stdout + r.stderr);
    assert.deepEqual(r.json.affected, ['CHK-ALL', 'CHK-BB']);
    assert.deepEqual(r.json.unaffected, [{ check_id: 'CHK-AA', reusable_evidence: e.evidence_id }]);

    const plain = aieos(dir, ['check', 'affected', '--files', 'src/a/x.js']);
    assert.match(plain.stdout, /Affected \(2\): CHK-AA CHK-ALL/);
  });
});

describe('IMP-4: scoped runs', () => {
  test('--files substitutes quoted files; task done accepts covering scoped evidence; integration never does', () => {
    const dir = project();
    write(dir, 'src/a/with space.test.js', '// spaced\n');
    reported(dir, 'FE-001', 'frontend-engineer', ['src/a/x.js', 'src/a/x.test.js']);

    // Not covering src/a/x.js: refused by task done.
    let r = aieos(dir, ['check', 'run', 'CHK-AA', '--files', 'src/a/x.test.js,src/a/with space.test.js', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.scoped, true);
    assert.deepEqual(r.json.evidence.scope, { files: ['src/a/x.test.js', 'src/a/with space.test.js'] });
    assert.equal(r.json.evidence.command, 'node chk.cjs "src/a/x.test.js" "src/a/with space.test.js"');
    const log = fs.readFileSync(path.join(dir, r.json.evidence.log_path), 'utf8');
    assert.match(log, /ARGS:\["src\/a\/x\.test\.js","src\/a\/with space\.test\.js"\]/);
    let done = aieos(dir, ['task', 'done', 'FE-001']);
    assert.notEqual(done.code, 0);
    assert.match(done.stdout + done.stderr, /scoped PASS EV-\d+ does not count: its files do not cover .*src\/a\/x\.js/);

    // Covering every changed file under the check's paths (a directory covers the files below it).
    r = aieos(dir, ['check', 'run', 'CHK-AA', '--files', './src/a', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const scoped = r.json.evidence;
    assert.deepEqual(scoped.scope.files, ['src/a']);
    done = aieos(dir, ['task', 'done', 'FE-001', '--json']);
    assert.equal(done.code, 0, done.stdout + done.stderr);
    assert.deepEqual(done.json.scoped_evidence, [scoped.evidence_id]);
    assert.match(JSON.stringify(readJson(dir, 'engineering/.ai-eos/state.json').tasks['FE-001'].history), / scoped/);

    // --if-stale and the gate never accept scoped evidence.
    assert.match(evaluateGate(dir).unmet.join('\n'), /CHK-AA \(a tests\) has never run/);
    const reuse = aieos(dir, ['check', 'run', 'CHK-AA', '--if-stale', '--json']);
    assert.ok(!reuse.json.reused);
    assert.equal(reuse.json.evidence.scope, undefined, 'a full run');
  });

  test('a scoped FAIL is the verdict integration sees; refusals', () => {
    const dir = project();
    assert.equal(aieos(dir, ['check', 'run', 'CHK-AA']).code, 0);
    write(dir, 'src/a/other.test.js', 'BAD\n');
    const fail = aieos(dir, ['check', 'run', 'CHK-AA', '--files', 'src/a/other.test.js', '--json']);
    assert.equal(fail.code, 1);
    assert.equal(fail.json.evidence.verdict, 'FAIL');
    assert.match(evaluateGate(dir).unmet.join('\n'), /CHK-AA latest verdict is FAIL/);

    const noScoped = aieos(dir, ['check', 'run', 'CHK-ALL', '--files', 'README.md']);
    assert.notEqual(noScoped.code, 0);
    assert.match(noScoped.stdout + noScoped.stderr, /no scoped_command/);
    for (const bad of ['../outside.js', '/etc/passwd', 'src/a/$(touch pwned).js', 'src/a/x".js', 'src/a/%PATH%.js', '-rf']) {
      const r = aieos(dir, ['check', 'run', 'CHK-AA', `--files=${bad}`]);
      assert.notEqual(r.code, 0, bad);
      assert.match(r.stdout + r.stderr, /--files: /, bad);
    }
    assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
  });

  test('impact disabled: scoped evidence does not count for task done', () => {
    const dir = project({ impact: false });
    reported(dir, 'FE-001', 'frontend-engineer', ['src/a/x.js']);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-AA', '--files', 'src/a', '--json']).code, 0);
    const done = aieos(dir, ['task', 'done', 'FE-001']);
    assert.notEqual(done.code, 0);
    assert.match(done.stdout + done.stderr, /impact checks are disabled/);
  });
});
