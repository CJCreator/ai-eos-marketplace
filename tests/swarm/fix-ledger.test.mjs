// Regression tests for the ledger fixes: difficulty and model validation, the merge question asked once,
// path normalisation ("." segments and ".." refused), and computed "after"/"wave" keys refused in a plan.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runCli, planFromInput, normFile, filesOverlap, owns, load, save, MERGE_TURN_MARK,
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
