// WP3: risk-tiered review. Review sizing on the pending scope (not the whole branch), security review only when
// needed, the pending-review cadence and slices. Pure functions first, then the CLI on a throwaway git project.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { DEFAULT_MIN_PENDING, reviewMinPending, securityReviewNeeded, securityRisk, sliceScope } from '../../plugins/ai-eos/scripts/lib/review.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

// ---------------------------------------------------------------------------------------------------
// Pure: security review needed?

describe('securityRisk: when is a security review needed', () => {
  const t = (id, permission_level) => ({ task_id: id, ...(permission_level ? { permission_level } : {}) });

  test('nothing sensitive, no P2 task, not regulated: not needed, with a reason', () => {
    const r = securityRisk({ tasks: [t('BE-001')], files: ['src/server/app.js', 'test/app.test.js'] });
    assert.equal(r.needed, false);
    assert.match(r.reason, /low risk/);
    assert.deepEqual(r.reasons, []);
    assert.deepEqual(r.sensitive, []);
    assert.equal(securityRisk({ tasks: [], files: [] }).needed, false, 'an empty scope needs nothing');
  });

  test('a sensitive path in the scope needs it (auth, migrations, manifests, CI)', () => {
    for (const f of ['src/auth/login.js', 'db/migrations/001.sql', 'package.json', '.github/workflows/ci.yml', 'Dockerfile']) {
      const r = securityRisk({ tasks: [t('BE-001')], files: ['src/server/app.js', f] });
      assert.equal(r.needed, true, f);
      assert.deepEqual(r.sensitive, [f], f);
      assert.match(r.reason, /sensitive/);
    }
  });

  test('a P2 task in scope needs it even when its files look harmless', () => {
    const r = securityRisk({ tasks: [t('BE-001'), t('PAY-001', 'P2')], files: ['src/billing/charge.js'] });
    assert.equal(r.needed, true);
    assert.deepEqual(r.p2_tasks, ['PAY-001']);
    assert.match(r.reason, /P2 task\(s\): PAY-001/);
    assert.equal(securityRisk({ tasks: [t('BE-001', 'P1')], files: ['src/server/app.js'] }).needed, false, 'P1 is not P2');
  });

  test('a regulated project always needs it', () => {
    const r = securityRisk({ tasks: [t('BE-001')], files: ['src/server/app.js'] }, { regulated: true });
    assert.equal(r.needed, true);
    assert.equal(r.regulated, true);
    assert.match(r.reason, /regulated/);
  });

  test('project-defined sensitive paths count', () => {
    assert.equal(securityRisk({ tasks: [], files: ['src/payments/charge.js'] }).needed, false);
    assert.equal(securityRisk({ tasks: [], files: ['src/payments/charge.js'] }, { extra: ['src/payments/**'] }).needed, true);
  });

  test('reasons accumulate', () => {
    const r = securityRisk({ tasks: [t('A-1', 'P2')], files: ['src/auth/x.js'] }, { regulated: true });
    assert.equal(r.reasons.length, 3);
  });
});

describe('reviewMinPending', () => {
  test('defaults to 8; a positive integer overrides; anything else falls back', () => {
    assert.equal(DEFAULT_MIN_PENDING, 8);
    assert.equal(reviewMinPending({}), 8);
    assert.equal(reviewMinPending(undefined), 8);
    assert.equal(reviewMinPending({ review: { min_pending: 3 } }), 3);
    for (const bad of [0, -1, 2.5, '4', null]) assert.equal(reviewMinPending({ review: { min_pending: bad } }), 8, String(bad));
  });
});

// ---------------------------------------------------------------------------------------------------
// Pure: slices

/** A scope from [id, lines, extra] rows; every task owns and touches `src/<id>/f.js`. */
function scopeOf(rows, { unowned = [], unownedLines = 0 } = {}) {
  const per_file = {};
  const tasks = rows.map(([id, lines, extra = {}]) => {
    const files = extra.files || [`src/${id}/f.js`];
    for (const f of files) per_file[f] = (per_file[f] || 0) + (extra.files ? Math.round(lines / files.length) : lines);
    return { task_id: id, files, lines, sensitive: [], depends_on: [], files_owned: [`src/${id}/**`], ...extra };
  });
  for (const f of unowned) per_file[f] = unownedLines;
  return { tasks, unowned, per_file, sensitive: [], files: Object.keys(per_file), lines: Object.values(per_file).reduce((a, b) => a + b, 0) };
}
const ids = (slices) => slices.flatMap((s) => s.task_ids);

describe('sliceScope: pending tasks into balanced slices', () => {
  test('N = 1 is one slice holding the whole scope, in plan order', () => {
    const scope = scopeOf([['T-1', 40], ['T-2', 10], ['T-3', 70]]);
    const [only, ...more] = sliceScope(scope, 1);
    assert.equal(more.length, 0);
    assert.deepEqual(only.task_ids, ['T-1', 'T-2', 'T-3']);
    assert.equal(only.index, 1);
    assert.equal(only.lines, 120);
    assert.deepEqual(only.files, ['src/T-1/f.js', 'src/T-2/f.js', 'src/T-3/f.js']);
    assert.deepEqual(sliceScope(scope), sliceScope(scope, 1), 'the default is 1');
    assert.deepEqual(sliceScope(scope, 'nonsense'), sliceScope(scope, 1));
  });

  test('an empty scope has no slice', () => {
    assert.deepEqual(sliceScope(scopeOf([]), 3), []);
  });

  test('balanced by changed lines (greedy, largest first)', () => {
    const scope = scopeOf([['T-1', 100], ['T-2', 90], ['T-3', 20], ['T-4', 15], ['T-5', 10]]);
    const slices = sliceScope(scope, 2);
    assert.equal(slices.length, 2);
    assert.deepEqual(slices.map((s) => s.index), [1, 2]);
    assert.deepEqual(ids(slices).sort(), ['T-1', 'T-2', 'T-3', 'T-4', 'T-5']);
    const lines = slices.map((s) => s.lines).sort((a, b) => a - b);
    assert.deepEqual(lines, [115, 120]);
    // Three slices: the two big tasks are alone.
    const three = sliceScope(scope, 3);
    assert.equal(three.length, 3);
    assert.ok(Math.max(...three.map((s) => s.lines)) <= 100);
  });

  test('every task lands in exactly one slice, for any N', () => {
    let seed = 7;
    const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let round = 0; round < 30; round++) {
      const count = 1 + rand(14);
      const rows = Array.from({ length: count }, (_, i) => [`T-${i + 1}`, rand(200)]);
      const scope = scopeOf(rows);
      for (const n of [1, 2, 3, 4, 7, 20]) {
        const slices = sliceScope(scope, n);
        assert.deepEqual(ids(slices).sort(), rows.map((r) => r[0]).sort(), `${count} tasks, N=${n}`);
        assert.ok(slices.length <= Math.min(n, count), `at most N slices (${slices.length} > ${n})`);
        assert.deepEqual(slices.map((s) => s.index), slices.map((_, i) => i + 1));
        for (const s of slices) assert.equal(s.lines, s.files.reduce((sum, f) => sum + (scope.per_file[f] || 0), 0), 'slice lines = lines of its files');
      }
    }
  });

  test('tasks sharing a touched file stay together when that is cheap', () => {
    const shared = ['src/shared/util.js'];
    const scope = scopeOf([['T-1', 50, { files: ['src/shared/util.js', 'src/T-1/f.js'] }], ['T-2', 50, { files: ['src/shared/util.js', 'src/T-2/f.js'] }], ['T-3', 50], ['T-4', 50]]);
    const slices = sliceScope(scope, 2);
    const holder = (id) => slices.find((s) => s.task_ids.includes(id)).index;
    assert.equal(holder('T-1'), holder('T-2'), `${shared} touched by both`);
    assert.notEqual(holder('T-1'), holder('T-3'));
  });

  test('a dependency keeps tasks together; overlapping ownership too', () => {
    const dep = scopeOf([['T-1', 50], ['T-2', 50, { depends_on: ['T-1'] }], ['T-3', 50], ['T-4', 50]]);
    const slices = sliceScope(dep, 2);
    const holder = (s, id) => s.find((x) => x.task_ids.includes(id)).index;
    assert.equal(holder(slices, 'T-1'), holder(slices, 'T-2'));
    const own = scopeOf([['T-1', 50, { files_owned: ['src/shared/**'] }], ['T-2', 50, { files_owned: ['src/shared/**'] }], ['T-3', 50], ['T-4', 50]]);
    const s2 = sliceScope(own, 2);
    assert.equal(holder(s2, 'T-1'), holder(s2, 'T-2'));
  });

  test('grouping that would unbalance the slices is dropped', () => {
    // T-1 and T-2 share a file but weigh 100 each next to a 10-line task: together they would make a 200-line slice.
    const scope = scopeOf([['T-1', 100, { files: ['src/shared/util.js'] }], ['T-2', 100, { files: ['src/shared/util.js'] }], ['T-3', 10]]);
    scope.per_file['src/shared/util.js'] = 200;
    const slices = sliceScope(scope, 2);
    const holder = (id) => slices.find((s) => s.task_ids.includes(id)).index;
    assert.notEqual(holder('T-1'), holder('T-2'));
    assert.deepEqual(ids(slices).sort(), ['T-1', 'T-2', 'T-3']);
  });

  test('unowned changed files are reviewed in exactly one slice', () => {
    const scope = scopeOf([['T-1', 60], ['T-2', 60], ['T-3', 60]], { unowned: ['scripts/stray.js'], unownedLines: 30 });
    for (const n of [1, 2, 3, 6]) {
      const slices = sliceScope(scope, n);
      const holders = slices.filter((s) => s.files.includes('scripts/stray.js'));
      assert.equal(holders.length, 1, `N=${n}`);
      assert.deepEqual(holders[0].unowned, ['scripts/stray.js']);
      assert.deepEqual(ids(slices).sort(), ['T-1', 'T-2', 'T-3']);
    }
    // Only unowned changes: still one slice to review them. They never get a reviewer of their own next to tasks.
    const only = sliceScope(scopeOf([], { unowned: ['a.js'], unownedLines: 5 }), 3);
    assert.equal(only.length, 1);
    assert.deepEqual(only[0].task_ids, []);
    const one = sliceScope(scopeOf([['T-1', 60]], { unowned: ['a.js'], unownedLines: 5 }), 3);
    assert.equal(one.length, 1);
    assert.deepEqual([one[0].task_ids, one[0].unowned], [['T-1'], ['a.js']]);
    for (const s of sliceScope(scopeOf([['T-1', 60], ['T-2', 60]], { unowned: ['a.js'], unownedLines: 5 }), 4)) assert.ok(s.task_ids.length >= 1, 'no slice holds only unowned files');
  });

  test('sensitive files are listed on the slice that holds them', () => {
    const scope = scopeOf([['T-1', 60, { files: ['src/auth/login.js'] }], ['T-2', 60]]);
    scope.sensitive = ['src/auth/login.js'];
    const slices = sliceScope(scope, 2);
    assert.deepEqual(slices.find((s) => s.task_ids.includes('T-1')).sensitive, ['src/auth/login.js']);
    assert.deepEqual(slices.find((s) => s.task_ids.includes('T-2')).sensitive, []);
  });
});

// ---------------------------------------------------------------------------------------------------
// CLI: review pending / mark / config models --review on a throwaway project

const task = (id, agent, owned, extra = {}) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: id, description: `Implement ${id}.`, agent,
  priority: 'high', depends_on: [], files_owned: owned, acceptance_criteria: ['It works'],
  validation: [{ check_id: 'CHK-NODE-UNIT', name: 'unit', command: 'npm test', category: 'unit' }], expected_outputs: ['code'], complexity: 'S', status: 'PENDING', ...extra,
});
const body = (n) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n');

function project() {
  const dir = tempProject('node-web');
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('add', '-A');
  assert.equal(git('commit', '-q', '-m', 'baseline').status, 0);
  return dir;
}
function plan(dir, tasks, states) {
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  const state = readJson(dir, 'engineering/.ai-eos/state.json');
  for (const [id, s] of Object.entries(states)) state.tasks[id] = { state: s, updated_at: new Date().toISOString(), history: [] };
  fs.writeFileSync(path.join(dir, 'engineering/.ai-eos/state.json'), JSON.stringify(state, null, 2));
}
const json = (dir, args) => {
  const r = aieos(dir, [...args, '--json']);
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r.json;
};

describe('config models --review --scope pending: sized on the pending scope', () => {
  const dir = project();
  after(() => cleanup(dir));

  test('setup: one small verified task, a big task still running', () => {
    plan(dir, [
      task('BE-001', 'backend-engineer', ['src/server/**']),
      task('BIG-001', 'backend-engineer', ['src/big/**']),
    ], { 'BE-001': 'VERIFIED', 'BIG-001': 'IN_PROGRESS' });
    write(dir, 'src/server/extra.js', body(20));
    write(dir, 'src/big/huge.js', body(400));
  });

  test('the branch scope (default, unchanged shape) sees everything and uses opus', () => {
    const r = json(dir, ['config', 'models', '--review']);
    assert.equal(r.scope, 'branch');
    assert.ok(r.diff.lines >= 420, JSON.stringify(r.diff));
    assert.equal(r.review_models['code-reviewer'], 'opus');
    assert.equal(r.pending_tasks, undefined);
    assert.deepEqual(Object.keys(r.diff).sort(), ['base', 'files', 'lines', 'sensitive']);
  });

  test('the pending scope measures only the verified-but-unreviewed task: small and non-sensitive -> sonnet', () => {
    const r = json(dir, ['config', 'models', '--review', '--scope', 'pending', '--kind', 'code']);
    assert.equal(r.scope, 'pending');
    assert.deepEqual(r.pending_tasks, ['BE-001']);
    assert.equal(r.diff.files, 1);
    assert.equal(r.diff.lines, 20);
    assert.deepEqual(r.diff.sensitive, []);
    assert.equal(r.review_models['code-reviewer'], 'sonnet');
    assert.equal(r.review_models['security-engineer'], 'sonnet');
    assert.equal(r.security, undefined, 'a code scope carries no security verdict');
  });

  test('without --kind the pending scope is the union of both kinds and carries the security verdict', () => {
    const r = json(dir, ['config', 'models', '--review', '--scope', 'pending']);
    assert.deepEqual(r.pending_tasks, ['BE-001']);
    assert.equal(r.security.needed, false);
    assert.match(r.security.reason, /low risk/);
  });

  test('a sensitive file in the pending scope -> opus, and the security review is needed', () => {
    write(dir, 'src/auth/login.js', body(5));
    plan(dir, [
      task('BE-001', 'backend-engineer', ['src/server/**']),
      task('BIG-001', 'backend-engineer', ['src/big/**']),
      task('AUTH-001', 'backend-engineer', ['src/auth/**']),
    ], { 'BE-001': 'VERIFIED', 'BIG-001': 'IN_PROGRESS', 'AUTH-001': 'VERIFIED' });
    const r = json(dir, ['config', 'models', '--review', '--scope', 'pending', '--kind', 'security']);
    assert.deepEqual(r.pending_tasks, ['BE-001', 'AUTH-001']);
    assert.deepEqual(r.diff.sensitive, ['src/auth/login.js']);
    assert.equal(r.review_models['security-engineer'], 'opus');
    assert.equal(r.security.needed, true);
  });

  test('a large pending scope -> opus; nothing pending -> only unowned changes are left to size', () => {
    plan(dir, [task('BIG-001', 'backend-engineer', ['src/big/**'])], { 'BIG-001': 'VERIFIED' });
    const big = json(dir, ['config', 'models', '--review', '--scope', 'pending', '--kind', 'code']);
    assert.deepEqual(big.pending_tasks, ['BIG-001']);
    assert.ok(big.diff.lines >= 400, JSON.stringify(big.diff));
    assert.equal(big.review_models['code-reviewer'], 'opus');
    assert.equal(aieos(dir, ['review', 'mark', 'BIG-001']).code, 0);
    // src/server and src/auth are no task's files in this plan: their 25 lines are unowned changes.
    const none = json(dir, ['config', 'models', '--review', '--scope', 'pending', '--kind', 'code']);
    assert.deepEqual(none.pending_tasks, []);
    assert.equal(none.diff.lines, 25);
    assert.equal(none.review_models['code-reviewer'], 'opus', 'unowned src/auth/login.js is sensitive');
  });

  test('bad --scope or --kind is a usage error', () => {
    assert.equal(aieos(dir, ['config', 'models', '--review', '--scope', 'everything']).code, 2);
    assert.equal(aieos(dir, ['config', 'models', '--review', '--scope', 'pending', '--kind', 'style']).code, 2);
  });
});

describe('review pending: security review only when needed, skip records, the final review', () => {
  const dir = project();
  after(() => cleanup(dir));

  test('setup: two low-risk verified tasks', () => {
    plan(dir, [
      task('BE-001', 'backend-engineer', ['src/server/**']),
      task('FE-001', 'frontend-engineer', ['src/web/**']),
    ], { 'BE-001': 'VERIFIED', 'FE-001': 'VERIFIED' });
    write(dir, 'src/server/extra.js', body(10));
    write(dir, 'src/web/view.js', body(10));
  });

  test('the code review is needed; the security review is not, with a reason and the mark to record it', () => {
    const c = json(dir, ['review', 'pending', '--kind', 'code']);
    assert.equal(c.needed, true);
    assert.equal(c.stage, 'incremental');
    assert.deepEqual(c.pending.map((p) => p.task_id), ['BE-001', 'FE-001'], 'the existing fields are unchanged');
    assert.equal(c.slices, undefined, 'no slices unless --slices is given');
    const s = json(dir, ['review', 'pending', '--kind', 'security']);
    assert.equal(s.needed, false);
    assert.match(s.reason, /low risk/);
    assert.equal(s.skip_reason, 'skipped-low-risk');
    assert.deepEqual(s.pending.map((p) => p.task_id), ['BE-001', 'FE-001']);
    const text = aieos(dir, ['review', 'pending', '--kind', 'security']).stdout;
    assert.match(text, /Security review not needed/);
    assert.match(text, /review mark BE-001 FE-001 --kind security --reason skipped-low-risk/);
  });

  test('mark --reason records it without a reviewer; the incremental list is then empty, the final one is not', () => {
    const m = json(dir, ['review', 'mark', 'BE-001', 'FE-001', '--kind', 'security', '--reason', 'skipped-low-risk']);
    assert.equal(m.reason, 'skipped-low-risk');
    assert.equal(m.reviewer, null);
    const rec = readJson(dir, 'engineering/.ai-eos/review.json').tasks['BE-001'].security;
    assert.equal(rec.reason, 'skipped-low-risk');
    assert.equal(rec.reviewer, null);
    assert.match(rec.fingerprint, /^[0-9a-f]{64}$/);
    // A mark without a reason keeps its old record shape.
    assert.equal(aieos(dir, ['review', 'mark', 'BE-001', '--kind', 'code', '--reviewer', 'REVIEW-001']).code, 0);
    assert.equal(readJson(dir, 'engineering/.ai-eos/review.json').tasks['BE-001'].code.reason, undefined);

    const inc = json(dir, ['review', 'pending', '--kind', 'security']);
    assert.deepEqual(inc.pending, []);
    assert.equal(inc.needed, false);
    assert.equal(inc.reason, 'nothing to review');

    const fin = json(dir, ['review', 'pending', '--kind', 'security', '--stage', 'final']);
    assert.equal(fin.stage, 'final');
    assert.deepEqual(fin.pending.map((p) => p.task_id), ['BE-001', 'FE-001']);
    assert.match(fin.pending[0].reason, /skipped-low-risk; not yet reviewed/);
    assert.equal(fin.needed, true, 'the final security review always runs');

    const st = json(dir, ['review', 'status', '--kind', 'security']);
    assert.deepEqual({ reviewed: st.reviewed, skipped: st.skipped, pending: st.pending }, { reviewed: 2, skipped: 2, pending: 0 });
    // The code kind has no skip record for FE-001 and still lists it; the final view of code is unchanged.
    assert.deepEqual(json(dir, ['review', 'pending', '--kind', 'code', '--stage', 'final']).pending.map((p) => p.task_id), ['FE-001']);
    assert.ok(JSON.stringify(json(dir, ['events', 'list', '--type', 'review'])).includes('skipped-low-risk'));
  });

  test('a real review after a skip clears it for the final review too; an edit re-lists the task', () => {
    assert.equal(aieos(dir, ['review', 'mark', 'BE-001', '--kind', 'security', '--reviewer', 'SEC-001']).code, 0);
    assert.deepEqual(json(dir, ['review', 'pending', '--kind', 'security', '--stage', 'final']).pending.map((p) => p.task_id), ['FE-001']);
    write(dir, 'src/web/view.js', body(11));
    const inc = json(dir, ['review', 'pending', '--kind', 'security']);
    assert.deepEqual(inc.pending.map((p) => [p.task_id, p.reason]), [['FE-001', 'changed since review']]);
  });

  test('mark --reason needs a value; --stage must be known', () => {
    assert.equal(aieos(dir, ['review', 'mark', 'BE-001', '--reason']).code, 2);
    assert.equal(aieos(dir, ['review', 'pending', '--stage', 'later']).code, 2);
    assert.equal(aieos(dir, ['review', 'pending', '--slices', '0']).code, 2);
    assert.equal(aieos(dir, ['review', 'pending', '--slices', 'many']).code, 2);
  });
});

describe('review pending: a sensitive path, a P2 task or a regulated project needs the security review', () => {
  test('sensitive path', () => {
    const dir = project();
    try {
      plan(dir, [task('AUTH-001', 'backend-engineer', ['src/auth/**'])], { 'AUTH-001': 'VERIFIED' });
      write(dir, 'src/auth/login.js', body(5));
      const s = json(dir, ['review', 'pending', '--kind', 'security']);
      assert.equal(s.needed, true);
      assert.deepEqual(s.risk.sensitive, ['src/auth/login.js']);
      assert.equal(s.skip_reason, undefined);
      assert.match(aieos(dir, ['review', 'pending', '--kind', 'security']).stdout, /Security review needed/);
    } finally { cleanup(dir); }
  });

  test('P2 task on harmless files', () => {
    const dir = project();
    try {
      plan(dir, [task('PAY-001', 'backend-engineer', ['src/billing/**'], { permission_level: 'P2' })], { 'PAY-001': 'VERIFIED' });
      write(dir, 'src/billing/charge.js', body(5));
      const s = json(dir, ['review', 'pending', '--kind', 'security']);
      assert.equal(s.needed, true);
      assert.deepEqual(s.risk.p2_tasks, ['PAY-001']);
      assert.deepEqual(s.risk.sensitive, []);
    } finally { cleanup(dir); }
  });

  test('regulated project', () => {
    const dir = project();
    try {
      write(dir, 'engineering/ai-eos.config.json', { ...readJson(dir, 'engineering/ai-eos.config.json'), regulated: true });
      plan(dir, [task('BE-001', 'backend-engineer', ['src/server/**'])], { 'BE-001': 'VERIFIED' });
      write(dir, 'src/server/extra.js', body(5));
      const s = json(dir, ['review', 'pending', '--kind', 'security']);
      assert.equal(s.needed, true);
      assert.equal(s.risk.regulated, true);
    } finally { cleanup(dir); }
  });

  test('an unowned sensitive change in the pending scope counts', () => {
    const dir = project();
    try {
      plan(dir, [task('BE-001', 'backend-engineer', ['src/server/**'])], { 'BE-001': 'VERIFIED' });
      write(dir, 'src/server/extra.js', body(5));
      write(dir, 'Dockerfile', 'FROM node:20\n');
      const s = json(dir, ['review', 'pending', '--kind', 'security']);
      assert.deepEqual(s.unowned, ['Dockerfile']);
      assert.equal(s.needed, true);
      assert.deepEqual(s.risk.sensitive, ['Dockerfile']);
    } finally { cleanup(dir); }
  });

  test('securityReviewNeeded reads the P2 flag from the plan and the flags from the config', () => {
    const dir = project();
    try {
      plan(dir, [
        task('PAY-001', 'backend-engineer', ['src/billing/**'], { permission_level: 'P2' }),
        task('BE-001', 'backend-engineer', ['src/server/**']),
      ], { 'PAY-001': 'VERIFIED', 'BE-001': 'VERIFIED' });
      const cfg = { regulated: false, guards: { extra_sensitive_paths: [] } };
      assert.equal(securityReviewNeeded(dir, { task_ids: ['BE-001'], files: ['src/server/a.js'] }, { config: cfg }).needed, false);
      assert.equal(securityReviewNeeded(dir, { task_ids: ['PAY-001', 'BE-001'], files: [] }, { config: cfg }).needed, true);
      assert.equal(securityReviewNeeded(dir, { task_ids: ['BE-001'], files: ['src/server/a.js'] }, { config: { ...cfg, regulated: true } }).needed, true);
      assert.equal(securityReviewNeeded(dir, { task_ids: ['BE-001'], files: ['src/server/a.js'] }, { config: { ...cfg, guards: { extra_sensitive_paths: ['src/server/**'] } } }).needed, true);
    } finally { cleanup(dir); }
  });
});

describe('review pending --slices N', () => {
  const dir = project();
  after(() => cleanup(dir));
  const sizes = { 'T-1': 100, 'T-2': 90, 'T-3': 20, 'T-4': 15, 'T-5': 10, 'T-6': 5, 'T-7': 5, 'T-8': 5 };

  test('setup: eight verified tasks of different sizes, one unowned change', () => {
    plan(dir, Object.keys(sizes).map((id) => task(id, 'backend-engineer', [`src/${id}/**`])), Object.fromEntries(Object.keys(sizes).map((id) => [id, 'VERIFIED'])));
    for (const [id, n] of Object.entries(sizes)) write(dir, `src/${id}/f.js`, body(n));
    write(dir, 'scripts/stray.js', body(10));
  });

  test('the cadence: due once min_pending (8) tasks wait', () => {
    const r = json(dir, ['review', 'pending', '--kind', 'code']);
    assert.equal(r.min_pending, 8);
    assert.equal(r.pending.length, 8);
    assert.equal(r.due, true);
    assert.equal(json(dir, ['review', 'status', '--kind', 'code']).due, true);
    assert.equal(aieos(dir, ['review', 'mark', 'T-8', 'T-7', 'T-6']).code, 0);
    const less = json(dir, ['review', 'pending', '--kind', 'code']);
    assert.equal(less.pending.length, 5);
    assert.equal(less.due, false);
    assert.equal(json(dir, ['review', 'status', '--kind', 'code']).due, false);
  });

  test('--slices 1 is the whole pending scope in one slice', () => {
    const r = json(dir, ['review', 'pending', '--kind', 'code', '--slices', '1']);
    assert.equal(r.slice_count, 1);
    const [s] = r.slices;
    assert.deepEqual(s.task_ids, r.pending.map((p) => p.task_id));
    assert.deepEqual(s.unowned, ['scripts/stray.js']);
    assert.equal(s.lines, 245, '100+90+20+15+10 + 10 unowned');
    assert.equal(r.scope.lines, 245);
    assert.equal(s.model, 'opus', 'a large scope keeps the strong reviewer');
    assert.deepEqual(r.pending.map((p) => p.task_id), json(dir, ['review', 'pending', '--kind', 'code']).pending.map((p) => p.task_id), 'the pending list itself does not change');
  });

  test('--slices 3 covers every pending task once; a small non-sensitive slice runs on sonnet', () => {
    const r = json(dir, ['review', 'pending', '--kind', 'code', '--slices', '3']);
    assert.equal(r.slice_count, 3);
    assert.deepEqual(r.slices.flatMap((s) => s.task_ids).sort(), ['T-1', 'T-2', 'T-3', 'T-4', 'T-5']);
    assert.equal(r.slices.filter((s) => s.unowned.length).length, 1);
    assert.equal(r.slices.reduce((n, s) => n + s.lines, 0), 245);
    for (const s of r.slices) {
      assert.equal(s.needed, true);
      assert.equal(s.model, 'sonnet', `slice ${s.index}: ${s.lines} lines`);
      assert.equal(s.review_models['code-reviewer'], 'sonnet');
    }
    assert.match(aieos(dir, ['review', 'pending', '--kind', 'code', '--slices', '3']).stdout, /Slice 1\/3: /);
  });

  test('a sensitive slice keeps opus; for the security kind each slice says whether it is needed', () => {
    write(dir, 'src/T-3/auth/login.js', body(5));
    const r = json(dir, ['review', 'pending', '--kind', 'security', '--slices', '3']);
    const withAuth = r.slices.find((s) => s.task_ids.includes('T-3'));
    assert.deepEqual(withAuth.sensitive, ['src/T-3/auth/login.js']);
    assert.equal(withAuth.model, 'opus');
    assert.equal(withAuth.needed, true);
    const others = r.slices.filter((s) => s !== withAuth);
    assert.ok(others.length >= 1);
    for (const s of others) {
      assert.equal(s.needed, false, `slice ${s.index}`);
      assert.match(s.needed_reason, /low risk/);
      assert.equal(s.model, 'sonnet');
    }
    assert.equal(r.needed, true, 'the scope as a whole needs it');
    // The final stage needs every slice.
    const fin = json(dir, ['review', 'pending', '--kind', 'security', '--stage', 'final', '--slices', '3']);
    assert.ok(fin.slices.every((s) => s.needed === true));
  });
});
