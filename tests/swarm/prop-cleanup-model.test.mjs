// Property checks for three Swarm 2.1.0 rules:
//   1. Cleanup is conservative: findLeftovers offers an item only when it is merged AND has nothing uncommitted.
//   2. The swarm stops on Haiku: a text-only rule in SKILL.md (no script enforces it). Structure check only.
//   3. Step-down: the chosen model is always one of MODELS, a step-down never goes below haiku, and never loops.
// Random cases come from a seeded PRNG (mulberry32); set PROP_SEED to replay another sequence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { planFromInput, save, load, runCli, findLeftovers } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';
import { mulberry32 } from '../helpers/explore.mjs';

// The fixtures call git in the developer's environment. Keep a global or system config (a hooksPath, say) and any
// inherited GIT_DIR or GIT_WORK_TREE out of them. ledger.mjs spawns git with process.env, so it gets the same setting.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = os.devNull;
delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;

const SEED = Number(process.env.PROP_SEED ?? 2100) >>> 0;
const here = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(here, '../../plugins/swarm-orchestrator/skills/swarm/SKILL.md');

// The ledger's own model list and step-down chain, as the plugin states them (see model-policy.md).
const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const CHAIN = ['fable', 'opus', 'sonnet', 'haiku']; // each step goes one tier down; haiku is the floor
const DIFFICULTY_TO_MODEL = { lookup: 'haiku', routine: 'sonnet', hard: 'opus' };

const pick = (rnd, arr) => arr[Math.floor(rnd() * arr.length)];

// ------------------------------------------------------------------ 1. cleanup is conservative

const REPOS = 10;
const DIRTY = ['none', 'modified', 'untracked', 'staged'];

// Runs git in cwd; throws with git's own message when it fails, so a broken fixture is never mistaken for a result.
function run(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr}`);
  return r;
}

// One item of a fixture: a branch with one commit; a folder (worktree) when folder is true; extra commits after the
// merge when extra is true; and the folder's dirty state (only meaningful with a folder).
const spec = (id, { folder = true, merged = false, extra = false, dirty = 'none' } = {}) =>
  ({ id, folder, merged, extra, dirty: folder ? dirty : 'none', branch: `swarm/${id}`, wt: path.join('wt', id) });

// Builds a real repository on main from the given specs.
function makeRepo(dir, specs) {
  const g = (...args) => run(dir, ...args);
  g('init', '-q', '-b', 'main');
  g('config', 'user.name', 'test');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.swarm/\nwt/\n');
  g('add', '.');
  g('commit', '-q', '-m', 'base');

  for (const s of specs) { // every item gets its branch and one commit, in a worktree
    g('worktree', 'add', '-q', '-b', s.branch, path.join(dir, s.wt));
    fs.writeFileSync(path.join(dir, s.wt, `${s.id}.js`), `export const ${s.id} = 1;\n`);
    run(path.join(dir, s.wt), 'add', '.');
    run(path.join(dir, s.wt), 'commit', '-q', '-m', `swarm(${s.id})`);
  }
  // merge the ones marked merged, while main is still clean
  for (const s of specs) if (s.merged) g('merge', '-q', '--no-edit', s.branch);
  // commits after the merge: the branch is then ahead of main, so it is no longer merged
  for (const s of specs) {
    if (!s.extra) continue;
    const wt = path.join(dir, s.wt);
    fs.writeFileSync(path.join(wt, `${s.id}-later.js`), 'export const later = 1;\n');
    run(wt, 'add', '.');
    run(wt, 'commit', '-q', '-m', `later(${s.id})`);
  }
  // branch-only items lose their folder: the branch stays, the folder is gone
  for (const s of specs) if (!s.folder) g('worktree', 'remove', path.join(dir, s.wt));
  // dirty states, on the folders only
  for (const s of specs) {
    if (!s.folder) continue;
    const wt = path.join(dir, s.wt);
    if (s.dirty === 'modified') fs.appendFileSync(path.join(wt, `${s.id}.js`), 'changed\n');
    if (s.dirty === 'untracked') fs.writeFileSync(path.join(wt, 'scratch.txt'), 'not committed\n');
    if (s.dirty === 'staged') { fs.writeFileSync(path.join(wt, 'staged.txt'), 'staged\n'); run(wt, 'add', 'staged.txt'); }
  }
  return specs;
}

// Checks one repository: the fixture matches its specs, and findLeftovers and the cleanup text offer exactly the
// items that are merged AND clean.
function checkRepo(dir, specs, where) {
  for (const s of specs) {
    // status 1 means "not an ancestor", which is a normal answer here, so this does not go through run()
    const isMerged = spawnSync('git', ['-C', dir, 'merge-base', '--is-ancestor', s.branch, 'main']).status === 0;
    assert.equal(isMerged, s.merged && !s.extra, `fixture: ${s.id} merged state, ${where}`);
    if (s.folder) {
      const clean = run(path.join(dir, s.wt), 'status', '--porcelain').stdout.trim() === '';
      assert.equal(clean, s.dirty === 'none', `fixture: ${s.id} clean state, ${where}`);
    }
  }
  // the ledger records each item's branch and folder, as a finished run does
  const plan = { goal: { title: 'cleanup property' }, final_check: 'true',
    items: specs.map((s) => ({ id: s.id, title: s.id, files: [`${s.id}.js`], check: 'true' })) };
  const L = planFromInput(plan, { mode: 'git', maxAgents: 1000 }); // the fixed set has 15 items; the cap is not under test
  L.items.forEach((item, k) => {
    item.state = 'verified';
    item.worker = { branch: specs[k].branch, worktree: specs[k].folder ? specs[k].wt : null };
  });
  L.run.status = 'done';
  save(dir, L);

  const expected = specs.filter((s) => s.merged && !s.extra && (!s.folder || s.dirty === 'none')).map((s) => s.id).sort();
  const found = findLeftovers(dir);
  assert.equal(found.active, null, where);
  assert.deepEqual(found.items.map((x) => x.id).sort(), specs.map((s) => s.id).sort(), `every item is listed, ${where}`);
  const offered = found.items.filter((x) => x.safe).map((x) => x.id).sort();
  assert.deepEqual(offered, expected, `offered set (findLeftovers.safe) must be merged AND clean, ${where}`);

  // the cleanup command's own text must offer the same set
  const out = runCli(['leftovers'], dir).out;
  const m = out.match(/Safe to remove after the user's yes \((\d+)\): ([^.]*)\./);
  const textOffered = m ? m[2].split(', ').sort() : [];
  assert.deepEqual(textOffered, expected, `leftovers text must offer the same set, ${where}\n${out}`);
  assert.equal(m ? Number(m[1]) : 0, expected.length, where);
}

// Random repos: 1 to 4 items each, drawn from the seed.
function randomSpecs(rnd) {
  const n = 1 + Math.floor(rnd() * 4);
  const out = [];
  for (let k = 0; k < n; k++) {
    out.push(spec(`w${k}`, { folder: rnd() < 0.7, merged: rnd() < 0.5, extra: rnd() < 0.3, dirty: pick(rnd, DIRTY) }));
  }
  return out;
}

test(`cleanup offers a leftover only when it is merged AND clean (HOLDS on ${REPOS} random repos, seed ${SEED})`, (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git is not available');
  const rnd = mulberry32(SEED);
  for (let r = 0; r < REPOS; r++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-prop-cleanup-'));
    try {
      const specs = randomSpecs(rnd);
      makeRepo(dir, specs);
      checkRepo(dir, specs, `seed ${SEED}, repo ${r}, specs ${JSON.stringify(specs)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('cleanup holds on every combination of the chosen axes (HOLDS on a fixed set of 15 cases, not random)', (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git is not available');
  // Axes: folder or branch-only; merged, merged then commits added, or never merged; and for a folder, each dirty kind.
  // Not covered here: a folder on a detached or diverged HEAD, and a deleted branch. Those are in the next test.
  const specs = [];
  for (const d of DIRTY) {
    specs.push(spec(`f${specs.length}`, { folder: true, merged: true, extra: false, dirty: d }));
    specs.push(spec(`f${specs.length}`, { folder: true, merged: true, extra: true, dirty: d }));
    specs.push(spec(`f${specs.length}`, { folder: true, merged: false, extra: false, dirty: d }));
  }
  specs.push(spec(`b${specs.length}`, { folder: false, merged: true, extra: false }));
  specs.push(spec(`b${specs.length}`, { folder: false, merged: true, extra: true }));
  specs.push(spec(`b${specs.length}`, { folder: false, merged: false, extra: false }));
  assert.equal(specs.length, 15);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-prop-fixed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  makeRepo(dir, specs);
  checkRepo(dir, specs, `fixed set, specs ${JSON.stringify(specs)}`);
});

test('a folder that is not merged keeps its item out of the offer, even when the branch is merged (HOLDS on 3 fixed cases)', (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git is not available');
  // findLeftovers tests the folder's own HEAD apart from the branch, so each case isolates one of the two.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-prop-folder-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  run(dir, 'init', '-q', '-b', 'main');
  run(dir, 'config', 'user.name', 'test');
  run(dir, 'config', 'user.email', 'test@example.invalid');
  run(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.swarm/\nwt/\n');
  run(dir, 'add', '.');
  run(dir, 'commit', '-q', '-m', 'base');
  const base = run(dir, 'rev-parse', 'HEAD').stdout.trim();
  const wt = (id) => path.join(dir, 'wt', id);
  const commitIn = (cwd, name) => {
    fs.writeFileSync(path.join(cwd, `${name}.js`), `export const ${name} = 1;\n`);
    run(cwd, 'add', '.');
    run(cwd, 'commit', '-q', '-m', name);
  };
  for (const id of ['x', 'y', 'z']) {
    run(dir, 'worktree', 'add', '-q', '-b', `swarm/${id}`, wt(id));
    commitIn(wt(id), id);
  }
  run(dir, 'merge', '-q', '--no-edit', 'swarm/x');
  run(dir, 'merge', '-q', '--no-edit', 'swarm/y');
  // x: branch merged; its folder is detached on a commit no branch has, so the folder is not merged
  run(wt('x'), 'checkout', '-q', '--detach');
  commitIn(wt('x'), 'x-detached');
  // y: branch merged; its folder is detached at the base commit, which is part of main, so the folder is merged
  run(wt('y'), 'checkout', '-q', '--detach', base);
  // z: branch not merged (a commit after its own history); its folder is detached at the base, so only the branch fails
  commitIn(wt('z'), 'z-later');
  run(wt('z'), 'checkout', '-q', '--detach', base);

  const plan = { goal: { title: 'folder independence' }, final_check: 'true',
    items: ['x', 'y', 'z'].map((id) => ({ id, title: id, files: [`${id}.js`], check: 'true' })) };
  const L = planFromInput(plan, { mode: 'git' });
  L.items.forEach((item) => {
    item.state = 'verified';
    item.worker = { branch: `swarm/${item.id}`, worktree: path.join('wt', item.id) };
  });
  L.run.status = 'done';
  save(dir, L);

  const by = Object.fromEntries(findLeftovers(dir).items.map((x) => [x.id, x]));
  assert.deepEqual([by.x.merged, by.x.folderMerged, by.x.dirty, by.x.safe], [true, false, false, false],
    'branch merged but folder HEAD not in main: not offered');
  assert.deepEqual([by.y.merged, by.y.folderMerged, by.y.dirty, by.y.safe], [true, true, false, true],
    'branch merged and folder HEAD in main: offered (the folder check passes)');
  assert.deepEqual([by.z.merged, by.z.folderMerged, by.z.dirty, by.z.safe], [false, true, false, false],
    'branch not merged, folder HEAD in main: not offered (the branch check alone)');
});

// ------------------------------------------------------------------ 2. the swarm stops on Haiku

test('NOT CHECKED (skill instruction only): SKILL.md tells a Haiku coordinator to stop before any ledger command', () => {
  // Nothing in scripts/ or hooks/ reads the session's model, so the stop cannot be property-tested. This checks only
  // that the instruction exists and comes before every ledger command in the skill.
  const lines = fs.readFileSync(SKILL, 'utf8').split('\n');
  const haikuAt = lines.findIndex((l) => /If you are a Haiku model/.test(l));
  assert.notEqual(haikuAt, -1, 'SKILL.md has the Haiku instruction');
  const block = lines.slice(haikuAt, haikuAt + 6).join(' ');
  assert.match(block, /say so and stop/, 'the instruction says to stop');
  assert.match(block, /\/model sonnet/, 'the instruction names the switch');
  assert.match(block, /Continue only if the user tells you to/, 'it continues only on the user\'s word');
  const ledgerLines = lines.flatMap((l, i) => (/ledger\.mjs|\bLEDGER\s+[a-z-]+/.test(l) ? [i] : []));
  assert.ok(ledgerLines.length > 0, 'the skill has ledger commands to compare against');
  assert.ok(ledgerLines.every((i) => i > haikuAt), `every ledger command comes after line ${haikuAt + 1}; first at ${ledgerLines[0] + 1}`);
});

// ------------------------------------------------------------------ 3. step-down and the model choice

test(`the chosen model is always one of MODELS for valid difficulty and model inputs (HOLDS on random cases, seed ${SEED})`, () => {
  const rnd = mulberry32(SEED);
  const VALID_DIFF = Object.keys(DIFFICULTY_TO_MODEL);
  // '' is left out on purpose: the validator skips falsy values, so it is covered by the todo test below
  const BAD_DIFF = ['easy', 'Lookup', 'HARD', ' hard', 'haiku', 'opus', 'extreme', 'null'];
  const BAD_MODEL = ['Haiku', 'HAIKU', 'haiku ', 'claude-haiku-5-5', 'us.anthropic.claude-haiku-5-5-v1:0', 'fable-2', 'gpt-4', 'constructor'];
  const randWord = () => { let s = ''; const n = 1 + Math.floor(rnd() * 8); for (let k = 0; k < n; k++) s += String.fromCharCode(97 + Math.floor(rnd() * 26)); return s; };
  for (let c = 0; c < 400; c++) {
    const useModel = rnd() < 0.5;
    const item = { id: 'a', title: 't', files: ['a.js'], check: 'true' };
    let expectOk, expectModel;
    if (useModel) {
      // a hand-picked model: accepted only if it is one of MODELS; always needs a reason
      const candidates = [...MODELS, ...BAD_MODEL];
      let m = pick(rnd, candidates);
      if (rnd() < 0.2) m = randWord();
      item.model = m; item.reason = 'property check';
      expectOk = MODELS.includes(m); expectModel = m;
    } else {
      let d = pick(rnd, [...VALID_DIFF, ...BAD_DIFF]);
      if (rnd() < 0.2) d = randWord();
      if (d in {}) continue; // inherited names are covered by the todo test below
      item.difficulty = d;
      expectOk = d in DIFFICULTY_TO_MODEL; expectModel = DIFFICULTY_TO_MODEL[d];
    }
    const where = `seed ${SEED}, case ${c}, item ${JSON.stringify(item)}`;
    let L = null, error = null;
    try { L = planFromInput({ goal: { title: 'x' }, final_check: 'true', items: [item] }, { mode: 'shared' }); }
    catch (e) { error = e; }
    if (!expectOk) {
      assert.ok(error, `invalid input must be refused, ${where}`);
      assert.match(error.message, /difficulty|model/, where);
      continue;
    }
    assert.equal(error, null, `valid input must be accepted, ${where}: ${error?.message}`);
    assert.ok(MODELS.includes(L.items[0].model), `chosen model in MODELS, ${where}: got ${String(L.items[0].model)}`);
    assert.equal(L.items[0].model, expectModel, where);
  }
});

test('TODO: a falsy or inherited-name difficulty or model is accepted and gives a model outside MODELS',
  { todo: 'SWARM-INV: ledger.mjs:156 (difficulty) and :157 (model) validate by truthiness and DIFFICULTY_MODEL lookup, so difficulty "" or "constructor" passes; the model lookup at ledger.mjs:208 then stores a non-model (undefined or a function)' },
  () => {
    const cases = [
      { difficulty: '' }, { difficulty: 'constructor' }, { difficulty: 'toString' }, { difficulty: '__proto__' },
      { model: '', reason: 'x' },
    ];
    for (const extra of cases) {
      let L = null, error = null;
      try { L = planFromInput({ goal: { title: 'x' }, final_check: 'true', items: [{ id: 'a', title: 't', files: ['a.js'], check: 'true', ...extra }] }, { mode: 'shared' }); }
      catch (e) { error = e; }
      if (error) continue; // refused: fine
      const m = L.items[0].model;
      assert.ok(MODELS.includes(m), `${JSON.stringify(extra)} gave model ${typeof m === 'string' ? JSON.stringify(m) : typeof m}, not one of ${MODELS.join(', ')}`);
    }
  });

test('one automatic step-down per role on the same item: the author steps down, then the verifier gets its own (HOLDS on a fixed sequence)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-prop-roles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  const L = planFromInput({ goal: { title: 'x' }, final_check: 'true', items: [{ id: 'a', title: 't', files: ['a.js'], check: 'true' }] }, { mode: 'shared' });
  const i = L.items[0];
  i.model = 'opus'; i.verifier_model = 'opus'; i.model_history = []; i.state = 'building';
  save(dir, L);
  const item = () => load(dir).items[0];
  const setState = (state) => { const cur = load(dir); cur.items[0].state = state; save(dir, cur); };

  // the author fails: opus steps down to sonnet, once
  let out = runCli(['fallback', 'a', '--why', 'quota'], dir).out;
  assert.match(out, /Recorded/, out);
  assert.equal(item().model, 'sonnet', 'author steps down opus -> sonnet');
  assert.equal(item().verifier_model, 'opus', 'the verifier is not touched by the author step');

  // the author is relaunched and works; now the verifier fails: it gets its own automatic step
  setState('checking');
  out = runCli(['fallback', 'a', '--why', 'quota'], dir).out;
  assert.match(out, /Recorded/, `the verifier step is not blocked by the author step: ${out}`);
  assert.equal(item().verifier_model, 'sonnet', 'verifier steps down opus -> sonnet');
  assert.equal(item().model, 'sonnet', 'the author model is unchanged by the verifier step');

  // a second failure for either role is the user's to decide
  setState('building');
  out = runCli(['fallback', 'a', '--why', 'quota'], dir).out;
  assert.match(out, /No automatic fallback left/, out);
  assert.equal(item().state, 'waiting_user');
  assert.equal(item().model, 'sonnet', 'the model is unchanged when the user is asked');
  assert.deepEqual(item().model_history.map((h) => [h.role, h.from, h.to]).sort(),
    [['author', 'opus', 'sonnet'], ['verifier', 'opus', 'sonnet']].sort());
});

test(`a step-down goes one tier at a time, stops at haiku, and never loops (HOLDS on random cases, seed ${SEED})`, (t) => {
  const rnd = mulberry32(SEED);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-prop-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  const CASES = 200;
  for (let c = 0; c < CASES; c++) {
    const role = rnd() < 0.5 ? 'author' : 'verifier';
    const start = pick(rnd, MODELS);
    const L = planFromInput({ goal: { title: 'x' }, final_check: 'true', items: [{ id: 'a', title: 't', files: ['a.js'], check: 'true' }] }, { mode: 'shared' });
    const i = L.items[0];
    i.model = start; i.verifier_model = start; i.model_history = [];
    const where = `seed ${SEED}, case ${c}, role ${role}, start ${start}`;
    i.state = role === 'author' ? 'building' : 'checking';
    if (role === 'verifier') L.run.verifier_model = start;
    save(dir, L);

    // expectation from the chain: one automatic step-down per role, then the user decides
    let model = start, autoUsed = false;
    const calls = 3; // more than the policy allows, so a loop would show
    for (let k = 0; k < calls; k++) {
      const cur = load(dir);
      if (cur.items[0].state === 'waiting_user') break;
      const out = runCli(['fallback', 'a', '--why', 'quota'], dir).out;
      const after = load(dir).items[0];
      const next = CHAIN[CHAIN.indexOf(model) + 1];
      const key = role === 'author' ? 'model' : 'verifier_model';
      if (!next || autoUsed) {
        assert.match(out, /No automatic fallback left/, `${where}, call ${k + 1}: ${out}`);
        assert.equal(after.state, 'waiting_user', where);
        assert.equal(after[key], model, `${where}: the model is unchanged when the user is asked`);
        break;
      }
      assert.match(out, /Recorded/, `${where}, call ${k + 1}: ${out}`);
      assert.ok(MODELS.includes(after[key]), `${where}: stepped to ${after[key]}, not in MODELS`);
      assert.equal(after[key], next, `${where}: one tier down from ${model}`);
      model = next; autoUsed = true;
      // the agent is relaunched: back to the state it was in before the failure
      const back = load(dir);
      back.items[0].state = role === 'author' ? 'building' : 'checking';
      save(dir, back);
    }
    const final = load(dir).items[0];
    assert.equal(final.state, 'waiting_user', `${where}: the loop ends with the user, never another automatic step`);
    assert.ok(MODELS.includes(final[role === 'author' ? 'model' : 'verifier_model']), where);
    assert.ok(final.model_history.filter((h) => h.role === role && h.by !== 'user').length <= 1, `${where}: at most one automatic step-down`);
  }
});
