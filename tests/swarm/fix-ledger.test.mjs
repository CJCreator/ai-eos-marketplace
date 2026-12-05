// Regression tests for the ledger fixes: difficulty and model validation, the merge question asked once,
// path normalisation ("." segments and ".." refused), and computed "after"/"wave" keys refused in a plan.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runCli, planFromInput, normFile, badFilePath, filesOverlap, owns, load, save, nextActions, MERGE_TURN_MARK,
} from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';

delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const sh = (dir, ...argv) => runCli(argv, dir);
const must = (r) => { assert.equal(r.code, 0, r.out); return r.out; };
const item = (extra = {}) => ({ id: 'a', title: 'A', files: ['src/a/'], check: 'npm test', ...extra });
const plan = (items) => ({ goal: { title: 'Regression plan for the ledger' }, items });

// ---------------------------------------------------------------- 1. difficulty and model

test('difficulty must be an own key of the difficulty map: "", "constructor", "toString" and "__proto__" are refused', () => {
  for (const difficulty of ['', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => planFromInput(plan([item({ difficulty })]), {}), /difficulty must be lookup, routine or hard/, `difficulty ${JSON.stringify(difficulty)} was accepted`);
  }
});

test('model must be one of MODELS: "" and inherited names are refused, with a reason given', () => {
  for (const model of ['', 'constructor', 'toString', '__proto__']) {
    assert.throws(() => planFromInput(plan([item({ model, reason: 'x' })]), {}), /model must be one of/, `model ${JSON.stringify(model)} was accepted`);
  }
});

test('valid difficulty and model still work, and an omitted difficulty still means routine', () => {
  const L = planFromInput(plan([item({ difficulty: 'hard' }), item({ id: 'b', files: ['src/b/'], model: 'fable', reason: 'why' })]), {});
  assert.equal(L.items[0].model, 'opus');
  assert.equal(L.items[1].model, 'fable');
  assert.equal(planFromInput(plan([item()]), {}).items[0].difficulty, 'routine');
});

// ---------------------------------------------------------------- 2. the merge question is asked once

// A git-mode run where both items are verified and the merge question is not yet asked.
function verifiedRun(t) {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, '.git'));
  const items = [item({ id: 'a', files: ['src/a/'] }), item({ id: 'b', files: ['src/b/'] })];
  const planFile = path.join(dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan(items)));
  must(sh(dir, 'init', '--plan', planFile));
  for (const [id, n] of [['a', 1], ['b', 2]]) {
    must(sh(dir, 'start', id, '--agent', `w${n}`));
    must(sh(dir, 'built', id, '--report', 'done', '--branch', `swarm/${id}`));
    must(sh(dir, 'review', id, '--agent', 'v1'));
    must(sh(dir, 'verdict', id, '--pass', '--command', 'npm test', '--output', 'ok'));
  }
  return dir;
}
const turn = (dir) => fs.writeFileSync(path.join(dir, '.swarm', MERGE_TURN_MARK), 'turn');

test('ask-merge is refused once the user has approved', (t) => {
  const dir = verifiedRun(t);
  must(sh(dir, 'ask-merge', '--question', 'Merge into your branch?'));
  turn(dir);
  must(sh(dir, 'approve-merge', '--words', 'yes, merge it'));
  const r = sh(dir, 'ask-merge', '--question', 'Merge again?');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /The user has already answered the merge question\./);
  assert.equal(load(dir).run.merge.approved, true, 'the approval was replaced');
});

test('ask-merge is refused once the user has declined, and the decline stands', (t) => {
  const dir = verifiedRun(t);
  must(sh(dir, 'ask-merge', '--question', 'Merge into your branch?'));
  turn(dir);
  must(sh(dir, 'decline-merge', '--words', 'no, leave it'));
  const r = sh(dir, 'ask-merge', '--question', 'Merge now?');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /already answered the merge question/);
  assert.equal(load(dir).run.merge.declined, true);
});

test('ask-merge is refused when an item is already merged, even with no recorded answer', (t) => {
  const dir = verifiedRun(t);
  const L = load(dir);
  L.items[0].merged = true;
  save(dir, L);
  const r = sh(dir, 'ask-merge', '--question', 'Merge?');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /already merged/);
});

test('ask-merge still works for the first question', (t) => {
  const dir = verifiedRun(t);
  must(sh(dir, 'ask-merge', '--question', 'Merge into your branch?'));
  assert.equal(load(dir).run.status, 'waiting_user');
});

// ---------------------------------------------------------------- 3. paths

test('normFile drops "." segments wherever they sit, and doubled or trailing slashes', () => {
  assert.equal(normFile('src/./email'), 'src/email');
  assert.equal(normFile('./src/email'), 'src/email');
  assert.equal(normFile('src//email/'), 'src/email');
  assert.equal(normFile('src/email/.'), 'src/email');
  assert.equal(normFile('.'), '');
});

test('"src/./email" overlaps and is owned like "src/email"', () => {
  assert.equal(filesOverlap('src/./email', 'src/email/x.js'), true);
  assert.equal(filesOverlap('src/email/x.js', 'src/./email'), true);
  assert.equal(owns(['src/./email'], 'src/email/x.js'), true);
  assert.equal(owns(['src/email'], 'src/./email/x.js'), true);
  assert.equal(filesOverlap('src/./email', 'src/emailx/y.js'), false, 'a sibling folder with a longer name must not overlap');
});

test('a plan file path with a ".." segment is refused with a clear message', () => {
  for (const f of ['../outside/x.js', 'src/../../etc/x.js', 'src\\..\\x.js', 'src/..']) {
    assert.throws(() => planFromInput(plan([item({ files: [f] })]), {}), /goes up a folder with "\.\."/, `${f} was accepted`);
  }
});

test('a file name that merely contains dots is not refused', () => {
  const L = planFromInput(plan([item({ files: ['src/a..b.js', 'docs/v1.2/x.md'] })]), {});
  assert.equal(L.items.length, 1);
});

// ---------------------------------------------------------------- 4. computed keys in a plan

test('an item that carries "after" is refused, with a message to use "needs"', () => {
  assert.throws(() => planFromInput(plan([item({ after: [] })]), {}), (e) => /not ready/.test(e.message) && /"after".*"needs"/.test(e.message));
});

test('an item that carries "wave" is refused, with a message to use "needs"', () => {
  assert.throws(() => planFromInput(plan([item({ wave: 1 })]), {}), (e) => /not ready/.test(e.message) && /"wave".*"needs"/.test(e.message));
});

test('an item with "needs" (and no computed keys) is still accepted', () => {
  const L = planFromInput(plan([item(), item({ id: 'b', files: ['src/b/'], needs: ['a'] })]), {});
  assert.deepEqual(L.items[1].after, ['a']);
  assert.equal(L.items[1].wave, 2);
});

// ---------------------------------------------------------------- follow-up: decline path, amend, project-relative paths

test('decline path: finish works after a decline, and the next step never asks to merge again', (t) => {
  const dir = verifiedRun(t);
  must(sh(dir, 'ask-merge', '--question', 'Merge into your branch?'));
  turn(dir);
  must(sh(dir, 'decline-merge', '--words', 'no, leave it'));
  const next = must(sh(dir, 'next'));
  assert.doesNotMatch(next, /Merge into the user|ask-merge/, next);
  assert.match(next, /finish/i, next);
  must(sh(dir, 'finish'));
  assert.equal(load(dir).run.status, 'done');
});

test('decline path: reopen is refused after a decline, and the item stays verified', (t) => {
  const dir = verifiedRun(t);
  must(sh(dir, 'ask-merge', '--question', 'Merge into your branch?'));
  turn(dir);
  must(sh(dir, 'decline-merge', '--words', 'no, leave it'));
  const r = sh(dir, 'reopen', 'a', '--why', 'found a bug');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /declined the merge for this run.*Finish this run and start a new one/);
  assert.equal(load(dir).items[0].state, 'verified');
});

test('decline path: the whole-plan check is refused after a decline with a message to finish', (t) => {
  const dir = verifiedRun(t);
  must(sh(dir, 'ask-merge', '--question', 'Merge into your branch?'));
  turn(dir);
  must(sh(dir, 'decline-merge', '--words', 'no, leave it'));
  const r = sh(dir, 'final', '--start', '--agent', 'v9');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /declined the merge.*Record finish/);
});

test('badFilePath: a leading "/", a drive letter and a ".." segment are refused, even with spaces around the segment', () => {
  for (const f of ['/etc/x', '\\etc\\x', 'C:\\x', 'C:/x', 'c:x', 'src/ ../x', 'src/..', ' .. /x', '../x']) {
    assert.ok(badFilePath(f), `${JSON.stringify(f)} was accepted`);
  }
  for (const f of ['src/email/', 'src/./email', 'docs/v1.2/x.md', 'src/a..b.js']) {
    assert.equal(badFilePath(f), null, `${JSON.stringify(f)} was refused`);
  }
});

test('planFromInput refuses a leading "/", a drive letter and "src/ ../x" with a project-relative message', () => {
  for (const f of ['/etc/x.js', 'C:\\x.js', 'C:/x.js', 'src/ ../x.js']) {
    assert.throws(() => planFromInput(plan([item({ files: [f] })]), {}), (e) => /not ready/.test(e.message) && /project-relative|goes up a folder/.test(e.message), `${f} was accepted`);
  }
});

test('"src/ ./email" is the same folder as "src/email" (segments are trimmed before comparing)', () => {
  assert.equal(normFile('src/ ./email'), 'src/email');
  assert.equal(filesOverlap('src/ ./email', 'src/email/x.js'), true);
});

test('a rework item waiting on its needs is not sent back (beta after alpha, alpha reopened and awaiting the user)', (t) => {
  const dir = tmpDir(t);
  const planFile = path.join(dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan([
    item({ id: 'alpha', files: ['src/alpha/'] }),
    item({ id: 'beta', files: ['src/beta/'], needs: ['alpha'] }),
  ])));
  const steps = [
    ['init', '--plan', planFile],
    ['start', 'alpha', '--agent', 'w1'],
    ['built', 'alpha', '--report', 'r', '--branch', 'swarm/alpha'],
    ['review', 'alpha', '--agent', 'v1'],
    ['verdict', 'alpha', '--pass', '--command', 'npm test', '--output', 'ok'],
    ['start', 'beta', '--agent', 'w2'],
    ['reopen', 'alpha', '--why', 'wrong after all'],
    ['wait', 'alpha', '--question', 'which way for alpha?'],
    ['wait', 'beta', '--question', 'which way?'],
    ['answer', 'beta', '--note', 'go on'],
  ];
  for (const argv of steps) must(sh(dir, ...argv));
  const L = load(dir);
  assert.equal(L.items.find((i) => i.id === 'beta').state, 'rework');
  const sendBacks = nextActions(L).filter((a) => a.do === 'send-back' && a.id === 'beta');
  assert.equal(sendBacks.length, 0, `beta is told to go back while alpha is ${L.items[0].state}`);
});

test('amend --files applies the same path rules: "..", a leading "/" and a drive letter are refused', (t) => {
  const dir = tmpDir(t);
  const planFile = path.join(dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan([item({ id: 'a', files: ['src/a/'] })])));
  must(sh(dir, 'init', '--plan', planFile));
  for (const files of ['../outside.js', '/etc/x.js', 'C:\\x.js', 'src/ ../x.js']) {
    const r = sh(dir, 'amend', 'a', '--words', 'user said so', '--files', files);
    assert.equal(r.code, 1, `${files}: ${r.out}`);
    assert.match(r.out, /project-relative|goes up a folder/, r.out);
  }
  assert.deepEqual(load(dir).items[0].files, ['src/a/'], 'a refused amend changed the item');
  must(sh(dir, 'amend', 'a', '--words', 'user said so', '--files', 'src/a2/'));
  assert.deepEqual(load(dir).items[0].files, ['src/a2/']);
});
