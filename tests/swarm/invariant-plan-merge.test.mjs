// Checks four swarm ledger invariants against the real code in plugins/swarm-orchestrator/scripts/ledger.mjs.
//   1. Plans with a dependency cycle (or a self-loop, or an unknown id) are refused; acyclic plans get waves in order.
//   2. File ownership: filesOverlap and owns agree with the documented reading (a folder owns what is under it).
//   3. Read-only commands never write under .swarm/.
//   4. The merge question is asked once, and comes before the merge (bounded model check over the real CLI).
// Random cases use mulberry32 with a fixed seed, overridable with PROP_SEED. A failing case prints its seed and input.
// Counterexamples are marked { todo: 'SWARM-INV: ...' }: the test still asserts the invariant, so it turns green when fixed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runCli, planFromInput, filesOverlap, owns, MERGE_TURN_MARK,
} from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';
import { explore, mulberry32 } from '../helpers/explore.mjs';

// The ledger looks at these; make sure the developer's shell does not leak in.
delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const SEED = Number(process.env.PROP_SEED ?? 20260605);
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-inv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const must = (r) => { assert.equal(r.code, 0, r.out); return r.out; };
const sh = (dir, ...argv) => runCli(argv, dir);

// ------------------------------------------------------------------ 1. plans, cycles and waves

const FILE_POOL = ['src/a.js', 'src/b.js', 'src/email/', 'src/email/x.js', 'src/webhook/**', 'docs/', 'docs/readme.md', 'lib', 'lib/util.js', 'test/t.js'];

// A plan with random "needs" edges. Self-loops and unknown ids are rare but present.
function randomPlan(r) {
  const n = 2 + Math.floor(r() * 5); // 2 to 6 items
  const ids = Array.from({ length: n }, (_, k) => `item-${k}`);
  const items = ids.map((id) => ({
    id,
    title: `Title for ${id}`,
    files: Array.from({ length: 1 + Math.floor(r() * 2) }, () => pick(r, FILE_POOL)),
    check: 'npm test',
  }));
  items.forEach((it, j) => {
    const needs = [];
    for (let i = 0; i < n; i++) if (r() < (i === j ? 0.03 : 0.2)) needs.push(ids[i]);
    if (r() < 0.05) needs.push('nowhere');
    if (needs.length) it.needs = needs;
  });
  return { goal: { title: 'Random plan for invariant checks' }, items };
}

// Independent oracle for "is this plan refused, and what must each item wait for?".
// The wait set is the plan's "needs" plus every earlier item whose files overlap (the code's own rule for clashes).
function graphOf(items) {
  const ids = new Set(items.map((i) => i.id));
  for (const it of items) {
    for (const d of it.needs ?? []) {
      if (!ids.has(d)) return { error: 'unknown', pred: null };
      if (d === it.id) return { error: 'self', pred: null };
    }
  }
  const pred = new Map(items.map((it) => [it.id, new Set(it.needs ?? [])]));
  for (let j = 0; j < items.length; j++) {
    for (let i = 0; i < j; i++) {
      if (items[i].files.some((a) => items[j].files.some((b) => filesOverlap(a, b)))) pred.get(items[j].id).add(items[i].id);
    }
  }
  // Peel off items whose waits are all done. Whatever is left is on a cycle.
  const done = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const it of items) {
      if (!done.has(it.id) && [...pred.get(it.id)].every((d) => done.has(d))) { done.add(it.id); changed = true; }
    }
  }
  return { error: done.size < items.length ? 'cycle' : null, pred };
}

const REFUSED = (e) => /not ready|has a loop/.test(e.message);

test('SWARM-INV 1: planFromInput and init refuse every plan with a cycle, self-loop or unknown id, and accept every acyclic one (HOLDS on 300 random cases)', (t) => {
  const r = mulberry32(SEED + 1);
  const dir = tmpDir(t);
  const planFile = path.join(dir, 'plan.json');
  const tally = { accepted: 0, cycle: 0, self: 0, unknown: 0 };
  for (let k = 0; k < 300; k++) {
    const plan = randomPlan(r);
    const { error, pred } = graphOf(plan.items);
    const ctx = `seed ${SEED}, case ${k}, plan ${JSON.stringify(plan.items)}`;

    // (a) the pure planner
    if (error) {
      tally[error] += 1;
      assert.throws(() => planFromInput(plan, {}), REFUSED, `planFromInput accepted a ${error} plan; ${ctx}`);
    } else {
      tally.accepted += 1;
      const L = planFromInput(plan, {});
      const wave = Object.fromEntries(L.items.map((i) => [i.id, i.wave]));
      for (const it of L.items) {
        assert.deepEqual([...it.after].sort(), [...pred.get(it.id)].sort(), `after set of ${it.id}; ${ctx}`);
        for (const d of it.after) assert.ok(wave[it.id] > wave[d], `${it.id} (wave ${wave[it.id]}) is not later than its wait ${d} (wave ${wave[d]}); ${ctx}`);
      }
    }

    // (b) the same plan through init, the command the coordinator runs
    fs.rmSync(path.join(dir, '.swarm'), { recursive: true, force: true });
    fs.writeFileSync(planFile, JSON.stringify(plan));
    const res = sh(dir, 'init', '--plan', planFile);
    if (error) {
      assert.equal(res.code, 1, `init accepted a ${error} plan: ${res.out}; ${ctx}`);
      assert.match(res.out, /not ready|has a loop/, ctx);
    } else {
      assert.equal(res.code, 0, `init refused an acyclic plan: ${res.out}; ${ctx}`);
    }
  }
  assert.ok(tally.accepted >= 50 && tally.cycle >= 20, `coverage too thin for seed ${SEED}: ${JSON.stringify(tally)}`);
  t.diagnostic(`cases: ${JSON.stringify(tally)}`);
});

test('SWARM-INV 1: fixed cases: a 2-cycle, a 3-cycle and a self-loop are refused with a loop message; an unknown need is refused', () => {
  const item = (id, needs) => ({ id, title: `T ${id}`, files: [`src/${id}/`], check: 'npm test', ...(needs && { needs }) });
  const plan = (items) => ({ goal: { title: 'Fixed cases for the loop check' }, items });
  assert.throws(() => planFromInput(plan([item('a', ['b']), item('b', ['a'])]), {}), REFUSED);
  assert.throws(() => planFromInput(plan([item('a', ['b']), item('b', ['c']), item('c', ['a'])]), {}), REFUSED);
  assert.throws(() => planFromInput(plan([item('a', ['a']), item('b')]), {}), /cannot need itself/);
  assert.throws(() => planFromInput(plan([item('a', ['zz']), item('b')]), {}), /which is not in the plan/);
  // Overlapping files order the items (b after a) and that is not a loop:
  const L = planFromInput(plan([{ ...item('a'), files: ['src/x/'] }, { ...item('b'), files: ['src/x/y.js'] }]), {});
  assert.deepEqual(L.items.map((i) => [i.id, i.wave]), [['a', 1], ['b', 2]]);
});

test('SWARM-INV 1: an "after" list in a plan is refused when it names an unknown id (COUNTEREXAMPLE: the key is ignored, so the order is dropped silently)', {
  todo: 'SWARM-INV: the plan key is "needs"; an "after" key is silently ignored, so an unknown id in "after" is not refused and the ordering is lost (plan item a with after:["zz"] was accepted with needs [] and after [])',
}, () => {
  const plan = { goal: { title: 'After key is ignored today' }, items: [{ id: 'a', title: 'A', files: ['src/a/'], check: 'npm test', after: ['zz'] }] };
  assert.throws(() => planFromInput(plan, {}), REFUSED, 'an "after" list naming "zz" was accepted');
});

// ------------------------------------------------------------------ 2. file ownership

const SEG = ['src', 'lib', 'email', 'Email', 'a', 'b.js', 'docs', 'x'];
const randPath = (r) => Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(r, SEG)).join('/');

// A plan entry: a concrete path, or a folder or glob in one of the forms the code documents or tolerates.
function randEntry(r) {
  const p = randPath(r);
  const k = r();
  if (k < 0.5) return p;
  if (k < 0.6) return `${p}/`;
  if (k < 0.7) return `${p}/**`;
  if (k < 0.8) return `${p}/*`;
  if (k < 0.85) return `./${p}`;
  if (k < 0.9) return p.replace(/\//g, '\\');
  if (k < 0.95) return `${pick(r, SEG)}/*/${pick(r, SEG)}`; // a wildcard in the middle: cut at the wildcard
  return '**'; // the whole project
}

// Oracle, from the code's own comments: normalise (no "./", "\" as "/"), cut at the first wildcard, compare folder by folder.
const segsOf = (p) => {
  const out = [];
  for (const seg of String(p).trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').split('/')) {
    if (seg === '') continue;
    if (/[*?[\]{}]/.test(seg)) break;
    out.push(seg.toLowerCase());
  }
  return out;
};
const isPrefix = (a, b) => a.length <= b.length && a.every((x, k) => x === b[k]);
const oracleOverlap = (a, b) => isPrefix(segsOf(a), segsOf(b)) || isPrefix(segsOf(b), segsOf(a));
const oracleOwns = (files, rel) => files.some((f) => isPrefix(segsOf(f), segsOf(rel)));

test('SWARM-INV 2: filesOverlap is symmetric, a path overlaps itself, and it matches the folder-by-folder reading (HOLDS on 400 random pairs)', () => {
  const r = mulberry32(SEED + 2);
  for (let k = 0; k < 400; k++) {
    const a = randEntry(r), b = randEntry(r);
    const ctx = `seed ${SEED}, case ${k}: ${JSON.stringify([a, b])}`;
    assert.equal(filesOverlap(a, b), filesOverlap(b, a), `not symmetric; ${ctx}`);
    assert.equal(filesOverlap(a, a), true, `a path does not overlap itself; ${ctx}`);
    assert.equal(filesOverlap(a, b), oracleOverlap(a, b), `disagrees with the folder reading; ${ctx}`);
  }
});

test('SWARM-INV 2: owns agrees with the folder reading, and whatever an item owns overlaps its entries (HOLDS on 400 random cases)', () => {
  const r = mulberry32(SEED + 3);
  for (let k = 0; k < 400; k++) {
    const files = Array.from({ length: 1 + Math.floor(r() * 3) }, () => randEntry(r));
    const rel = randPath(r); // a concrete path, as the safety hook passes it
    const ctx = `seed ${SEED}, case ${k}: files ${JSON.stringify(files)}, path ${rel}`;
    assert.equal(owns(files, rel), oracleOwns(files, rel), `owns disagrees with the folder reading; ${ctx}`);
    for (const f of files) if (owns([f], rel)) assert.equal(filesOverlap(f, rel), true, `owns but no overlap for ${f}; ${ctx}`);
  }
});

test('SWARM-INV 2: a parent folder overlaps and owns its children, a child never owns its parent, and "email" is not "emailx" (HOLDS on 300 random folders)', () => {
  const r = mulberry32(SEED + 4);
  for (let k = 0; k < 300; k++) {
    const p = randPath(r);
    const child = `${p}/${pick(r, SEG)}/${pick(r, SEG)}`;
    const ctx = `seed ${SEED}, case ${k}: parent ${p}, child ${child}`;
    assert.equal(filesOverlap(p, child), true, `parent does not overlap child; ${ctx}`);
    assert.equal(filesOverlap(child, p), true, `child does not overlap parent; ${ctx}`);
    assert.equal(owns([p], child), true, `parent does not own child; ${ctx}`);
    assert.equal(owns([child], p), false, `child owns its parent; ${ctx}`);
    assert.equal(filesOverlap(p, `${p}x`), false, `folder "${p}" overlaps the sibling "${p}x"; ${ctx}`);
  }
});

test('SWARM-INV 2: a "." segment in the middle of a path is the same folder (COUNTEREXAMPLE: "src/./email" does not overlap "src/email/x.js")', {
  todo: 'SWARM-INV: normFile strips "./" only at the start (ledger.mjs:86), so "src/./email" is a different folder from "src/email/x.js"; two items with those files get the same wave and can be built together',
}, () => {
  assert.equal(filesOverlap('src/./email', 'src/email/x.js'), true, 'items owning src/./email and src/email/x.js were judged not to clash');
  assert.equal(owns(['src/./email'], 'src/email/x.js'), true, 'owns() does not match "src/./email" against "src/email/x.js"');
});

// ------------------------------------------------------------------ 3. read-only commands never write

const PLAN = {
  goal: { title: 'Two independent items' },
  items: [
    { id: 'a', title: 'Item A', files: ['src/a/'], check: 'npm test -- a' },
    { id: 'b', title: 'Item B', files: ['src/b/'], check: 'npm test -- b' },
  ],
};
const writeJson = (file, v) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v)); };
const planAt = (dir, name = 'plan.json') => { writeJson(path.join(dir, name), PLAN); return path.join(dir, name); };

// Each ledger state the brief names, built with the real commands (shared folder, no .git).
const STATES = {
  fresh: () => {},
  'session stamp only (no ledger, no .gitignore)': (dir) => {
    fs.mkdirSync(path.join(dir, '.swarm'));
    fs.writeFileSync(path.join(dir, '.swarm', '.session'), 'session-1');
  },
  'mid-run (item a building)': (dir) => {
    must(sh(dir, 'init', '--plan', planAt(dir)));
    must(sh(dir, 'start', 'a', '--agent', 'w1'));
  },
  'mid-run (item a checking)': (dir) => {
    must(sh(dir, 'init', '--plan', planAt(dir)));
    must(sh(dir, 'start', 'a', '--agent', 'w1'));
    must(sh(dir, 'built', 'a', '--report', 'done', '--branch', 'swarm/a'));
    must(sh(dir, 'review', 'a', '--agent', 'v1'));
  },
  waiting_user: (dir) => {
    must(sh(dir, 'init', '--plan', planAt(dir)));
    must(sh(dir, 'wait', '--run', '--question', 'Keep going?'));
  },
  done: (dir) => {
    must(sh(dir, 'init', '--plan', planAt(dir)));
    for (const [id, n] of [['a', 1], ['b', 2]]) {
      must(sh(dir, 'start', id, '--agent', `w${n}`));
      must(sh(dir, 'built', id, '--report', 'done', '--branch', `swarm/${id}`));
      must(sh(dir, 'review', id, '--agent', 'v1'));
      must(sh(dir, 'verdict', id, '--pass', '--command', 'npm test', '--output', 'ok'));
    }
    must(sh(dir, 'final', '--skip', '--why', 'no whole-plan check in this test'));
    must(sh(dir, 'finish'));
  },
};

// Every file and folder under .swarm/, with its bytes and mtime.
function snapshot(dir) {
  const root = path.join(dir, '.swarm');
  if (!fs.existsSync(root)) return null;
  const out = {};
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      const rel = path.relative(root, f).split(path.sep).join('/');
      const st = fs.statSync(f);
      if (e.isDirectory()) { out[`${rel}/`] = { mtime: st.mtimeMs }; walk(f); } else out[rel] = { bytes: fs.readFileSync(f, 'utf8'), mtime: st.mtimeMs };
    }
  };
  walk(root);
  return out;
}

// Set every mtime to a fixed past instant, so any write shows as a changed mtime even within one millisecond.
function pinMtimes(dir) {
  const root = path.join(dir, '.swarm');
  if (!fs.existsSync(root)) return;
  const past = new Date('2000-01-01T00:00:00Z');
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) walk(f);
      fs.utimesSync(f, past, past);
    }
    fs.utimesSync(p, past, past);
  };
  walk(root);
}

const READ_ONLY_CALLS = (dir) => ({
  status: ['status'],
  next: ['next'],
  claim: ['claim', 'a'],
  consent: ['consent'],
  leftovers: ['leftovers'],
  preview: ['preview', '--plan', planAt(dir, 'preview.json')],
});

for (const [state, setup] of Object.entries(STATES)) {
  if (state.startsWith('session stamp')) continue; // covered by its own test below
  test(`SWARM-INV 3: read-only commands leave .swarm/ byte-identical with the same mtimes, state "${state}" (HOLDS on 6 commands)`, (t) => {
    const dir = tmpDir(t);
    setup(dir);
    const calls = READ_ONLY_CALLS(dir);
    for (const [name, argv] of Object.entries(calls)) {
      pinMtimes(dir);
      const before = snapshot(dir);
      sh(dir, ...argv);
      assert.deepEqual(snapshot(dir), before, `${name} wrote under .swarm/ in state "${state}"`);
    }
  });
}

test('SWARM-INV 3: read-only commands leave the folder alone when there is no swarm folder yet (HOLDS for status, next, claim, consent, leftovers, preview)', (t) => {
  const dir = tmpDir(t);
  const calls = READ_ONLY_CALLS(dir);
  for (const [name, argv] of Object.entries(calls)) {
    sh(dir, ...argv);
    assert.equal(fs.existsSync(path.join(dir, '.swarm')), false, `${name} created .swarm/ in an empty folder`);
  }
});

test('SWARM-INV 3: claim is read-only: it writes nothing, and it does not record that a worker has claimed the item', (t) => {
  const dir = tmpDir(t);
  STATES['mid-run (item a building)'](dir);
  pinMtimes(dir);
  const before = snapshot(dir);
  const first = sh(dir, 'claim', 'a');
  const second = sh(dir, 'claim', 'a');
  assert.equal(first.code, 0);
  assert.equal(second.code, 0, 'a second claim of the same item was refused, so claim records something');
  assert.deepEqual(snapshot(dir), before, 'claim wrote under .swarm/');
});

test('SWARM-INV 3: preview leaves a session-stamped folder alone (COUNTEREXAMPLE: preview writes .swarm/.gitignore into a folder that has only .swarm/.session)', {
  todo: 'SWARM-INV: preview (ledger.mjs:613-614) writes .swarm/.gitignore when the folder exists without one. The session hook creates .swarm/.session without a .gitignore (safety-hook.mjs:262-263), so a READ_ONLY command writes. The write is deliberate in the code, so the question is whether preview belongs in READ_ONLY',
}, (t) => {
  const dir = tmpDir(t);
  STATES['session stamp only (no ledger, no .gitignore)'](dir);
  pinMtimes(dir);
  const before = snapshot(dir);
  sh(dir, 'preview', '--plan', planAt(dir, 'preview.json'));
  assert.deepEqual(snapshot(dir), before, 'preview wrote .swarm/.gitignore');
});

// ------------------------------------------------------------------ 4. the merge question

// The explore harness drives the real CLI. Each state is a ledger plus whether the turn mark exists. A step writes
// that state into one temp folder, runs one command through runCli, and reads the result back.
const MERGE_OPS = ['ask', 'approve', 'decline', 'turn', 'merged'];

function mergeWorld(t) {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, '.git')); // an empty .git folder: init picks git mode
  must(sh(dir, 'init', '--plan', planAt(dir)));
  for (const [id, n] of [['a', 1], ['b', 2]]) {
    must(sh(dir, 'start', id, '--agent', `w${n}`));
    must(sh(dir, 'built', id, '--report', 'done', '--branch', `swarm/${id}`));
    must(sh(dir, 'review', id, '--agent', 'v1'));
    must(sh(dir, 'verdict', id, '--pass', '--command', 'npm test', '--output', 'ok'));
  }
  return dir;
}

// Runs one operation from state s in the world folder. Returns the next state, with the ghost fields the invariants read.
// The ghost fields record what the harness saw succeed: pendingAsk (an ask-merge succeeded and no answer yet),
// turnAfterAsk (a turn mark was written after that ask), answered, approved, declined, everAsked.
// The turn op writes the mark unconditionally. The real hook writes it only while the question is open, so this is a superset.
function step(dir, s, op) {
  const swarm = path.join(dir, '.swarm');
  const markFile = path.join(swarm, MERGE_TURN_MARK);
  fs.mkdirSync(swarm, { recursive: true });
  fs.writeFileSync(path.join(swarm, 'ledger.json'), JSON.stringify(s.L));
  if (s.mark) fs.writeFileSync(markFile, 'turn'); else fs.rmSync(markFile, { force: true });

  const pre = {
    pendingAsk: s.g.pendingAsk, turnAfterAsk: s.g.turnAfterAsk, answered: s.g.answered, approved: s.g.approved,
    asked: s.L.run.merge.asked, mark: s.mark,
  };
  let ok = true;
  if (op === 'turn') {
    fs.writeFileSync(markFile, 'turn');
  } else {
    const argv = {
      ask: ['ask-merge', '--question', 'Merge into your branch?'],
      approve: ['approve-merge', '--words', 'yes, merge it'],
      decline: ['decline-merge', '--words', 'no, leave it'],
      merged: ['merged', 'a'],
    }[op];
    ok = sh(dir, ...argv).code === 0;
  }
  const L = JSON.parse(fs.readFileSync(path.join(swarm, 'ledger.json'), 'utf8'));
  const mark = fs.existsSync(markFile);
  const g = { ...s.g };
  if (op === 'turn' && g.pendingAsk) g.turnAfterAsk = true;
  if (ok && op === 'ask') { g.pendingAsk = true; g.turnAfterAsk = false; g.everAsked = true; }
  if (ok && (op === 'approve' || op === 'decline')) {
    g.pendingAsk = false; g.turnAfterAsk = false; g.answered = true;
    if (op === 'approve') g.approved = true; else g.declined = true;
  }
  return { L, mark, g, last: { op, ok, pre } };
}

const INVARIANTS = [
  {
    name: 'approve-merge succeeds only after ask-merge and a later turn mark',
    check: (s) => !(s.last?.op === 'approve' && s.last?.ok)
      || (s.last.pre.pendingAsk && s.last.pre.turnAfterAsk && s.last.pre.mark && s.last.pre.asked) || 'approve-merge succeeded without an open ask and a later turn mark',
  },
  {
    name: 'decline-merge succeeds only after ask-merge and a later turn mark',
    check: (s) => !(s.last?.op === 'decline' && s.last?.ok)
      || (s.last.pre.pendingAsk && s.last.pre.turnAfterAsk && s.last.pre.mark && s.last.pre.asked) || 'decline-merge succeeded without an open ask and a later turn mark',
  },
  {
    name: 'ask-merge cannot be recorded twice while unanswered',
    check: (s) => !(s.last?.op === 'ask' && s.last?.ok && s.last.pre.pendingAsk) || 'ask-merge was recorded again while the question was open',
  },
  {
    name: 'approve-merge and decline-merge cannot both succeed',
    check: (s) => !(s.g.approved && s.g.declined) || 'approve-merge and decline-merge both succeeded in one run',
  },
  {
    name: 'the merge question is asked once (after an answer, no second ask)',
    check: (s) => !(s.last?.op === 'ask' && s.last?.ok && s.last.pre.answered) || 'ask-merge was recorded again after the user had answered',
  },
  {
    name: 'a merge happens only after approval',
    check: (s) => !(s.last?.op === 'merged' && s.last?.ok && !s.last.pre.approved) || 'merged succeeded without an approval',
  },
];

// The state key includes the last step, so each invariant (which reads the last step) is checked on every transition.
const keyOf = (s) => JSON.stringify({
  status: s.L.run.status,
  merge: s.L.run.merge,
  fc: s.L.run.final_check.state,
  merged: s.L.items.map((i) => i.merged),
  mark: s.mark,
  g: s.g,
  last: s.last,
});

function runMergeModel(t, maxDepth) {
  const dir = mergeWorld(t);
  const L0 = JSON.parse(fs.readFileSync(path.join(dir, '.swarm', 'ledger.json'), 'utf8'));
  const initial = {
    L: L0,
    mark: false,
    g: { pendingAsk: false, turnAfterAsk: false, answered: false, approved: false, declined: false, everAsked: false },
    last: null,
  };
  return explore({
    initial,
    actions: (s) => MERGE_OPS.map((op) => ({ label: op, next: step(dir, s, op) })),
    invariants: INVARIANTS,
    key: keyOf,
    maxDepth,
    maxStates: 20000,
  });
}

const boundedMerge = new Map();
const merge = (t, depth) => {
  if (!boundedMerge.has(depth)) boundedMerge.set(depth, runMergeModel(t, depth));
  return boundedMerge.get(depth);
};

// The model is finite and fully explored (complete), so a clean result is PROVED for the model, not just up to a bound.
const holds = (name) => {
  test(`SWARM-INV 4: ${name} (PROVED for model: every reachable state of the real CLI over ask, approve, decline, turn, merged)`, (t) => {
    const res = merge(t, Infinity);
    assert.equal(res.complete, true, `the model was not fully explored (${res.states} states)`);
    const v = res.violations.find((x) => x.invariant === name);
    assert.equal(v, undefined, v && `${v.reason}; shortest trace: ${v.trace.join(' -> ')}`);
  });
};

holds(INVARIANTS[0].name);
holds(INVARIANTS[1].name);
holds(INVARIANTS[2].name);
holds(INVARIANTS[5].name);

test('SWARM-INV 4: approve-merge and decline-merge cannot both succeed (COUNTEREXAMPLE, shortest: ask, turn, decline, ask, turn, approve)', {
  todo: 'SWARM-INV: ask-merge (ledger.mjs:893-904) does not refuse once the user has answered, so a second ask resets merge.approved or merge.declined and the other answer then succeeds. Shortest trace found: ask-merge, turn, approve-merge, ask-merge, turn, decline-merge. Both answers succeed in one run, and each new ask silently replaces the earlier answer',
}, (t) => {
  const v = merge(t, 6).violations.find((x) => x.invariant === INVARIANTS[3].name);
  assert.equal(v, undefined, v && `${v.reason}; shortest trace: ${v.trace.join(' -> ')}`);
});

test('SWARM-INV 4: the merge question is asked once (COUNTEREXAMPLE, shortest: ask, turn, approve, ask)', {
  todo: 'SWARM-INV: ask-merge can be recorded again after an answer (only an open question is refused, ledger.mjs:894-899). Trace: ask-merge, turn, approve-merge, ask-merge',
}, (t) => {
  const v = merge(t, 6).violations.find((x) => x.invariant === INVARIANTS[4].name);
  assert.equal(v, undefined, v && `${v.reason}; shortest trace: ${v.trace.join(' -> ')}`);
});

test('SWARM-INV 4: merge model, unbounded: is the explored state space finite and fully covered? (PROVED for model if complete)', (t) => {
  const res = runMergeModel(t, Infinity);
  t.diagnostic(`unbounded: states ${res.states}, edges ${res.edges}, depth ${res.depth}, complete ${res.complete}`);
  assert.equal(res.complete, true, `not fully explored: ${res.states} states`);
});
