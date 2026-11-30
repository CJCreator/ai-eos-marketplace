import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runCli, planFromInput, gateDecision, runGate, load, save,
} from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';

// The ledger looks at these; make sure the developer's shell does not leak in.
delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const fixtureText = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const A = 'email-format', B = 'webhook-dispatch', C = 'docs-page';

// Fresh temp project per test. git:true adds an empty .git folder so init picks "git" mode.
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
const runFinal = (dir, pass = true, verifier = 'v1') => {
  ok(cli(dir, 'final', '--start', '--agent', verifier));
  ok(cli(dir, 'final', pass ? '--pass' : '--fail', '--command', 'npm run build', '--output', pass ? 'build ok, 12 passed' : '2 failed'));
};
const check = (dir, id, verifier, pass = true) => {
  ok(cli(dir, 'review', id, '--agent', verifier));
  ok(cli(dir, 'verdict', id, pass ? '--pass' : '--fail', '--command', 'npm test', '--output', pass ? '12 passed, 0 failed' : '1 failed: expected 2 got 3'));
};
const verifyAll = (dir) => { [A, B, C].forEach((id, n) => { build(dir, id, `w${n + 1}`); check(dir, id, 'v1'); }); };

// ------------------------------------------------------------------ lifecycle

test('happy path: init -> start -> built -> review -> verdict -> final -> finish, and history is written', (t) => {
  const dir = tmp(t);
  const out = init(dir);
  assert.match(out, /shared mode/);
  verifyAll(dir);
  const s = snap(dir);
  assert.ok(s.items.every((i) => i.state === 'verified'));
  assert.equal(s.items[0].verdicts[0].command, 'npm test');
  assert.match(s.items[0].verdicts[0].output, /12 passed/);
  runFinal(dir);
  assert.equal(snap(dir).run.final_check.agent, 'v1');
  ok(cli(dir, 'finish'));
  const done = snap(dir);
  assert.equal(done.run.status, 'done');
  const hist = fs.readdirSync(path.join(dir, '.swarm', 'history'));
  assert.equal(hist.length, 1);
  assert.match(hist[0], /^run-.*\.json$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.swarm', 'history', hist[0]), 'utf8')).run.status, 'done');
});

test('init picks git mode when there is a .git folder, shared otherwise', (t) => {
  const g = tmp(t, { git: true });
  assert.match(init(g), /git mode/);
  const s = tmp(t);
  assert.match(init(s), /shared mode/);
  const bad = tmp(t);
  refused(cli(bad, 'init', '--plan', path.join(bad, 'plan.json'), '--mode', 'git'), /not a git repository/);
});

test('init refuses while a run is active, and works again once it is done or aborted', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'init', '--plan', path.join(dir, 'plan.json')), /already in progress/);
  ok(cli(dir, 'abort', '--why', 'user asked'));
  init(dir); // allowed after abort
  assert.equal(snap(dir).run.status, 'active');
});

test('init refuses while the run is waiting on the user', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'wait', '--run', '--question', 'Which database?'));
  refused(cli(dir, 'init', '--plan', path.join(dir, 'plan.json')), /already in progress/);
});

test('an unknown command prints usage with code 1', () => {
  const r = runCli(['frobnicate'], os.tmpdir());
  assert.equal(r.code, 1);
  assert.match(r.out, /Usage/);
});

// ------------------------------------------------------------------ evidence

test('verified is impossible without evidence: verdict needs --command and --output', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  refused(cli(dir, 'verdict', A, '--pass', '--command', 'npm test'), /No evidence/);
  refused(cli(dir, 'verdict', A, '--pass', '--output', '5 passed'), /command/);
  refused(cli(dir, 'verdict', A, '--pass'), /command/);
  refused(cli(dir, 'verdict', A, '--pass', '--command', 'npm test', '--output', ''), /No evidence/);
  assert.equal(itemOf(dir, A).state, 'checking');
  assert.equal(itemOf(dir, A).verdicts.length, 0);
});

test('verdict needs exactly one of --pass or --fail', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  refused(cli(dir, 'verdict', A, '--command', 'c', '--output', 'o'), /exactly one/);
  refused(cli(dir, 'verdict', A, '--pass', '--fail', '--command', 'c', '--output', 'o'), /exactly one/);
});

test('"built" alone never makes an item verified, and it cannot skip the verifier', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  assert.equal(itemOf(dir, A).state, 'built');
  refused(cli(dir, 'verdict', A, '--pass', '--command', 'c', '--output', 'o'), /review/);
  assert.equal(itemOf(dir, A).state, 'built');
  refused(cli(dir, 'finish'), /Unverified/);
});

test('built needs the author\'s report', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  refused(cli(dir, 'built', A), /report/);
});

test('whitespace-only output is not evidence', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  const r = cli(dir, 'verdict', A, '--pass', '--command', 'npm test', '--output', '   ');
  assert.equal(r.code, 1, 'a verdict with a blank --output must be refused, but it was recorded');
  assert.notEqual(itemOf(dir, A).state, 'verified');
});

test('a missing --output-file gives a readable refusal, not a crash', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  let r;
  assert.doesNotThrow(() => { r = cli(dir, 'verdict', A, '--pass', '--command', 'npm test', '--output-file', path.join(dir, 'nope.txt')); });
  assert.equal(r.code, 1);
});

// ------------------------------------------------------------------ roles

test('an author cannot review its own item', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  refused(cli(dir, 'review', A, '--agent', 'w1'), /own work/);
  assert.equal(itemOf(dir, A).state, 'built');
});

test('an agent registered as an author cannot be a verifier', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  ok(cli(dir, 'start', B, '--agent', 'w2'));
  build(dir, A, 'w1');
  refused(cli(dir, 'review', A, '--agent', 'w2'), /author in this run/);
});

test('an agent registered as a verifier cannot become an author', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  refused(cli(dir, 'start', B, '--agent', 'v1'), /already a verifier/);
  assert.equal(itemOf(dir, B).state, 'queued');
});

test('start and review need an agent name', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'start', A), /--agent/);
});

// ------------------------------------------------------------------ parallel limits

test('shared mode allows only one author building at a time', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  refused(cli(dir, 'start', B, '--agent', 'w2'), /one at a time/);
  assert.equal(itemOf(dir, B).state, 'queued');
  ok(cli(dir, 'built', A, '--report', 'done', '--branch', 'swarm/a'));
  ok(cli(dir, 'start', B, '--agent', 'w2')); // the first author is no longer "building"
});

test('git mode allows max_parallel_authors authors at once', (t) => {
  const dir = tmp(t, { git: true });
  init(dir, '--max-authors', '2');
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  ok(cli(dir, 'start', B, '--agent', 'w2'));
  refused(cli(dir, 'start', C, '--agent', 'w3'), /limit is 2/);
  assert.equal(snap(dir).run.limits.max_parallel_authors, 2);
});

test('git mode default allows all three disjoint items at once', (t) => {
  const dir = tmp(t, { git: true });
  init(dir);
  [A, B, C].forEach((id, n) => ok(cli(dir, 'start', id, '--agent', `w${n + 1}`)));
});

test('agent cap is enforced by review', (t) => {
  const dir = tmp(t, { git: true });
  init(dir, '--max-agents', '4'); // 3 authors + 1 verifier fit exactly
  [A, B, C].forEach((id, n) => build(dir, id, `w${n + 1}`));
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  refused(cli(dir, 'review', B, '--agent', 'v2'), /Agent cap reached/);
  ok(cli(dir, 'review', B, '--agent', 'v1')); // reusing a registered verifier is fine
});

test('agent cap is enforced by start (replacement author counts)', (t) => {
  const dir = tmp(t, { git: true });
  init(dir, '--max-agents', '4');
  [A, B, C].forEach((id, n) => ok(cli(dir, 'start', id, '--agent', `w${n + 1}`)));
  ok(cli(dir, 'built', A, '--report', 'done', '--branch', 'swarm/a'));
  check(dir, A, 'v1', false); // fails once: back to rework, 4 agents registered
  assert.equal(itemOf(dir, A).state, 'rework');
  refused(cli(dir, 'start', A, '--agent', 'w4'), /Agent cap reached/);
  ok(cli(dir, 'start', A, '--agent', 'w1')); // the same author carries on
});

test('an item cannot start until the items in its "after" list are verified', (t) => {
  const dir = tmp(t, { plan: 'plan-overlap.json' });
  init(dir);
  const second = 'email-templates';
  refused(cli(dir, 'start', second, '--agent', 'w2'), /must wait for email-core/);
  build(dir, 'email-core', 'w1');
  refused(cli(dir, 'start', second, '--agent', 'w2'), /must wait for email-core/); // built is not verified
  check(dir, 'email-core', 'v1');
  ok(cli(dir, 'start', second, '--agent', 'w2'));
});

test('next suggests only launchable items', (t) => {
  const dir = tmp(t, { plan: 'plan-overlap.json', git: true });
  init(dir);
  const acts = JSON.parse(ok(cli(dir, 'next', '--json')));
  const launches = acts.filter((a) => a.do === 'launch-author').map((a) => a.id);
  assert.deepEqual(launches.sort(), ['email-core']);
});

// ------------------------------------------------------------------ failures and retries

test('two failed verdicts -> failed; retry puts it back to rework', (t) => {
  const dir = tmp(t);
  init(dir);
  build(dir, A, 'w1');
  check(dir, A, 'v1', false);
  assert.equal(itemOf(dir, A).state, 'rework');
  assert.equal(itemOf(dir, A).attempts, 1);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  ok(cli(dir, 'built', A, '--report', 'second try'));
  const out = ok((check(dir, A, 'v1', false), cli(dir, 'status')));
  assert.equal(itemOf(dir, A).state, 'failed');
  assert.match(out, /\[failed\]/);
  refused(cli(dir, 'start', A, '--agent', 'w1'), /only queued or rework/);
  ok(cli(dir, 'retry', A, '--why', 'user said try again'));
  assert.equal(itemOf(dir, A).state, 'rework');
  assert.equal(itemOf(dir, A).attempts, 0);
});

test('retry only works on failed items', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'retry', A), /not failed/);
});

test('requeue returns a dead agent\'s item to the right state', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  refused(cli(dir, 'requeue', A), /--why/);
  ok(cli(dir, 'requeue', A, '--why', 'agent crashed'));
  assert.equal(itemOf(dir, A).state, 'queued');
  build(dir, A, 'w1');
  ok(cli(dir, 'review', A, '--agent', 'v1'));
  ok(cli(dir, 'requeue', A, '--why', 'verifier died'));
  assert.equal(itemOf(dir, A).state, 'built');
});

test('fallback steps the model down one tier once; a second fallback waits for the user', (t) => {
  const dir = tmp(t);
  init(dir);
  assert.equal(itemOf(dir, B).model, 'opus');
  ok(cli(dir, 'start', B, '--agent', 'w1'));
  refused(cli(dir, 'fallback', B), /--why/);
  ok(cli(dir, 'fallback', B, '--why', 'opus quota used up'));
  let b = itemOf(dir, B);
  assert.equal(b.model, 'sonnet');
  assert.equal(b.state, 'queued');
  assert.equal(b.model_history.length, 1);
  assert.deepEqual([b.model_history[0].from, b.model_history[0].to], ['opus', 'sonnet']);
  ok(cli(dir, 'start', B, '--agent', 'w1'));
  const out = ok(cli(dir, 'fallback', B, '--why', 'sonnet also down'));
  assert.match(out, /No automatic fallback/);
  b = itemOf(dir, B);
  assert.equal(b.state, 'waiting_user');
  assert.equal(b.model, 'sonnet', 'model must not step down a second time');
  assert.ok(b.waiting.question.length > 0);
});

test('fallback refuses when nothing just failed to run', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'fallback', B, '--why', 'x'), /fallback is for/);
});

// ------------------------------------------------------------------ waiting on the user

test('wait / answer for one item', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  refused(cli(dir, 'wait', A), /--question/);
  ok(cli(dir, 'wait', A, '--question', 'Use SendGrid or SES?'));
  let a = itemOf(dir, A);
  assert.equal(a.state, 'waiting_user');
  assert.equal(a.waiting.question, 'Use SendGrid or SES?');
  assert.equal(a.waiting.was, 'rework'); // the blocked author is still there, so it returns to rework
  assert.match(ok(cli(dir, 'status')), /waiting on you: Use SendGrid or SES/);
  ok(cli(dir, 'answer', A, '--note', 'SES'));
  a = itemOf(dir, A);
  assert.equal(a.state, 'rework');
  assert.equal(a.waiting, null);
  assert.equal(JSON.parse(ok(cli(dir, 'next', '--json')))[0].do, 'send-back');
  refused(cli(dir, 'answer', A), /not waiting/);
});

test('answer can pick a model, and rejects unknown models', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'wait', A, '--question', 'Which model?'));
  refused(cli(dir, 'answer', A, '--model', 'gpt-9'), /model must be one of/);
  ok(cli(dir, 'answer', A, '--model', 'opus'));
  assert.equal(itemOf(dir, A).model, 'opus');
});

test('wait / answer for the whole run (--run)', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'wait', '--run', '--question', 'Merge now?'));
  const s = snap(dir);
  assert.equal(s.run.status, 'waiting_user');
  assert.equal(s.run.waiting.question, 'Merge now?');
  refused(cli(dir, 'start', A, '--agent', 'w1'), /waiting on the user/);
  assert.match(ok(cli(dir, 'next')), /Waiting on the user: Merge now\?/);
  ok(cli(dir, 'answer', '--run', '--note', 'yes'));
  assert.equal(snap(dir).run.status, 'active');
  refused(cli(dir, 'answer', '--run'), /not waiting/);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
});

// ------------------------------------------------------------------ merge and final check

test('reopen only works on verified items', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'reopen', A, '--why', 'x'), /not verified/);
});

test('commands on a finished or aborted run are refused', (t) => {
  const dir = tmp(t);
  init(dir);
  ok(cli(dir, 'abort', '--why', 'stop'));
  refused(cli(dir, 'start', A, '--agent', 'w1'), /aborted/);
  refused(cli(dir, 'abort'), /--why/);
});

test('with no run in the folder, status says so and others refuse', (t) => {
  const dir = tmp(t);
  assert.match(ok(cli(dir, 'status')), /No swarm run/);
  assert.equal(JSON.parse(ok(cli(dir, 'status', '--json'))).status, 'no_swarm_run');
  refused(cli(dir, 'next'), /no swarm run/i);
  refused(cli(dir, 'start', A, '--agent', 'w1'), /no swarm run/i);
});

test('claim works only for an item that is being built', (t) => {
  const dir = tmp(t);
  init(dir);
  refused(cli(dir, 'claim', A), /not open for work/);
  ok(cli(dir, 'start', A, '--agent', 'w1'));
  const out = ok(cli(dir, 'claim', A));
  assert.match(out, /src\/email/);
  refused(cli(dir, 'claim', 'nope'), /No item called/);
});

// ------------------------------------------------------------------ gateDecision

const gateLedger = (mode = 'git') => planFromInput(JSON.parse(fixtureText('plan-sample.json')), { mode });
const setStates = (L, ...states) => states.forEach((s, n) => { L.items[n].state = s; });

test('gateDecision blocks when there is a queued item the coordinator can launch', () => {
  const L = gateLedger();
  const d = gateDecision(L, 's1');
  assert.equal(d.block, true);
  assert.match(d.message, /Launch an author for "email-format"/);
});

test('gateDecision blocks when an item is built and waits for a verifier', () => {
  const L = gateLedger();
  setStates(L, 'built', 'building', 'building');
  const d = gateDecision(L);
  assert.equal(d.block, true);
  assert.match(d.message, /verifier/);
  assert.match(d.message, /email-format/);
});

test('gateDecision blocks when an item is in rework', () => {
  const L = gateLedger();
  setStates(L, 'rework', 'building', 'building');
  L.items[0].author = 'w1';
  const d = gateDecision(L);
  assert.equal(d.block, true);
  assert.match(d.message, /findings/);
});

test('gateDecision blocks when everything is verified but the run is not finished', () => {
  const L = gateLedger();
  setStates(L, 'verified', 'verified', 'verified');
  const d = gateDecision(L);
  assert.equal(d.block, true);
  assert.match(d.message, /ask-merge/); // git mode: the merge question comes first
  L.run.merge = { asked: true, approved: true, declined: false, words: 'yes' };
  L.items.forEach((i) => { i.merged = true; });
  assert.match(gateDecision(L).message, /whole-plan check/);
  L.run.final_check.state = 'passed';
  assert.match(gateDecision(L).message, /Record finish/);
  const S = gateLedger('shared');
  setStates(S, 'verified', 'verified', 'verified');
  assert.match(gateDecision(S).message, /whole-plan check/, 'shared mode skips the merge question');
});

test('gateDecision allows when everything left is building or checking', () => {
  const L = gateLedger();
  setStates(L, 'building', 'checking', 'building');
  assert.equal(gateDecision(L).block, false);
  setStates(L, 'verified', 'checking', 'building');
  assert.equal(gateDecision(L).block, false);
});

test('gateDecision allows when a queued item is blocked by the one author limit in shared mode', () => {
  const L = gateLedger('shared');
  setStates(L, 'building', 'queued', 'queued');
  assert.equal(gateDecision(L).block, false);
});

test('gateDecision allows when items wait on the user or have failed and nothing else can move', () => {
  const L = gateLedger();
  setStates(L, 'waiting_user', 'failed', 'waiting_user');
  assert.equal(gateDecision(L).block, false);
  setStates(L, 'verified', 'failed', 'building');
  assert.equal(gateDecision(L).block, false);
});

test('gateDecision allows when the run is done, aborted or waiting on the user', () => {
  for (const status of ['done', 'aborted', 'waiting_user']) {
    const L = gateLedger();
    L.run.status = status; // items are still queued, so only the run status can explain the allow
    assert.equal(gateDecision(L).block, false, status);
  }
  assert.equal(gateDecision(null).block, false, 'no ledger');
});

test('gateDecision allows a session that does not own the run', () => {
  const L = gateLedger();
  L.run.session_id = 'owner';
  assert.equal(gateDecision(L, 'someone-else').block, false);
  assert.equal(gateDecision(L, 'owner').block, true);
  assert.equal(gateDecision(L, undefined).block, true, 'unknown session id still gets the reminder');
});

// ------------------------------------------------------------------ runGate

const sleepMs = (ms) => { const end = Date.now() + ms; while (Date.now() < end) { /* wait so updated_at changes */ } };

test('runGate blocks 3 times on an unchanged ledger, then lets go; a ledger change re-arms it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  save(root, gateLedger());
  for (let n = 1; n <= 3; n++) assert.equal(runGate(root, 's1').block, true, `block ${n}`);
  const fourth = runGate(root, 's1');
  assert.equal(fourth.block, false);
  assert.equal(fourth.gaveUp, true);
  assert.equal(runGate(root, 's1').block, false, 'stays allowed while nothing changes');

  sleepMs(10);
  const L = load(root);
  L.items[0].state = 'built';
  save(root, L); // bumps updated_at
  assert.equal(runGate(root, 's1').block, true, 'blocks again after the ledger changed');
});

test('runGate forgets its count once the gate allows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const L = gateLedger();
  save(root, L);
  runGate(root, 's1'); runGate(root, 's1');
  assert.ok(fs.existsSync(path.join(root, '.swarm', '.gate')));
  const L2 = load(root);
  L2.items.forEach((i) => { i.state = 'building'; });
  save(root, L2);
  assert.equal(runGate(root, 's1').block, false);
  assert.ok(!fs.existsSync(path.join(root, '.swarm', '.gate')));
});
