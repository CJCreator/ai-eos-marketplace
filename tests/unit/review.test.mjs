// PAR-6: incremental review. `review pending` lists VERIFIED tasks changed since their last review,
// `review mark` records the review, a later edit re-lists the task, and archive resets the record.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { evaluateCommand } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { aieos, AIEOS, cleanup, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dir = tempProject('node-web');
after(() => cleanup(dir));

const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
const task = (id, agent, owned) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: id, description: `Implement ${id}.`, agent,
  priority: 'high', depends_on: [], files_owned: owned, acceptance_criteria: ['It works'],
  validation: [{ check_id: 'CHK-NODE-UNIT', name: 'unit', command: 'npm test', category: 'unit' }], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
});
function setTasks(states) {
  const state = readJson(dir, 'engineering/.ai-eos/state.json');
  for (const [id, s] of Object.entries(states)) state.tasks[id] = { state: s, updated_at: new Date().toISOString(), history: [] };
  fs.writeFileSync(path.join(dir, 'engineering/.ai-eos/state.json'), JSON.stringify(state, null, 2));
}
const pending = () => {
  const r = aieos(dir, ['review', 'pending', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return r.json;
};

describe('review pending / mark (PAR-6)', () => {
  test('setup: a committed baseline, a plan and changes on top', () => {
    git('add', '-A');
    assert.equal(git('commit', '-q', '-m', 'baseline').status, 0);
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
      task('BE-001', 'backend-engineer', ['src/server/**']),
      task('FE-001', 'frontend-engineer', ['src/web/**']),
    ] });
    setTasks({ 'BE-001': 'VERIFIED', 'FE-001': 'IN_PROGRESS' });
    write(dir, 'src/server/app.js', `${read(dir, 'src/server/app.js')}\n// BE-001 change\n`);
    write(dir, 'src/server/extra.js', 'export const extra = 1;\n');
    write(dir, 'src/web/view.js', 'export const view = 1;\n');
    write(dir, 'scripts/stray.js', 'console.log(1);\n');
  });

  test('pending lists the VERIFIED unreviewed task and unowned changes, not unverified tasks', () => {
    const p = pending();
    assert.deepEqual(p.pending.map((x) => x.task_id), ['BE-001']);
    assert.equal(p.pending[0].agent, 'backend-engineer');
    assert.deepEqual(p.pending[0].files, ['src/server/app.js', 'src/server/extra.js']);
    assert.deepEqual(p.unowned, ['scripts/stray.js']);
  });

  test('mark refuses non-VERIFIED and unknown tasks and writes nothing', () => {
    let r = aieos(dir, ['review', 'mark', 'FE-001']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /FE-001 is IN_PROGRESS/);
    r = aieos(dir, ['review', 'mark', 'BE-001', 'NOPE-1']);
    assert.equal(r.code, 1);
    assert.equal(fs.existsSync(path.join(dir, 'engineering/.ai-eos/review.json')), false);
    assert.equal(aieos(dir, ['review', 'mark']).code, 2);
  });

  test('mark clears the task from pending and records the reviewer and an event', () => {
    const r = aieos(dir, ['review', 'mark', 'BE-001', '--reviewer', 'REVIEW-001', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.marked[0].task_id, 'BE-001');
    const rec = readJson(dir, 'engineering/.ai-eos/review.json').tasks['BE-001'].code;
    assert.equal(rec.reviewer, 'REVIEW-001');
    assert.match(rec.fingerprint, /^[0-9a-f]{64}$/);
    assert.deepEqual(rec.files, ['src/server/app.js', 'src/server/extra.js']);
    assert.ok(rec.reviewed_at);
    assert.deepEqual(pending().pending, []);
    const ev = aieos(dir, ['events', 'list', '--type', 'review', '--json']);
    assert.ok(JSON.stringify(ev.json).includes('REVIEW-001'), ev.stdout);
    const s = aieos(dir, ['review', 'status', '--json']).json;
    assert.deepEqual({ reviewed: s.reviewed, pending: s.pending, unowned: s.unowned }, { reviewed: 1, pending: 0, unowned: 1 });
  });

  test('a later edit to an owned file (or a new one) re-lists the task', () => {
    write(dir, 'src/server/extra.js', 'export const extra = 2;\n');
    let p = pending();
    assert.deepEqual(p.pending.map((x) => [x.task_id, x.reason]), [['BE-001', 'changed since review']]);
    assert.equal(aieos(dir, ['review', 'mark', 'BE-001']).code, 0);
    assert.deepEqual(pending().pending, []);
    write(dir, 'src/server/new.js', 'export const n = 1;\n');
    p = pending();
    assert.ok(p.pending[0].files.includes('src/server/new.js'));
    assert.equal(aieos(dir, ['review', 'mark', 'BE-001']).code, 0);
  });

  test('report files count as touched even outside the diff', () => {
    write(dir, 'engineering/.ai-eos/reports/FE-001.json', { task_id: 'FE-001', agent: 'frontend-engineer', status: 'COMPLETED', files_created: ['src/web/view.js'], files_modified: ['README.md'] });
    setTasks({ 'FE-001': 'VERIFIED' });
    const p = pending();
    assert.deepEqual(p.pending.map((x) => x.task_id), ['FE-001']);
    assert.deepEqual(p.pending[0].files, ['README.md', 'src/web/view.js']);
  });

  test('policy: pending/status are read-only for subagents; mark is orchestrator-only', () => {
    const ctx = (actor) => ({ actor, config: {}, aieosPath: AIEOS, root: dir, relToRoot: (p) => p, toolName: 'Bash' });
    const sub = { kind: 'aieos-readonly', agentType: 'ai-eos:code-reviewer', agent: 'code-reviewer' };
    for (const verb of ['pending', 'status']) {
      assert.equal(evaluateCommand(`node "${AIEOS}" review ${verb}`, ctx(sub)).decision, 'allow', verb);
      assert.equal(evaluateCommand(`node "${AIEOS}" review ${verb}`, ctx({ kind: 'main' })).decision, 'allow', verb);
    }
    assert.equal(evaluateCommand(`node "${AIEOS}" review mark BE-001`, ctx(sub)).decision, 'deny');
    assert.equal(evaluateCommand(`node "${AIEOS}" review mark BE-001 --reviewer REVIEW-001`, ctx({ kind: 'main' })).decision, 'allow');
    // --kind does not change who may do what.
    const secSub = { kind: 'aieos-readonly', agentType: 'ai-eos:security-engineer', agent: 'security-engineer' };
    for (const verb of ['pending', 'status']) {
      assert.equal(evaluateCommand(`node "${AIEOS}" review ${verb} --kind security`, ctx(secSub)).decision, 'allow', verb);
    }
    assert.equal(evaluateCommand(`node "${AIEOS}" review mark BE-001 --kind security`, ctx(secSub)).decision, 'deny');
    assert.equal(evaluateCommand(`node "${AIEOS}" review mark BE-001 --kind security --reviewer SEC-001`, ctx({ kind: 'main' })).decision, 'allow');
  });

  test('archive resets review.json and keeps it in the archive', () => {
    assert.ok(fs.existsSync(path.join(dir, 'engineering/.ai-eos/review.json')));
    const r = aieos(dir, ['archive', '--force', '--reason', 'test', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'engineering/.ai-eos/review.json')), false);
    assert.ok(fs.existsSync(path.join(dir, r.json.archive_dir, '.ai-eos', 'review.json')));
  });
});

describe('review --kind code|security (PAR-13)', () => {
  const d2 = tempProject('node-web');
  after(() => cleanup(d2));
  const g = (...a) => spawnSync('git', a, { cwd: d2, encoding: 'utf8' });
  const pend = (kind) => {
    const r = aieos(d2, ['review', 'pending', '--json', ...(kind ? ['--kind', kind] : [])]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    return r.json;
  };
  const reviewFile = path.join(d2, 'engineering/.ai-eos/review.json');

  test('setup', () => {
    g('add', '-A');
    assert.equal(g('commit', '-q', '-m', 'baseline').status, 0);
    write(d2, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [task('BE-001', 'backend-engineer', ['src/server/**'])] });
    const state = readJson(d2, 'engineering/.ai-eos/state.json');
    state.tasks['BE-001'] = { state: 'VERIFIED', updated_at: new Date().toISOString(), history: [] };
    fs.writeFileSync(path.join(d2, 'engineering/.ai-eos/state.json'), JSON.stringify(state, null, 2));
    write(d2, 'src/server/extra.js', 'export const extra = 1;\n');
  });

  test('both kinds start pending; outputs carry kind; unknown kind is a usage error', () => {
    const c = pend();
    assert.equal(c.kind, 'code');
    assert.deepEqual(c.pending.map((x) => x.task_id), ['BE-001']);
    const s = pend('security');
    assert.equal(s.kind, 'security');
    assert.deepEqual(s.pending.map((x) => x.task_id), ['BE-001']);
    for (const sub of [['pending'], ['status'], ['mark', 'BE-001']]) {
      const r = aieos(d2, ['review', ...sub, '--kind', 'style']);
      assert.equal(r.code, 2, `${sub}: ${r.stdout}${r.stderr}`);
    }
    assert.equal(fs.existsSync(reviewFile), false);
  });

  test('marking code leaves security pending, and vice versa; the event records the kind', () => {
    let r = aieos(d2, ['review', 'mark', 'BE-001', '--reviewer', 'REVIEW-001', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.kind, 'code');
    assert.deepEqual(pend('code').pending, []);
    assert.deepEqual(pend('security').pending.map((x) => x.task_id), ['BE-001']);
    const st = aieos(d2, ['review', 'status', '--kind', 'security', '--json']).json;
    assert.deepEqual({ kind: st.kind, pending: st.pending, reviewed: st.reviewed }, { kind: 'security', pending: 1, reviewed: 0 });

    r = aieos(d2, ['review', 'mark', 'BE-001', '--kind', 'security', '--reviewer', 'SEC-001', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.kind, 'security');
    assert.deepEqual(pend('security').pending, []);
    const rec = readJson(d2, 'engineering/.ai-eos/review.json').tasks['BE-001'];
    assert.equal(rec.code.reviewer, 'REVIEW-001');
    assert.equal(rec.security.reviewer, 'SEC-001');
    assert.equal(rec.fingerprint, undefined);

    const ev = aieos(d2, ['events', 'list', '--type', 'review', '--json']);
    const text = JSON.stringify(ev.json);
    assert.match(text, /"kind":"code"/, ev.stdout);
    assert.match(text, /"kind":"security"/, ev.stdout);

    // An edit re-lists the task for both kinds.
    write(d2, 'src/server/extra.js', 'export const extra = 2;\n');
    assert.deepEqual(pend('code').pending.map((x) => x.reason), ['changed since review']);
    assert.deepEqual(pend('security').pending.map((x) => x.reason), ['changed since review']);
  });

  test('a legacy flat review.json reads as code and is upgraded on the next mark', () => {
    assert.equal(aieos(d2, ['review', 'mark', 'BE-001']).code, 0);
    const legacy = readJson(d2, 'engineering/.ai-eos/review.json').tasks['BE-001'].code;
    fs.writeFileSync(reviewFile, JSON.stringify({ tasks: { 'BE-001': legacy } }, null, 2));
    assert.deepEqual(pend().pending, []);
    assert.deepEqual(pend('security').pending.map((x) => [x.task_id, x.reason]), [['BE-001', 'never reviewed']]);
    assert.equal(aieos(d2, ['review', 'mark', 'BE-001', '--kind', 'security']).code, 0);
    const rec = readJson(d2, 'engineering/.ai-eos/review.json').tasks['BE-001'];
    assert.equal(rec.code.fingerprint, legacy.fingerprint);
    assert.ok(rec.security.fingerprint);
    assert.equal(rec.fingerprint, undefined);
    assert.deepEqual(pend('code').pending, []);
    assert.deepEqual(pend('security').pending, []);
  });
});
