// Second-round ledger rules: wildcards, lock file, one role per agent, shared-mode strictness,
// the git merge flow, the final check, relaunch and model changes, handle / limits / amend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runCli, planFromInput, gateDecision, load, save, nextActions, hasWildcard, computeWaves, MERGE_TURN_MARK, lockWaitMs,
} from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';

delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const fixtureText = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const A = 'email-format', B = 'webhook-dispatch', C = 'docs-page';

function tmp(t, { git = false, plan = 'plan-sample.json' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (git) fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'plan.json'), fixtureText(plan));
  return dir;
}
const cli = (dir, ...argv) => runCli(argv, dir);
const ok = (r) => { assert.equal(r.code, 0, r.out); return r.out; };
const refused = (r, re) => { assert.equal(r.code, 1, `expected a refusal, got code ${r.code}: ${r.out}`); if (re) assert.match(r.out, re); return r.out; };
const init = (dir, ...extra) => ok(cli(dir, 'init', '--plan', path.join(dir, 'plan.json'), ...extra));
const snap = (dir) => JSON.parse(ok(cli(dir, 'status', '--json')));
const itemOf = (dir, id) => snap(dir).items.find((i) => i.id === id);
const build = (dir, id, agent) => { ok(cli(dir, 'start', id, '--agent', agent)); ok(cli(dir, 'built', id, '--report', 'implemented and self-tested', '--branch', `swarm/${id}`)); };
const check = (dir, id, verifier, pass = true) => {
  ok(cli(dir, 'review', id, '--agent', verifier));
  ok(cli(dir, 'verdict', id, pass ? '--pass' : '--fail', '--command', 'npm test', '--output', pass ? '12 passed, 0 failed' : '1 failed: expected 2 got 3'));
};
const verifyAll = (dir) => { [A, B, C].forEach((id, n) => { build(dir, id, `w${n + 1}`); check(dir, id, 'v1'); }); };
const markTurnEnded = (dir) => fs.writeFileSync(path.join(dir, '.swarm', MERGE_TURN_MARK), new Date().toISOString());
const mergeAll = (dir, ids = [A, B, C]) => {
  ok(cli(dir, 'ask-merge', '--question', 'Merge all three branches?'));
  markTurnEnded(dir);
  ok(cli(dir, 'approve-merge', '--words', 'yes, merge'));
  ids.forEach((id) => ok(cli(dir, 'merged', id)));
};
const runFinal = (dir, pass = true, verifier = 'v1') => {
  ok(cli(dir, 'final', '--start', '--agent', verifier));
  ok(cli(dir, 'final', pass ? '--pass' : '--fail', '--command', 'npm run build', '--output', pass ? 'build ok, 12 passed' : '2 failed'));
};
const readyToFinish = (dir, git) => { verifyAll(dir); if (git) mergeAll(dir); runFinal(dir); };

const gateLedger = (mode = 'git') => planFromInput(JSON.parse(fixtureText('plan-sample.json')), { mode });
const setStates = (L, ...states) => states.forEach((s, n) => { L.items[n].state = s; });
const actionNames = (L) => nextActions(L).map((a) => a.do);
const planNoFinal = () => { const p = JSON.parse(fixtureText('plan-sample.json')); delete p.final_check; return p; };

// ------------------------------------------------------------------ wildcards, new fields

test('hasWildcard: patterns are wildcards, folder forms are not', () => {
  for (const bad of ['*.md', 'src/*.js', 'src/**/*.test.js', 'docs/?.md', 'src/[ab].ts', 'src/{a,b}.ts']) {
    assert.equal(hasWildcard(bad), true, bad);
  }
  for (const good of ['src/', 'src/*', 'src/**', 'src\\**', 'src/email/format.ts', '.', './src/']) {
    assert.equal(hasWildcard(good), false, good);
  }
});

test('wildcard files are refused at init; folder forms pass', (t) => {
  for (const bad of ['*.md', 'src/*.js', 'src/**/*.test.js']) {
    const dir = tmp(t);
    const p = JSON.parse(fixtureText('plan-sample.json'));
    p.items[0].files = [bad];
    fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(p));
    refused(cli(dir, 'init', '--plan', path.join(dir, 'plan.json')), /wildcard/);
    assert.ok(!fs.existsSync(path.join(dir, '.swarm', 'ledger.json')), `${bad}: no ledger written`);
  }
  const dir = tmp(t);
  const p = JSON.parse(fixtureText('plan-sample.json'));
  p.items[0].files = ['src/', 'docs/*', 'lib/**'];
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(p));
  ok(cli(dir, 'init', '--plan', path.join(dir, 'plan.json')));
});

test('computeWaves is exported and honours file overlap and needs', () => {
  const items = [
    { id: 'a', files: ['src'], needs: [] },
    { id: 'b', files: ['src/x.ts'], needs: [] },
    { id: 'c', files: ['docs/c.md'], needs: ['b'] },
    { id: 'd', files: ['other'], needs: [] },
  ];
  const { after, wave } = computeWaves(items);
  assert.deepEqual([wave.get('a'), wave.get('b'), wave.get('c'), wave.get('d')], [1, 2, 3, 1]);
  assert.deepEqual([...after.get('b')], ['a']);
  assert.deepEqual([...after.get('c')], ['b']);
  assert.throws(() => computeWaves([{ id: 'a', files: ['x'], needs: ['b'] }, { id: 'b', files: ['y'], needs: ['a'] }]), /loop/);
});

test('new ledger fields: setup, handles, start_commit, merge.asked, final_check.agent, item needs/relaunch/merged', () => {
  const plain = planFromInput(JSON.parse(fixtureText('plan-sample.json')), { mode: 'git' });
  assert.equal(plain.run.setup, null);
  assert.deepEqual(plain.run.handles, {});
  assert.equal(plain.run.start_commit, null);
  assert.deepEqual(plain.run.merge, { asked: false, approved: false, declined: false, words: null });
  assert.equal(plain.run.final_check.agent, null);
  assert.equal(plain.run.final_check.state, 'pending');
  for (const i of plain.items) { assert.deepEqual(i.needs, []); assert.equal(i.relaunch, false); assert.equal(i.merged, false); }

  const input = JSON.parse(fixtureText('plan-overlap.json'));
  input.setup = '  npm ci  ';
  const L = planFromInput(input, { mode: 'git', startCommit: 'abc123' });
  assert.equal(L.run.setup, 'npm ci');
  assert.equal(L.run.start_commit, 'abc123');
  assert.deepEqual(L.items[2].needs, ['email-templates']);
});

test('init --start <sha> is stored and shown', (t) => {
  const dir = tmp(t, { git: true });
  init(dir, '--start', 'abc1234');
  assert.equal(snap(dir).run.start_commit, 'abc1234');
  assert.match(ok(cli(dir, 'status')), /start commit abc1234/);
});

// ------------------------------------------------------------------ lock file

test('a lock file left by a crash (60 seconds old) is ignored and removed', (t) => {
  const dir = tmp(t);
  init(dir);
  const lock = path.join(dir, '.swarm', '.lock');
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  assert.ok(!fs.existsSync(lock), 'lock is released after the command');
});

test('a normal command leaves no lock behind, and a refused one does not either', (t) => {
  const dir = tmp(t);
  init(dir);
  const lock = path.join(dir, '.swarm', '.lock');
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  assert.ok(!fs.existsSync(lock));
  refused(cli(dir, 'start', A, '--agent', 'w1'));
  assert.ok(!fs.existsSync(lock));
});

test('a fresh lock makes a changing command fail with "busy" after the configured wait; read-only commands do not wait', { timeout: 40000 }, (t) => {
  const dir = tmp(t);
  init(dir);
  const lock = path.join(dir, '.swarm', '.lock');
  fs.writeFileSync(lock, '');
  const quick = Date.now();
  ok(cli(dir, 'status'));
  ok(cli(dir, 'next'));
  assert.ok(Date.now() - quick < 3000, 'read-only commands do not take the lock');
  const savedWait = process.env.SWARM_LOCK_WAIT_MS;
  process.env.SWARM_LOCK_WAIT_MS = '300';
  let r, waited;
  try {
    const t0 = Date.now();
    r = cli(dir, 'start', A, '--agent', 'w1');
    waited = Date.now() - t0;
  } finally {
    if (savedWait === undefined) delete process.env.SWARM_LOCK_WAIT_MS;
    else process.env.SWARM_LOCK_WAIT_MS = savedWait;
  }
  refused(r, /ledger is busy/);
  assert.ok(waited >= 250 && waited < 20000, `waited ${waited} ms, configured wait 300 ms`);
  assert.ok(fs.existsSync(lock), 'someone else\'s lock is left alone');
  assert.equal(itemOf(dir, A).state, 'queued');
});

test('the lock wait is 8000 ms unless SWARM_LOCK_WAIT_MS is a positive integer', () => {
  assert.equal(lockWaitMs({}), 8000, 'unset');
  assert.equal(lockWaitMs({ SWARM_LOCK_WAIT_MS: '300' }), 300, 'valid value');
  for (const bad of ['', ' ', '0', '-5', '1.5', '12ms', 'abc', '1e3', ' 300']) {
    assert.equal(lockWaitMs({ SWARM_LOCK_WAIT_MS: bad }), 8000, `invalid ${JSON.stringify(bad)}`);
  }
});

// ------------------------------------------------------------------ one role per agent name

test('an agent name keeps one role for the whole run, in both directions', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  refused(cli(dir, 'start', B, '--agent', 'v1'), /already a verifier/);
  ok(cli(dir, 'verdict', A, '--pass', '--command', 'c', '--output', 'o'));
  build(dir, B, 'w2');
  refused(cli(dir, 'review', B, '--agent', 'w1'), /author in this run/);
});

test('the final-check agent is registered as a verifier, so an author name is refused', (t) => {
  const dir = tmp(t);
  init(dir);
  verifyAll(dir);
  refused(cli(dir, 'final', '--start', '--agent', 'w1'), /already a author/);
  assert.equal(snap(dir).run.final_check.state, 'pending');
});

// ------------------------------------------------------------------ built needs a branch in git mode

test('built: git mode needs --branch, shared mode does not; the branch is stored', (t) => {
  const g = tmp(t, { git: true });
  init(g);
  ok(cli(g, 'start', A, '--agent', 'w1'));
  refused(cli(g, 'built', A, '--report', 'done'), /--branch/);
  assert.equal(itemOf(g, A).state, 'building');
  ok(cli(g, 'built', A, '--report', 'done', '--branch', 'swarm/a', '--worktree', '/tmp/wt-a'));
  const a = itemOf(g, A);
  assert.equal(a.worker.branch, 'swarm/a');
  assert.equal(a.worker.worktree, '/tmp/wt-a');

  const s = tmp(t);
  init(s);
  ok(cli(s, 'start', A, '--agent', 'w1'));
  ok(cli(s, 'built', A, '--report', 'done'));
});

test('built resets merged to false', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  const L = load(dir);
  L.items[0].merged = true;
  save(dir, L);
  ok(cli(dir, 'built', A, '--report', 'done', '--branch', 'swarm/a'));
  assert.equal(itemOf(dir, A).merged, false);
});

// ------------------------------------------------------------------ shared mode: one agent at a time

test('shared mode: review is refused while an author is building; start is refused while a verifier is checking', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'start', B, '--agent', 'w2'));
  refused(cli(dir, 'review', A, '--agent', 'v1'), /still working/);
  assert.equal(itemOf(dir, A).state, 'built');
  ok(cli(dir, 'built', B, '--report', 'done'));
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  refused(cli(dir, 'start', C, '--agent', 'w3'), /verifier is checking/);
  assert.equal(itemOf(dir, C).state, 'queued');
  ok(cli(dir, 'verdict', A, '--pass', '--command', 'c', '--output', 'o'));
  ok(cli(dir, 'start', C, '--agent', 'w3'));
});

test('git mode is not affected by the shared-folder one-at-a-time rule', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'start', B, '--agent', 'w2'));
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  ok(cli(dir, 'start', C, '--agent', 'w3'));
});

test('nextActions in shared mode hands out at most one action and prefers verifying over starting', () => {
  const S = () => gateLedger('shared');
  assert.deepEqual(actionNames(S()), ['launch-author'], 'three launchable items, still one hand-out');
  let L = S(); setStates(L, 'built', 'queued', 'queued');
  assert.deepEqual(actionNames(L), ['launch-verifier']);
  L = S(); setStates(L, 'built', 'built', 'queued');
  const acts = nextActions(L);
  assert.equal(acts.length, 1);
  assert.deepEqual(acts[0].ids, ['email-format', 'webhook-dispatch']);
  L = S(); setStates(L, 'built', 'building', 'queued');
  assert.deepEqual(actionNames(L), [], 'nothing while anything is building');
  L = S(); setStates(L, 'verified', 'checking', 'queued');
  assert.deepEqual(actionNames(L), [], 'nothing while anything is checking');
  L = S(); setStates(L, 'rework', 'queued', 'queued'); L.items[0].author = 'w1';
  assert.deepEqual(actionNames(L), ['send-back'], 'rework is handed out before a new author');
  L = S(); setStates(L, 'verified', 'verified', 'verified'); L.run.final_check.state = 'checking';
  assert.deepEqual(actionNames(L), []);
});

test('nextActions in git mode launches every ready item up to the author limit', () => {
  const L = gateLedger('git');
  assert.deepEqual(actionNames(L), ['launch-author', 'launch-author', 'launch-author']);
  L.run.limits.max_parallel_authors = 2;
  assert.equal(nextActions(L).length, 2);
});

// ------------------------------------------------------------------ nextActions names

test('nextActions: send-back vs relaunch-author, depending on the relaunch flag', () => {
  const L = gateLedger('git');
  setStates(L, 'rework', 'building', 'building');
  L.items[0].author = 'w1';
  assert.deepEqual(actionNames(L), ['send-back']);
  L.items[0].relaunch = true;
  const a = nextActions(L)[0];
  assert.equal(a.do, 'relaunch-author');
  assert.equal(a.id, 'email-format');
});

test('nextActions through the git merge flow: ask-merge, merge, final-check, fix-final, finish', () => {
  const L = gateLedger('git');
  setStates(L, 'verified', 'verified', 'verified');
  L.items.forEach((i) => { i.worker = { branch: `swarm/${i.id}` }; });
  assert.deepEqual(actionNames(L), ['ask-merge']);
  L.run.merge.asked = true;
  assert.deepEqual(actionNames(L), ['ask-merge'], 'until approved or declined');
  L.run.merge.approved = true;
  let acts = nextActions(L);
  assert.deepEqual(acts.map((a) => a.do), ['merge']);
  assert.deepEqual(acts[0].ids, ['email-format', 'webhook-dispatch', 'docs-page']);
  assert.match(acts[0].text, /swarm\/email-format/);
  L.items[0].merged = true;
  assert.deepEqual(nextActions(L)[0].ids, ['webhook-dispatch', 'docs-page']);
  L.items.forEach((i) => { i.merged = true; });
  acts = nextActions(L);
  assert.deepEqual(acts.map((a) => a.do), ['final-check']);
  assert.match(acts[0].text, /final --start/);
  L.run.final_check.state = 'checking';
  assert.deepEqual(actionNames(L), []);
  assert.equal(gateDecision(L, 's').block, false, 'the gate lets the coordinator stop while the final check runs');
  L.run.final_check.state = 'failed';
  assert.deepEqual(actionNames(L), ['fix-final']);
  L.run.final_check.state = 'passed';
  assert.deepEqual(actionNames(L), ['finish']);
});

test('nextActions: declining the merge goes straight to finish', () => {
  const L = gateLedger('git');
  setStates(L, 'verified', 'verified', 'verified');
  L.run.merge = { asked: true, approved: false, declined: true, words: 'no' };
  L.run.final_check.state = 'skipped';
  assert.deepEqual(actionNames(L), ['finish']);
});

test('nextActions: shared mode goes to the final check with no merge step, and says "stuck" when nothing can move', () => {
  const L = gateLedger('shared');
  setStates(L, 'verified', 'verified', 'verified');
  assert.deepEqual(actionNames(L), ['final-check']);
  const M = gateLedger('shared');
  M.items[0].after = ['docs-page']; M.items[1].after = ['email-format']; M.items[2].after = ['webhook-dispatch'];
  assert.deepEqual(actionNames(M), ['stuck']);
});

// ------------------------------------------------------------------ merge flow

test('ask-merge: git mode only, needs every item verified and a question; opens the question and clears the marker', (t) => {
  const shared = tmp(t);
  init(shared);
  verifyAll(shared);
  refused(cli(shared, 'ask-merge', '--question', 'Merge?'), /shared mode/);

  const dir = tmp(t, { git: true });
  init(dir);
  build(dir, A, 'w1');
  check(dir, A, 'v1');
  refused(cli(dir, 'ask-merge', '--question', 'Merge?'), /Not every item is verified/);
  [B, C].forEach((id, n) => { build(dir, id, `w${n + 2}`); check(dir, id, 'v1'); });
  refused(cli(dir, 'ask-merge'), /--question/);
  fs.writeFileSync(path.join(dir, '.swarm', MERGE_TURN_MARK), 'stale');
  ok(cli(dir, 'ask-merge', '--question', 'Merge all three?'));
  const s = snap(dir);
  assert.equal(s.run.status, 'waiting_user');
  assert.equal(s.run.merge.asked, true);
  assert.equal(s.run.merge.approved, false);
  assert.equal(s.run.waiting.question, 'Merge all three?');
  assert.ok(!fs.existsSync(path.join(dir, '.swarm', MERGE_TURN_MARK)), 'a leftover marker is removed');
  refused(cli(dir, 'ask-merge', '--question', 'Merge?'), /waiting on the user/);
});

test('approve-merge: refused unless asked, refused in the same turn, accepted after the user has replied', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  verifyAll(dir);
  refused(cli(dir, 'approve-merge', '--words', 'yes'), /not been asked/);
  ok(cli(dir, 'ask-merge', '--question', 'Merge?'));
  refused(cli(dir, 'approve-merge', '--words', 'yes'), /after they have replied/);
  assert.equal(snap(dir).run.merge.approved, false);
  markTurnEnded(dir);
  refused(cli(dir, 'approve-merge'), /--words/);
  ok(cli(dir, 'approve-merge', '--words', 'yes, merge it'));
  const s = snap(dir);
  assert.equal(s.run.merge.approved, true);
  assert.equal(s.run.merge.words, 'yes, merge it');
  assert.equal(s.run.status, 'active');
  assert.equal(s.run.waiting, null);
});

test('decline-merge: refused unless asked; marks the final check skipped and allows finish', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  verifyAll(dir);
  refused(cli(dir, 'decline-merge', '--words', 'no'), /not been asked/);
  ok(cli(dir, 'ask-merge', '--question', 'Merge?'));
  refused(cli(dir, 'decline-merge'), /--words/);
  refused(cli(dir, 'decline-merge', '--words', 'no'), /after they have replied/);
  assert.equal(snap(dir).run.merge.declined, false, 'a decline cannot be recorded in the turn that asked');
  markTurnEnded(dir);
  ok(cli(dir, 'decline-merge', '--words', 'no thanks'));
  const s = snap(dir);
  assert.equal(s.run.merge.declined, true);
  assert.equal(s.run.status, 'active');
  assert.equal(s.run.final_check.state, 'skipped');
  ok(cli(dir, 'finish'));
  assert.equal(snap(dir).run.status, 'done');
});

test('merged <id>: needs approval first, and only works on a verified item', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  verifyAll(dir);
  refused(cli(dir, 'merged', A), /not approved/);
  ok(cli(dir, 'ask-merge', '--question', 'Merge?'));
  markTurnEnded(dir);
  ok(cli(dir, 'approve-merge', '--words', 'go'));
  ok(cli(dir, 'reopen', A, '--why', 'conflict while merging'));
  refused(cli(dir, 'merged', A), /only verified/);
  ok(cli(dir, 'merged', B));
  assert.equal(itemOf(dir, B).merged, true);
  refused(cli(dir, 'merged', 'ghost'), /No item called/);
});

test('git mode end to end: ask -> turn ends -> approve -> merged x3 -> final -> finish', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  readyToFinish(dir, true);
  const s = snap(dir);
  assert.ok(s.items.every((i) => i.merged));
  assert.equal(s.run.final_check.state, 'passed');
  ok(cli(dir, 'finish'));
  assert.equal(snap(dir).run.status, 'done');
});

// ------------------------------------------------------------------ final check

test('final --start / --pass / --fail: ordering, evidence and agent', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'final', '--start', '--agent', 'v1'), /after every item is verified/);
  verifyAll(dir);
  refused(cli(dir, 'final'), /exactly one/);
  refused(cli(dir, 'final', '--start', '--pass', '--agent', 'v1'), /exactly one/);
  refused(cli(dir, 'final', '--start'), /--agent/);
  refused(cli(dir, 'final', '--pass', '--command', 'c', '--output', 'o'), /final --start/);
  ok(cli(dir, 'final', '--start', '--agent', 'v1'));
  let fc = snap(dir).run.final_check;
  assert.equal(fc.state, 'checking');
  assert.equal(fc.agent, 'v1');
  assert.match(ok(cli(dir, 'status')), /Whole-plan check: checking.*by v1/);
  assert.deepEqual(JSON.parse(ok(cli(dir, 'next', '--json'))), [], 'nothing to hand out while it runs');
  assert.equal(gateDecision(load(dir), undefined).block, false, 'the gate allows a stop while it runs');
  refused(cli(dir, 'final', '--start', '--agent', 'v1'), /is checking/);
  refused(cli(dir, 'final', '--pass', '--fail', '--command', 'c', '--output', 'o'), /exactly one/);
  refused(cli(dir, 'final', '--pass', '--command', 'npm test'), /what the verifier saw/);
  refused(cli(dir, 'finish'), /whole-plan check is checking/);
  ok(cli(dir, 'final', '--fail', '--command', 'npm test', '--output', '2 failed'));
  fc = snap(dir).run.final_check;
  assert.equal(fc.state, 'failed');
  assert.deepEqual(JSON.parse(ok(cli(dir, 'next', '--json'))).map((a) => a.do), ['fix-final']);
  ok(cli(dir, 'final', '--start', '--agent', 'v1'));
  ok(cli(dir, 'final', '--pass', '--command', 'npm test', '--output', 'all green'));
  assert.equal(snap(dir).run.final_check.state, 'passed');
  ok(cli(dir, 'finish'));
});

test('final --skip: needs --why, and also the user\'s --words when a final check command exists', (t) => {
  const dir = tmp(t);
  init(dir);
  verifyAll(dir);
  refused(cli(dir, 'final', '--skip'), /--why/);
  refused(cli(dir, 'final', '--skip', '--why', 'not needed'), /--words/);
  assert.equal(snap(dir).run.final_check.state, 'pending');
  ok(cli(dir, 'final', '--skip', '--why', 'not needed', '--words', 'skip it please'));
  assert.equal(snap(dir).run.final_check.state, 'skipped');
  ok(cli(dir, 'finish'));
});

test('final --skip with no final check command only needs --why', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(planNoFinal()));
  init(dir);
  verifyAll(dir);
  assert.match(ok(cli(dir, 'next')), /No whole-plan check was given/);
  ok(cli(dir, 'final', '--skip', '--why', 'there is no whole-plan test'));
  assert.equal(snap(dir).run.final_check.state, 'skipped');
});

test('git mode: any final command is refused until merge is approved and every item is merged', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  verifyAll(dir);
  refused(cli(dir, 'final', '--start', '--agent', 'v1'), /ask-merge/);
  refused(cli(dir, 'final', '--skip', '--why', 'x', '--words', 'y'), /ask-merge/);
  ok(cli(dir, 'ask-merge', '--question', 'Merge?'));
  markTurnEnded(dir);
  refused(cli(dir, 'final', '--start', '--agent', 'v1'), /waiting on the user/);
  ok(cli(dir, 'approve-merge', '--words', 'yes'));
  const out = refused(cli(dir, 'final', '--start', '--agent', 'v1'), /Merge these first/);
  for (const id of [A, B, C]) assert.match(out, new RegExp(id));
  ok(cli(dir, 'merged', A));
  ok(cli(dir, 'merged', B));
  const out2 = refused(cli(dir, 'final', '--start', '--agent', 'v1'), /Merge these first/);
  assert.match(out2, new RegExp(C));
  assert.doesNotMatch(out2, new RegExp(A));
  ok(cli(dir, 'merged', C));
  ok(cli(dir, 'final', '--start', '--agent', 'v1'));
});

// ------------------------------------------------------------------ finish

test('finish: shared mode needs every item verified and the final check passed or skipped', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  check(dir, A, 'v1');
  const out = refused(cli(dir, 'finish'), /Unverified/);
  assert.match(out, new RegExp(B));
  assert.match(out, new RegExp(C));
  [B, C].forEach((id, n) => { build(dir, id, `w${n + 2}`); check(dir, id, 'v1'); });
  refused(cli(dir, 'finish'), /whole-plan check is pending/);
  runFinal(dir, false);
  refused(cli(dir, 'finish'), /whole-plan check is failed/);
  assert.equal(snap(dir).run.status, 'active');
  assert.ok(!fs.existsSync(path.join(dir, '.swarm', 'history')));
});

test('finish: git mode needs (approved and all merged) or declined', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  readyToFinish(dir, true);
  // Tamper with the ledger to reach states the commands normally prevent.
  let L = load(dir);
  L.items[0].merged = false;
  save(dir, L);
  refused(cli(dir, 'finish'), /not merged yet.*email-format/);
  L = load(dir);
  L.items[0].merged = true;
  L.run.merge = { asked: false, approved: false, declined: false, words: null };
  save(dir, L);
  refused(cli(dir, 'finish'), /not been asked about merging/);
  L = load(dir);
  L.run.merge = { asked: true, approved: false, declined: true, words: 'no' };
  save(dir, L);
  ok(cli(dir, 'finish'));
});

// ------------------------------------------------------------------ reopen

test('reopen: shared mode sends the item back and resets the final check', (t) => {
  const dir = tmp(t);
  init(dir);
  readyToFinish(dir, false);
  assert.equal(snap(dir).run.final_check.state, 'passed');
  refused(cli(dir, 'reopen', A), /--why/);
  ok(cli(dir, 'reopen', A, '--why', 'whole-plan check found a bug here'));
  const s = snap(dir);
  assert.equal(s.items.find((i) => i.id === A).state, 'rework');
  assert.equal(s.run.final_check.state, 'pending');
  assert.equal(s.run.final_check.output, null);
  refused(cli(dir, 'finish'), /Unverified/);
  refused(cli(dir, 'start', B, '--agent', 'w2'), /only queued or rework/);
});

test('reopen in git mode: merged resets, and after re-verifying the item is merged again before the final check', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  readyToFinish(dir, true);
  ok(cli(dir, 'reopen', A, '--why', 'final check found a bug'));
  assert.equal(itemOf(dir, A).merged, false);
  assert.equal(itemOf(dir, B).merged, true, 'other items stay merged');
  assert.equal(snap(dir).run.final_check.state, 'pending');
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  ok(cli(dir, 'built', A, '--report', 'fixed', '--branch', 'swarm/email-format-2'));
  check(dir, A, 'v1');
  const acts = JSON.parse(ok(cli(dir, 'next', '--json')));
  assert.deepEqual(acts.map((a) => a.do), ['merge']);
  assert.deepEqual(acts[0].ids, [A]);
  assert.match(acts[0].text, /swarm\/email-format-2/);
  ok(cli(dir, 'merged', A));
  assert.deepEqual(JSON.parse(ok(cli(dir, 'next', '--json'))).map((a) => a.do), ['final-check']);
  ok(cli(dir, 'final', '--start', '--agent', 'v1'));
  ok(cli(dir, 'final', '--pass', '--command', 'npm test', '--output', 'green'));
  ok(cli(dir, 'finish'));
});

// ------------------------------------------------------------------ fallback, requeue, wait

test('fallback for an author sets relaunch; the next start clears it; rework hands out relaunch-author', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, B, 'w1');
  check(dir, B, 'v1', false);
  ok(cli(dir, 'start', B, '--agent', 'w1'));
  ok(cli(dir, 'fallback', B, '--why', 'opus quota'));
  const b = itemOf(dir, B);
  assert.equal(b.model, 'sonnet');
  assert.equal(b.relaunch, true);
  assert.equal(b.state, 'rework');
  assert.deepEqual(JSON.parse(ok(cli(dir, 'next', '--json'))).map((a) => a.do), ['relaunch-author']);
  ok(cli(dir, 'start', B, '--agent', 'w1'));
  assert.equal(itemOf(dir, B).relaunch, false);
});

test('fallback for a verifier stores waiting.role; a model the user picks goes to the verifier', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  assert.equal(itemOf(dir, A).verifier_model, 'sonnet');
  ok(cli(dir, 'fallback', A, '--why', 'sonnet down'));
  assert.equal(itemOf(dir, A).verifier_model, 'haiku');
  assert.equal(itemOf(dir, A).relaunch, false, 'a verifier fallback does not relaunch the author');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  ok(cli(dir, 'fallback', A, '--why', 'haiku down too'));
  let a = itemOf(dir, A);
  assert.equal(a.state, 'waiting_user');
  assert.equal(a.waiting.role, 'verifier');
  assert.equal(a.waiting.was, 'built');
  ok(cli(dir, 'answer', A, '--model', 'opus'));
  a = itemOf(dir, A);
  assert.equal(a.state, 'built');
  assert.equal(a.verifier_model, 'opus');
  assert.equal(a.model, 'sonnet', 'the author model is untouched');
  assert.equal(a.relaunch, false);
  const last = a.model_history[a.model_history.length - 1];
  assert.equal(last.role, 'verifier');
  assert.equal(last.to, 'opus');
});

test('a model chosen by the user does not use up the one automatic step-down', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  ok(cli(dir, 'wait', A, '--question', 'Which model?'));
  ok(cli(dir, 'answer', A, '--model', 'opus'));
  let a = itemOf(dir, A);
  assert.equal(a.model, 'opus');
  assert.equal(a.relaunch, true, 'a new model needs a fresh agent');
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  const out = ok(cli(dir, 'fallback', A, '--why', 'opus quota'));
  assert.doesNotMatch(out, /No automatic fallback/);
  a = itemOf(dir, A);
  assert.equal(a.state, 'queued'); // no work reported yet
  assert.equal(a.model, 'sonnet');
  assert.equal(a.model_history.length, 2);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  assert.match(ok(cli(dir, 'fallback', A, '--why', 'sonnet quota')), /No automatic fallback/);
  assert.equal(itemOf(dir, A).state, 'waiting_user');
});

test('requeue from building sets relaunch', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  ok(cli(dir, 'requeue', A, '--why', 'agent died'));
  const a = itemOf(dir, A);
  assert.equal(a.state, 'queued');
  assert.equal(a.relaunch, true);
});

test('wait from building returns to rework (the author is still there), so send-back comes next', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  ok(cli(dir, 'wait', A, '--question', 'Which SMTP host?'));
  ok(cli(dir, 'answer', A, '--note', 'use smtp.example.com'));
  assert.equal(itemOf(dir, A).state, 'rework');
  const acts = JSON.parse(ok(cli(dir, 'next', '--json')));
  assert.equal(acts[0].do, 'send-back');
  assert.equal(acts[0].to, 'w1');
});

test('wait from checking returns to built', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  ok(cli(dir, 'wait', A, '--question', 'Is the sandbox key ok?'));
  assert.equal(itemOf(dir, A).waiting.was, 'built');
  ok(cli(dir, 'answer', A));
  assert.equal(itemOf(dir, A).state, 'built');
});

// ------------------------------------------------------------------ handle, limits, amend

test('handle <agent> <id>: remembers how to reach an agent, shown in status', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'handle', 'w1', 'agent-abc'), /No agent called "w1"/);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  refused(cli(dir, 'handle', 'w1'), /Usage/);
  refused(cli(dir, 'handle'), /Usage/);
  ok(cli(dir, 'handle', 'w1', 'agent-abc'));
  assert.equal(snap(dir).run.handles.w1, 'agent-abc');
  assert.match(ok(cli(dir, 'status')), /author: w1 \(id agent-abc\)/);
});

test('limits: refused without --words; sets agents and authors; rejects bad numbers', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'limits', '--max-agents', '12'), /--words/);
  assert.equal(snap(dir).run.limits.max_agents, 8);
  ok(cli(dir, 'limits', '--max-agents', '12', '--max-authors', '2', '--words', 'ok, raise it to 12'));
  const l = snap(dir).run.limits;
  assert.equal(l.max_agents, 12);
  assert.equal(l.max_parallel_authors, 2);
  refused(cli(dir, 'limits', '--max-agents', '1', '--words', 'x'), /at least 2/);
  refused(cli(dir, 'limits', '--max-authors', '0', '--words', 'x'), /at least 1/);
  refused(cli(dir, 'limits', '--max-agents', 'lots', '--words', 'x'), /whole number/);
  assert.equal(snap(dir).run.limits.max_agents, 12);
});

test('limits raised by the user let a capped run continue', (t) => {
  const dir = tmp(t, { git: true });
  init(dir, '--max-agents', '4');
  [A, B, C].forEach((id, n) => build(dir, id, `w${n + 1}`));
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  refused(cli(dir, 'review', B, '--agent', 'v2'), /Agent cap/);
  ok(cli(dir, 'limits', '--max-agents', '5', '--words', 'yes, one more'));
  ok(cli(dir, 'review', B, '--agent', 'v2'));
});

test('amend: needs the user\'s words and a changeable item', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  refused(cli(dir, 'amend', A, '--title', 'New title'), /--words/);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  refused(cli(dir, 'amend', A, '--title', 'New title', '--words', 'ok'), /building/);
  ok(cli(dir, 'built', A, '--report', 'done', '--branch', 'swarm/a'));
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  refused(cli(dir, 'amend', A, '--title', 'New title', '--words', 'ok'), /checking/);
  ok(cli(dir, 'verdict', A, '--pass', '--command', 'c', '--output', 'o'));
  refused(cli(dir, 'amend', A, '--title', 'New title', '--words', 'ok'), /verified/);
  ok(cli(dir, 'amend', B, '--title', 'Better webhook dispatcher', '--check', 'npm run t', '--words', 'ok'));
  const b = itemOf(dir, B);
  assert.equal(b.title, 'Better webhook dispatcher');
  assert.equal(b.check, 'npm run t');
  assert.equal(b.files.length, 1);
});

test('amend --files: refuses wildcards and files being built by another item; recomputes after and wave', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  refused(cli(dir, 'amend', B, '--files', '*.md', '--words', 'ok'), /Wildcard/);
  refused(cli(dir, 'amend', B, '--files', 'src/email/x.ts', '--words', 'ok'), /being built right now/);
  assert.deepEqual(itemOf(dir, B).files, ['src/webhooks/dispatch.ts']);
  refused(cli(dir, 'amend', B, '--files', ' , ', '--words', 'ok'), /comma-separated/);

  ok(cli(dir, 'amend', B, '--files', 'src/webhooks/dispatch.ts, src/webhooks/util.ts', '--words', 'also util'));
  assert.deepEqual(itemOf(dir, B).files, ['src/webhooks/dispatch.ts', 'src/webhooks/util.ts']);
  assert.equal(itemOf(dir, C).wave, 1);

  ok(cli(dir, 'amend', C, '--files', 'src/webhooks/', '--words', 'docs now live with the code'));
  const c = itemOf(dir, C);
  assert.deepEqual(c.after, [B]);
  assert.equal(c.wave, 2);
  refused(cli(dir, 'start', C, '--agent', 'w3'), /must wait for webhook-dispatch/);
  const a = itemOf(dir, A);
  assert.deepEqual(a.after, []);
  assert.equal(a.wave, 1);
});
