// Rolling verification (1.6.0 P2): scoped tree fingerprints, PASS evidence taken while other tasks ran,
// concurrent FAILs that never become recovery attempts, and the strict gate / --if-stale paths.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { treeFingerprint } from '../../plugins/ai-eos/scripts/lib/fingerprint.mjs';
import { aieos, cleanup, hook, readJson, tempDir, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const CHECKER = "const fs = require('fs'); process.exit(fs.readFileSync(process.argv[2], 'utf8').includes('BAD') ? 1 : 0);\n";
const check = (id, file, paths) => ({ check_id: id, name: id, command: `node chk.cjs ${file}`, category: 'unit', ...(paths ? { paths } : {}) });
const task = (id, agent, owned, chk) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `${id} work`, description: `Implement ${id}.`, agent, priority: 'high',
  depends_on: [], files_owned: owned, acceptance_criteria: ['It works'], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
  validation: [chk],
});

/** Two independent tasks: FE-001 owns src/a/**, BE-002 owns src/b/**. */
function project({ verification, paths = false } = {}) {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', {
    schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'], ...(verification ? { verification } : {}),
  });
  write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1, plan_id: 'PLAN-001',
    tasks: [
      task('FE-001', 'frontend-engineer', ['src/a/**'], check('CHK-AA', 'src/a/x.js', paths && ['src/a/**'])),
      task('BE-002', 'backend-engineer', ['src/b/**'], check('CHK-BB', 'src/b/y.js', paths && ['src/b/**'])),
    ],
  });
  write(dir, 'chk.cjs', CHECKER);
  write(dir, 'src/a/x.js', 'export const a = 1;\n');
  write(dir, 'src/b/y.js', 'export const b = 1;\n');
  write(dir, 'README.md', '# demo\n');
  return dir;
}

function lock(dir, ...entries) {
  write(dir, 'engineering/.ai-eos/locks.json', {
    locks: entries.map(([taskId, agent, owned]) => ({
      task_id: taskId, agent, agent_type: `ai-eos:${agent}`, files_owned: owned,
      acquired_at: new Date().toISOString(), agent_id: null, bound_at: null,
    })),
  });
}
const unlock = (dir) => lock(dir);

function setTask(dir, taskId, taskState, extra = {}) {
  const file = path.join(dir, 'engineering/.ai-eos/state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.tasks[taskId] = { state: taskState, updated_at: new Date().toISOString(), history: [], ...extra };
  if (extra.workflow) state.state = extra.workflow;
  delete state.tasks[taskId].workflow;
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}

/** Mark a task REPORTED with a valid captured report (captured now, before any check run that follows). */
function reported(dir, taskId, agent, file) {
  const at = new Date(Date.now() - 1000).toISOString();
  write(dir, `engineering/.ai-eos/reports/${taskId}.json`, {
    task_id: taskId, agent, status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: [file],
    files_created: [], files_modified: [file], implementation_summary: 'Implemented the change.',
    tests_executed: [{ name: 'chk', command: `node chk.cjs ${file}`, result: 'passed' }], evidence: [], blockers: [], risks: [], handoff: '',
    _captured: { at, agent_type: `ai-eos:${agent}` },
  });
  setTask(dir, taskId, 'REPORTED', { report_captured_at: at });
}

const recoveryItems = (dir) => {
  const file = path.join(dir, 'engineering/.ai-eos/recovery.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).items : [];
};

describe('treeFingerprint exclude', () => {
  for (const git of [true, false]) {
    test(`${git ? 'git' : 'walk'}: excluded ownership leaves the hash unchanged; other files change it`, () => {
      const dir = tempDir('aieos-fp-');
      dirs.push(dir);
      if (git) spawnSync('git', ['init', '-q'], { cwd: dir });
      write(dir, 'src/a/x.js', '1');
      write(dir, 'src/b/y.js', '1');
      write(dir, 'README.md', '#');
      const full = treeFingerprint(dir);
      assert.match(full, git ? /^git2:/ : /^fs2:/);
      assert.equal(treeFingerprint(dir, {}), full, 'no exclude: identical');
      assert.equal(treeFingerprint(dir, { exclude: [] }), full, 'empty exclude: identical');
      const scoped = treeFingerprint(dir, { exclude: ['src/b/**'] });
      assert.notEqual(scoped, full);
      write(dir, 'src/b/y.js', '2');
      write(dir, 'src/b/new.js', 'new');
      assert.notEqual(treeFingerprint(dir), full, 'full fingerprint sees the excluded change');
      assert.equal(treeFingerprint(dir, { exclude: ['src/b/**'] }), scoped, 'scoped fingerprint ignores it');
      write(dir, 'README.md', '# changed');
      assert.notEqual(treeFingerprint(dir, { exclude: ['src/b/**'] }), scoped, 'a change outside the ownership counts');
      // Anchored like ownership globs: "y.js" means only a root y.js, not src/b/y.js.
      const before = treeFingerprint(dir, { exclude: ['y.js'] });
      write(dir, 'src/b/y.js', '3');
      assert.notEqual(treeFingerprint(dir, { exclude: ['y.js'] }), before);
    });
  }
});

describe('PAR-3: scoped PASS evidence for task done', () => {
  test('a PASS taken while another task held a lock is accepted while only its ownership changed', () => {
    const dir = project();
    reported(dir, 'FE-001', 'frontend-engineer', 'src/a/x.js');
    lock(dir, ['BE-002', 'backend-engineer', ['src/b/**']]);
    const r = aieos(dir, ['check', 'run', 'CHK-AA', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const e = r.json.evidence;
    assert.equal(e.verdict, 'PASS');
    assert.deepEqual(e.concurrent_tasks, ['BE-002']);
    assert.deepEqual(e.excluded_owned, ['src/b/**']);
    assert.match(e.scoped_fingerprint, /^git2:/);
    assert.equal(e.tree_fingerprint, treeFingerprint(dir), 'tree_fingerprint stays the full fingerprint');
    assert.equal(e.concurrent, undefined, 'a PASS is never labelled concurrent');

    write(dir, 'src/b/y.js', 'export const b = 2; // BE-002 still editing\n');
    const done = aieos(dir, ['task', 'done', 'FE-001', '--json']);
    assert.equal(done.code, 0, done.stdout + done.stderr);
    assert.deepEqual(done.json.concurrent_evidence, [e.evidence_id]);
    const plain = readJson(dir, 'engineering/.ai-eos/state.json').tasks['FE-001'];
    assert.equal(plain.state, 'VERIFIED');
    assert.match(JSON.stringify(plain.history), new RegExp(`${e.evidence_id} concurrent`));
  });

  test('no locks: evidence records an empty concurrent_tasks and no scoped fingerprint', () => {
    const dir = project();
    const e = aieos(dir, ['check', 'run', 'CHK-AA', '--json']).json.evidence;
    assert.deepEqual(e.concurrent_tasks, []);
    assert.equal(e.scoped_fingerprint, undefined);
    assert.equal(e.excluded_owned, undefined);
  });

  test('rejected when a file outside the excluded ownership changed', () => {
    const dir = project();
    reported(dir, 'FE-001', 'frontend-engineer', 'src/a/x.js');
    lock(dir, ['BE-002', 'backend-engineer', ['src/b/**']]);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-AA', '--json']).code, 0);
    write(dir, 'src/b/y.js', 'export const b = 2;\n');
    write(dir, 'README.md', '# changed outside any running ownership\n');
    const done = aieos(dir, ['task', 'done', 'FE-001']);
    assert.notEqual(done.code, 0);
    assert.match(done.stdout + done.stderr, /CHK-AA PASS EV-\d+ is stale/);
  });

  test('rejected when the task itself was among the running tasks (its own files were not under test)', () => {
    const dir = project();
    reported(dir, 'FE-001', 'frontend-engineer', 'src/a/x.js');
    lock(dir, ['FE-001', 'frontend-engineer', ['src/a/**']], ['BE-002', 'backend-engineer', ['src/b/**']]);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-AA', '--json']).code, 0);
    write(dir, 'src/b/y.js', 'export const b = 2;\n');
    const done = aieos(dir, ['task', 'done', 'FE-001']);
    assert.notEqual(done.code, 0);
    assert.match(done.stdout + done.stderr, /stale/);
  });

  test('verification: "wave" ignores the scoped fingerprint', () => {
    const dir = project({ verification: 'wave' });
    reported(dir, 'FE-001', 'frontend-engineer', 'src/a/x.js');
    lock(dir, ['BE-002', 'backend-engineer', ['src/b/**']]);
    const e = aieos(dir, ['check', 'run', 'CHK-AA', '--json']).json.evidence;
    assert.ok(e.scoped_fingerprint, 'still recorded');
    write(dir, 'src/b/y.js', 'export const b = 2;\n');
    const done = aieos(dir, ['task', 'done', 'FE-001']);
    assert.notEqual(done.code, 0);
    assert.match(done.stdout + done.stderr, /stale/);
  });
});

describe('PAR-4: a FAIL taken while other tasks ran', () => {
  test('is labelled concurrent, opens no recovery item and cannot be opened by hand', () => {
    const dir = project();
    setTask(dir, 'BE-002', 'REPORTED', { workflow: 'VERIFYING' });
    lock(dir, ['FE-001', 'frontend-engineer', ['src/a/**']]);
    write(dir, 'src/b/y.js', 'BAD\n');
    const r = aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
    assert.equal(r.code, 1);
    const e = r.json.evidence;
    assert.equal(e.verdict, 'FAIL');
    assert.equal(e.concurrent, true);
    assert.equal(e.attempt, null);
    assert.equal(r.json.concurrent, true);
    assert.equal(r.json.message, 'FAIL while FE-001 was running: re-run after they report (no recovery attempt counted)');
    const plain = aieos(dir, ['check', 'run', 'CHK-BB']);
    assert.match(plain.stdout, /FAIL \(concurrent\)/);
    assert.match(plain.stdout, /re-run after they report \(no recovery attempt counted\)/);
    assert.deepEqual(recoveryItems(dir), []);
    const events = fs.readFileSync(path.join(dir, 'engineering/.ai-eos/events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const ev = events.filter((x) => x.type === 'check').at(-1);
    assert.equal(ev?.concurrent, true, JSON.stringify(ev));
    assert.deepEqual(ev.concurrent_tasks, ['FE-001']);
    const open = aieos(dir, ['recovery', 'open', '--check', 'CHK-BB', '--category', 'test']);
    assert.notEqual(open.code, 0);
    assert.match(open.stdout + open.stderr, /concurrent failure opens no recovery item/);
    assert.deepEqual(recoveryItems(dir), []);
    // The Stop hook still refuses to end with it, and asks for a re-run instead of an impossible recovery open.
    const stop = hook('stop', { cwd: dir, stop_hook_active: false });
    assert.equal(stop.json?.decision, 'block', stop.stdout);
    assert.match(stop.json.reason, /CHK-BB FAILED .* while FE-001 was running; re-run it/);
  });

  test('run-many prints FAIL (concurrent) and is not ok', () => {
    const dir = project();
    lock(dir, ['FE-001', 'frontend-engineer', ['src/a/**']]);
    write(dir, 'src/b/y.js', 'BAD\n');
    const r = aieos(dir, ['check', 'run-many', 'CHK-BB']);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /✗ CHK-BB FAIL \(concurrent\)/);
    assert.match(r.stdout, /NOT ALL PASS/);
    const j = aieos(dir, ['check', 'run-many', 'CHK-BB', '--json']).json;
    assert.equal(j.ok, false);
    assert.equal(j.results[0].concurrent, true);
  });

  test('with an open item a concurrent run is never an attempt and does not disturb the unchanged-retry rule', () => {
    const dir = project();
    setTask(dir, 'BE-002', 'REPORTED', { workflow: 'VERIFYING' });
    write(dir, 'src/b/y.js', 'BAD\n');
    const first = aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
    assert.equal(first.json.evidence.concurrent, undefined, 'quiet tree: a real failure');
    assert.equal(aieos(dir, ['recovery', 'open', '--check', 'CHK-BB', '--category', 'test']).code, 0);

    write(dir, 'src/b/y.js', 'BAD still\n');
    lock(dir, ['FE-001', 'frontend-engineer', ['src/a/**']]);
    const conc = aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
    assert.equal(conc.code, 1);
    assert.equal(conc.json.evidence.concurrent, true);
    assert.equal(conc.json.evidence.attempt, null);
    assert.equal(conc.json.evidence.recovery_id, 'REC-001');
    let [item] = recoveryItems(dir);
    assert.equal(item.status, 'OPEN');
    assert.equal(item.attempts.length, 0, 'no attempt counted');

    // The tree differs from the item's base, so the quiet re-run is allowed (the concurrent run consumed nothing).
    unlock(dir);
    const counted = aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
    assert.equal(counted.code, 1);
    assert.equal(counted.json.evidence.attempt, 1);
    [item] = recoveryItems(dir);
    assert.equal(item.attempts.length, 1);
    // Nothing changed since that counted attempt: refused, concurrent or not.
    lock(dir, ['FE-001', 'frontend-engineer', ['src/a/**']]);
    const refused = aieos(dir, ['check', 'run', 'CHK-BB']);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stdout + refused.stderr, /no code change since the last attempt/);
    unlock(dir);
    write(dir, 'src/b/y.js', 'export const b = 3;\n');
    const fixed = aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
    assert.equal(fixed.code, 0);
    [item] = recoveryItems(dir);
    assert.equal(item.status, 'RESOLVED');
    assert.equal(item.attempts.length, 2);
  });

  test('verification: "wave" treats a concurrent FAIL as a real failure', () => {
    const dir = project({ verification: 'wave' });
    setTask(dir, 'BE-002', 'REPORTED', { workflow: 'VERIFYING' });
    lock(dir, ['FE-001', 'frontend-engineer', ['src/a/**']]);
    write(dir, 'src/b/y.js', 'BAD\n');
    const r = aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
    assert.equal(r.code, 1);
    assert.equal(r.json.evidence.concurrent, undefined);
    assert.deepEqual(r.json.evidence.concurrent_tasks, ['FE-001']);
    assert.equal(aieos(dir, ['recovery', 'open', '--check', 'CHK-BB', '--category', 'test']).code, 0);
  });
});

describe('PAR-4b: a check with paths is concurrent only when a running task owns files under them', () => {
  const failOn = (dir, running) => {
    setTask(dir, 'BE-002', 'REPORTED', { workflow: 'VERIFYING' });
    lock(dir, ...running);
    write(dir, 'src/b/y.js', 'BAD\n');
    return aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
  };

  test('a running task that owns nothing under the check paths does not explain the failure: real, recovery can open', () => {
    const dir = project({ paths: true });
    const r = failOn(dir, [['FE-001', 'frontend-engineer', ['src/a/**']]]);
    assert.equal(r.code, 1);
    assert.equal(r.json.evidence.verdict, 'FAIL');
    assert.equal(r.json.evidence.concurrent, undefined, 'not labelled concurrent');
    assert.equal(r.json.concurrent, false);
    assert.deepEqual(r.json.evidence.concurrent_tasks, ['FE-001'], 'the running tasks are still recorded');
    assert.doesNotMatch(aieos(dir, ['check', 'run', 'CHK-BB']).stdout, /\(concurrent\)/);
    const open = aieos(dir, ['recovery', 'open', '--check', 'CHK-BB', '--category', 'test']);
    assert.equal(open.code, 0, open.stdout + open.stderr);
    assert.equal(recoveryItems(dir).length, 1);
  });

  test('a running task whose ownership overlaps the check paths keeps the concurrent label', () => {
    for (const owned of [['src/**'], ['src/b/y.js'], ['src/b/*.js'], ['**/*.js']]) {
      const dir = project({ paths: true });
      const r = failOn(dir, [['FE-001', 'frontend-engineer', ['src/a/**']], ['BE-003', 'backend-engineer', owned]]);
      assert.equal(r.json.evidence.concurrent, true, `owned ${owned.join(',')}`);
      assert.equal(r.json.evidence.attempt, null);
      assert.deepEqual(recoveryItems(dir), []);
      const open = aieos(dir, ['recovery', 'open', '--check', 'CHK-BB', '--category', 'test']);
      assert.notEqual(open.code, 0);
      assert.match(open.stdout + open.stderr, /concurrent failure opens no recovery item/);
    }
  });

  test('a check without paths keeps the old rule: any running task makes a failure concurrent', () => {
    const dir = project();
    const r = failOn(dir, [['FE-001', 'frontend-engineer', ['src/a/**']]]);
    assert.equal(r.json.evidence.concurrent, true);
  });

  test('wave mode still treats every failure as real', () => {
    const dir = project({ paths: true, verification: 'wave' });
    const r = failOn(dir, [['FE-001', 'frontend-engineer', ['src/b/**']]]);
    assert.equal(r.json.evidence.concurrent, undefined);
  });

  test('concurrentCanExplain: the pure rule', async () => {
    const { concurrentCanExplain } = await import('../../plugins/ai-eos/scripts/lib/checks.mjs');
    const snap = (...entries) => ({ tasks: entries.map((e) => e[0]), entries: entries.map(([task_id, files_owned]) => ({ task_id, files_owned })) });
    assert.equal(concurrentCanExplain({ paths: ['src/b/**'] }, snap()), false, 'nothing running');
    assert.equal(concurrentCanExplain({}, snap(['A-001', ['x/**']])), true, 'no paths: any running task');
    assert.equal(concurrentCanExplain({ paths: [] }, snap(['A-001', ['x/**']])), true, 'empty paths count as none');
    assert.equal(concurrentCanExplain({ paths: ['src/b/**'] }, snap(['A-001', ['src/a/**']])), false);
    assert.equal(concurrentCanExplain({ paths: ['src/b/**'] }, snap(['A-001', ['src/a/**']], ['A-002', ['src/b/z.js']])), true);
    assert.equal(concurrentCanExplain({ paths: ['src/**/*.ts'] }, snap(['A-001', ['src/**/*.tsx']])), false);
  });
});

describe('PAR-5: --if-stale reuse and the completion gate stay strict', () => {
  test('a scoped PASS is neither reused nor accepted by gate --complete once the excluded files changed', () => {
    const dir = project();
    lock(dir, ['BE-002', 'backend-engineer', ['src/b/**']]);
    const e = aieos(dir, ['check', 'run', 'CHK-AA', '--json']).json.evidence;
    assert.ok(e.scoped_fingerprint);
    // Unchanged tree: reuse is fine.
    assert.equal(aieos(dir, ['check', 'run', 'CHK-AA', '--if-stale', '--json']).json.reused, true);
    write(dir, 'src/b/y.js', 'export const b = 2;\n');
    unlock(dir);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-BB', '--json']).code, 0);
    setTask(dir, 'FE-001', 'VERIFIED');
    setTask(dir, 'BE-002', 'VERIFIED', { workflow: 'VERIFYING' });

    const gate = aieos(dir, ['gate', '--complete', '--json']);
    assert.notEqual(gate.code, 0);
    assert.ok(gate.json.unmet.some((u) => u.startsWith(`CHK-AA PASS ${e.evidence_id} is stale`)), gate.stdout);
    assert.notEqual(readJson(dir, 'engineering/.ai-eos/state.json').state, 'COMPLETED');

    const reuse = aieos(dir, ['check', 'run', 'CHK-AA', '--if-stale', '--json']);
    assert.equal(reuse.code, 0);
    assert.notEqual(reuse.json.reused, true, 'full fingerprint changed: re-run, not reused');
    assert.notEqual(reuse.json.evidence.evidence_id, e.evidence_id);
  });
});
