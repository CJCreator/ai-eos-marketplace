import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { planFromInput, normFile, filesOverlap, owns } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';

const fixture = (name) => JSON.parse(fs.readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));
const item = (id, extra = {}) => ({ id, title: `Item ${id}`, files: [`f/${id}.txt`], check: 'npm test', ...extra });
const plan = (items, extra = {}) => ({ goal: { title: 'Some test goal here' }, items, ...extra });
const byId = (L, id) => L.items.find((i) => i.id === id);

test('disjoint plan: every item is wave 1 with nothing to wait for', () => {
  const L = planFromInput(fixture('plan-sample.json'));
  assert.equal(L.items.length, 3);
  for (const i of L.items) {
    assert.equal(i.wave, 1, i.id);
    assert.deepEqual(i.after, [], i.id);
    assert.equal(i.state, 'queued');
  }
  assert.equal(L.run.final_check.command, 'npm test');
  assert.equal(L.run.status, 'active');
});

test('overlap plan: the later item waits for the earlier one and "needs" is respected', () => {
  const L = planFromInput(fixture('plan-overlap.json'));
  const core = byId(L, 'email-core');
  const tpl = byId(L, 'email-templates');
  const docs = byId(L, 'notify-docs');
  assert.equal(core.wave, 1);
  assert.deepEqual(core.after, []);
  assert.equal(tpl.wave, 2);
  assert.deepEqual(tpl.after, ['email-core']);
  assert.equal(docs.wave, 3);
  assert.deepEqual(docs.after, ['email-templates']);
});

test('"needs" alone puts disjoint items into later waves', () => {
  const L = planFromInput(plan([item('a'), item('b', { needs: ['a'] }), item('c', { needs: ['a', 'b'] })]));
  assert.deepEqual(L.items.map((i) => i.wave), [1, 2, 3]);
  assert.deepEqual(byId(L, 'c').after.sort(), ['a', 'b']);
});

test('file overlap detection: folder vs file, ./ and backslash forms, globs', () => {
  assert.ok(filesOverlap('src/email', 'src/email/format.ts'), 'folder vs file inside');
  assert.ok(filesOverlap('src/email/format.ts', 'src/email'), 'file vs folder, other order');
  assert.ok(filesOverlap('./src/email', 'src/email/a.ts'), './ prefix');
  assert.ok(filesOverlap('.\\src\\email', 'src/email/a.ts'), 'backslash form');
  assert.ok(filesOverlap('src\\email\\a.ts', './src/email/'), 'backslash file vs ./ folder with slash');
  assert.ok(filesOverlap('src/email/**', 'src/email/a.ts'), 'dir/** glob');
  assert.ok(filesOverlap('src/email/**', 'src/email'), 'dir/** vs dir');
  assert.ok(filesOverlap('src/*/x.ts', 'src/email/y.ts'), 'wildcard in the middle is cut at the wildcard');
  assert.ok(filesOverlap('SRC/Email', 'src/email/a.ts'), 'case is ignored');
  assert.ok(filesOverlap('.', 'anything/at/all.txt'), 'dot means the whole project');
});

test('file overlap detection: unrelated files do not overlap', () => {
  assert.ok(!filesOverlap('src/email', 'src/emailer'), 'shared name prefix is not a folder prefix');
  assert.ok(!filesOverlap('src/email/a.ts', 'src/email/b.ts'));
  assert.ok(!filesOverlap('docs/a.md', 'src/a.md'));
  assert.ok(!filesOverlap('src/email/**', 'src/webhooks/**'));
});

test('normFile and owns behave as documented', () => {
  assert.equal(normFile('./src\\email/**'), 'src/email');
  assert.equal(normFile('src//email///'), 'src/email');
  assert.equal(normFile('.'), '');
  assert.ok(owns(['src/email'], 'src/email/deep/x.ts'));
  assert.ok(owns(['src/email/a.ts'], 'src/email/a.ts'));
  assert.ok(!owns(['src/email'], 'src/emailer/x.ts'));
  assert.ok(!owns(['src/email/a.ts'], 'src/email/b.ts'));
  assert.ok(owns(['.'], 'whatever/x.ts'));
});

test('a "needs" loop is rejected with a readable error', () => {
  assert.throws(
    () => planFromInput(plan([item('a', { needs: ['b'] }), item('b', { needs: ['a'] })])),
    (e) => /loop/i.test(e.message) && /needs/.test(e.message),
  );
});

test('a loop created by an early item needing a later item that overlaps it is rejected', () => {
  const p = plan([
    item('a', { files: ['src'], needs: ['b'] }),
    item('b', { files: ['src/x.ts'] }),
  ]);
  assert.throws(() => planFromInput(p), /loop/i);
});

test('an item needing itself or an unknown item is rejected', () => {
  assert.throws(() => planFromInput(plan([item('a', { needs: ['a'] })])), /cannot need itself/);
  assert.throws(() => planFromInput(plan([item('a', { needs: ['ghost'] })])), /ghost/);
});

test('each kind of bad item is rejected on its own', () => {
  const base = () => clone(fixture('plan-sample.json'));
  const cases = [
    ['missing files', (p) => { delete p.items[0].files; }, /files/],
    ['empty files', (p) => { p.items[0].files = []; }, /files/],
    ['missing check', (p) => { delete p.items[0].check; }, /check/],
    ['duplicate id', (p) => { p.items[1].id = p.items[0].id; }, /used twice/],
    ['bad id (capitals)', (p) => { p.items[0].id = 'Email Format'; }, /id must be/],
    ['bad id (too long)', (p) => { p.items[0].id = 'x'.repeat(41); }, /id must be/],
    ['bad difficulty', (p) => { p.items[0].difficulty = 'impossible'; }, /difficulty/],
    ['no goal title', (p) => { delete p.goal; }, /goal\.title/],
    ['no items', (p) => { p.items = []; }, /at least one item/],
  ];
  for (const [name, mutate, re] of cases) {
    const p = base();
    mutate(p);
    assert.throws(() => planFromInput(p), re, name);
  }
});

test('the error lists every problem at once', () => {
  const p = plan([
    { id: 'one', title: 'One', files: [], check: 'x' }, // no files
    { id: 'two', title: 'Two', files: ['a'] }, // no check
    { id: 'one', title: 'Dup', files: ['b'], check: 'x' }, // duplicate id
    { id: 'Bad_Id', title: 'Bad', files: ['c'], check: 'x' }, // bad id
    { id: 'five', title: 'Five', files: ['d'], check: 'x', difficulty: 'extreme' }, // bad difficulty
    { id: 'six', title: 'Six', files: ['e'], check: 'x', model: 'opus' }, // model without reason
  ]);
  let msg = '';
  try { planFromInput(p); } catch (e) { msg = e.message; }
  assert.match(msg, /not ready/);
  const bullets = msg.split('\n').filter((l) => l.startsWith('- '));
  assert.ok(bullets.length >= 6, `expected 6+ problems listed, got ${bullets.length}:\n${msg}`);
  assert.match(msg, /"one"/);
  assert.match(msg, /used twice/);
  assert.match(msg, /id must be/);
  assert.match(msg, /difficulty/);
  assert.match(msg, /reason/);
  assert.match(msg, /check/);
  assert.match(msg, /files/);
});

test('model defaults follow difficulty: lookup haiku, routine sonnet, hard opus', () => {
  const L = planFromInput(plan([
    item('a', { difficulty: 'lookup' }),
    item('b', { difficulty: 'routine' }),
    item('c', { difficulty: 'hard' }),
    item('d'), // no difficulty: routine
  ]));
  assert.deepEqual(L.items.map((i) => i.model), ['haiku', 'sonnet', 'opus', 'sonnet']);
  assert.deepEqual(L.items.map((i) => i.difficulty), ['lookup', 'routine', 'hard', 'routine']);
});

test('a hand-picked model needs a reason, and keeps that reason', () => {
  assert.throws(() => planFromInput(plan([item('a', { model: 'opus' })])), /reason/);
  assert.throws(() => planFromInput(plan([item('a', { model: 'gpt-9', reason: 'because' })])), /model must be one of/);
  const L = planFromInput(plan([item('a', { model: 'opus', reason: 'tricky concurrency', difficulty: 'lookup' })]));
  assert.equal(L.items[0].model, 'opus');
  assert.equal(L.items[0].reason, 'tricky concurrency');
});

test('agent cap: a plan needing more agents than maxAgents is rejected and says to ask the user', () => {
  const seven = plan(Array.from({ length: 7 }, (_, n) => item(`i${n}`))); // 7 authors + 3 verifiers = 10 > 8
  assert.throws(() => planFromInput(seven), (e) => /ask the user/i.test(e.message) && /8/.test(e.message));
  assert.throws(() => planFromInput(plan([item('a'), item('b'), item('c')]), { maxAgents: 3 }), /ask the user/i);
  // boundary: 6 items need exactly 8
  const six = plan(Array.from({ length: 6 }, (_, n) => item(`i${n}`)));
  assert.doesNotThrow(() => planFromInput(six));
  // raising the cap lets the big plan through
  assert.doesNotThrow(() => planFromInput(seven, { maxAgents: 10 }));
});

test('limits must allow at least one author and two agents', () => {
  assert.throws(() => planFromInput(plan([item('a')]), { maxAgents: 1 }), /at least/);
  assert.throws(() => planFromInput(plan([item('a')]), { maxAuthors: 0 }), /at least/);
});

test('mode: git by default, shared only when asked', () => {
  assert.equal(planFromInput(plan([item('a')])).run.mode, 'git');
  assert.equal(planFromInput(plan([item('a')]), { mode: 'shared' }).run.mode, 'shared');
});
