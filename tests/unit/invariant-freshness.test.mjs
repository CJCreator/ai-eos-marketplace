// Evidence freshness (docs/invariants.md, INV-40 .. INV-45): the tree fingerprint (lib/fingerprint.mjs) that decides
// whether PASS evidence still describes the code (lib/checks.mjs freshness).
//
// The input space is unbounded, so nothing here is a proof. "Bounded" = every tree over the stated file names and
// contents; "random" = seeded (mulberry32) trees. The tracked set is: in a git repository every tracked or untracked,
// non-ignored file outside the root `engineering/` directory; without git the walk of lib/fingerprint.mjs (no
// top-level dot / build directories, no *.log and other artifact extensions).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { freshness } from '../../plugins/ai-eos/scripts/lib/checks.mjs';
import { treeFingerprint } from '../../plugins/ai-eos/scripts/lib/fingerprint.mjs';
import { cleanup, tempDir } from '../helpers/env.mjs';
import { mulberry32 } from '../helpers/explore.mjs';

const dirs = [];
// treeFingerprint of the tree in 'the git fingerprint is unchanged by the framing fix', computed before that fix.
const GIT_PIN = 'git2:ace77a3b9389dd9fbe193931eb39b12bea642d58cd19f35682be6bda89e49ce1';
after(() => dirs.forEach(cleanup));

function tree(files, { git = false } = {}) {
  const dir = tempDir('aieos-fp-');
  dirs.push(dir);
  if (git) {
    spawnSync('git', ['init', '-q'], { cwd: dir });
    spawnSync('git', ['config', 'user.name', 'AI-EOS Test'], { cwd: dir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    spawnSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir });
  }
  put(dir, files);
  return dir;
}
function put(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    if (content === null) { fs.rmSync(full, { force: true }); continue; }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}
const commit = (dir) => { spawnSync('git', ['add', '-A'], { cwd: dir }); spawnSync('git', ['commit', '-qm', 'c'], { cwd: dir }); };
/** Every assignment of `contents` (null = absent) to `names`. */
function allTrees(names, contents) {
  let out = [{}];
  for (const n of names) out = out.flatMap((t) => contents.map((c) => ({ ...t, [n]: c })));
  return out;
}
const sameTree = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NAMES = ['a.js', 'b.js', 'lib/a.js'];

for (const git of [true, false]) {
  const mode = git ? 'git' : 'no git (walk fallback)';
  describe(`INV-40 monotonic, ${mode}: after a write to a tracked file earlier evidence is not fresh`, () => {
    const BASE = { 'a.js': 'one\n', 'b.js': 'two\n', 'lib/a.js': 'three\n' };
    const WRITES = {
      'edit a file': { 'a.js': 'ONE\n' }, 'append to a file': { 'b.js': 'two\n\n' }, 'empty a file': { 'lib/a.js': '' },
      'delete a file': { 'b.js': null }, 'add a file': { 'c.js': 'new\n' }, 'add an empty file': { 'lib/empty.js': '' },
      'move a file (same content, new name)': { 'a.js': null, 'a2.js': 'one\n' }, 'swap two contents': { 'a.js': 'two\n', 'b.js': 'one\n' },
    };
    for (const committed of git ? [false, true] : [false]) {
      test(`8 single writes${committed ? ', starting from a committed tree' : ''}: the fingerprint changes and freshness() is null; undoing the write restores it`, () => {
        const dir = tree(BASE, { git });
        if (committed) commit(dir);
        const before = treeFingerprint(dir);
        const evidence = { tree_fingerprint: before };
        assert.equal(freshness(dir, null, evidence, {}), 'full');
        for (const [name, write] of Object.entries(WRITES)) {
          put(dir, write);
          assert.notEqual(treeFingerprint(dir), before, name);
          assert.equal(freshness(dir, null, evidence, {}), null, name);
          put(dir, Object.fromEntries(Object.keys(write).map((k) => [k, BASE[k] ?? null])));
          assert.equal(treeFingerprint(dir), before, `${name}: undone`);
        }
      });
    }
  });

  describe(`INV-42 fingerprint equal => contents equal, ${mode}`, () => {
    const contents = git ? [null, '', 'x'] : [null, '', 'x', 'y', 'x\n'];
    test(`bounded: every tree over ${NAMES.length} names x ${contents.length} contents (${contents.length ** NAMES.length} trees) has its own fingerprint`, () => {
      const dir = tree({}, { git });
      const seen = new Map();
      for (const t of allTrees(NAMES, contents)) {
        put(dir, t);
        const fp = treeFingerprint(dir);
        assert.ok(!seen.has(fp), `collision: ${JSON.stringify(seen.get(fp))} vs ${JSON.stringify(t)}`);
        seen.set(fp, t);
      }
      assert.equal(seen.size, contents.length ** NAMES.length);
    });
  });
}

describe('INV-42 random (seed 20261205), no git: 40 pairs of trees without NUL bytes (2000 with AIEOS_DEEP=1)', () => {
  test('two different trees never share a fingerprint; identical trees always do', () => {
    const rnd = mulberry32(20261205);
    const names = ['a', 'b', 'ab', 'a/b', 'b/a', 'a b', 'x.js', 'y/x.js'];
    const pieces = ['a', 'b', '\n', ' ', 'a\n', '<missing>', 'é', '/', 'ab'];
    const randomTree = () => {
      const t = {};
      for (const n of names) {
        if (n === 'a' && (t['a/b'] !== undefined)) continue;
        if (rnd() < 0.5) continue;
        if ((n === 'a/b' && t.a !== undefined) || (n === 'b/a' && t.b !== undefined)) continue; // a name is a file or a directory
        let c = '';
        for (let i = Math.floor(rnd() * 4); i > 0; i -= 1) c += pieces[Math.floor(rnd() * pieces.length)];
        t[n] = c;
      }
      return t;
    };
    let different = 0;
    const pairs = process.env.AIEOS_DEEP === '1' ? 2000 : 40;
    for (let i = 0; i < pairs; i += 1) {
      const [x, y] = [randomTree(), rnd() < 0.2 ? null : randomTree()];
      const a = tree(x);
      const b = tree(y ?? x);
      const equal = treeFingerprint(a) === treeFingerprint(b);
      assert.equal(equal, sameTree(x, y ?? x), `${JSON.stringify(x)} vs ${JSON.stringify(y ?? x)}`);
      if (!equal) different += 1;
      cleanup(a); cleanup(b);
    }
    assert.ok(different > pairs / 2);
  });
});

describe('INV-42 counterexamples', () => {
  const A = { a: 'x\0b\0y' };
  const B = { a: 'x', b: 'y' };
  test('two different trees have different fingerprints (walk fallback): {a: "x\\0b\\0y"} vs {a: "x", b: "y"}, full and path-scoped', () => {
    // The original counterexample: hashFiles framed each entry as \0name\0content with no length, so these collided.
    assert.notEqual(treeFingerprint(tree(A)), treeFingerprint(tree(B)));
    assert.notEqual(treeFingerprint(tree(A), { include: ['**'] }), treeFingerprint(tree(B), { include: ['**'] }), 'the path-scoped fingerprint as well');
    assert.notEqual(treeFingerprint(tree(A, { git: true })), treeFingerprint(tree(B, { git: true })), 'the git fingerprint tells them apart');
    // Content that imitates the new framing (lengths, ":" and ";") does not collide either.
    assert.notEqual(treeFingerprint(tree({ a: 'x;1:b1:y' })), treeFingerprint(tree({ a: 'x', b: 'y' })));
    assert.notEqual(treeFingerprint(tree({ a: '' })), treeFingerprint(tree({ a: '-' })));
  });
  test('no git, random trees with NUL bytes and framing characters in names and contents: equal fingerprint <=> equal tree', () => {
    const rnd = mulberry32(20261205);
    const names = ['a', 'b', 'a;1', 'b:2', 'c'];
    const pieces = ['\0', '\0b\0', 'x', 'y', ';', ':', '1:', '-;', '1:b', '\n'];
    const randomTree = () => {
      const t = {};
      for (const n of names) {
        if (rnd() < 0.4) continue;
        let c = '';
        for (let i = Math.floor(rnd() * 4); i > 0; i -= 1) c += pieces[Math.floor(rnd() * pieces.length)];
        t[n] = c;
      }
      return t;
    };
    const pairs = process.env.AIEOS_DEEP === '1' ? 1000 : 40;
    for (let i = 0; i < pairs; i += 1) {
      const [x, y] = [randomTree(), rnd() < 0.2 ? null : randomTree()];
      const a = tree(x);
      const b = tree(y ?? x);
      assert.equal(treeFingerprint(a) === treeFingerprint(b), sameTree(x, y ?? x), `${JSON.stringify(x)} vs ${JSON.stringify(y ?? x)}`);
      cleanup(a); cleanup(b);
    }
  });
  test('the git fingerprint is unchanged by the framing fix (a pinned value)', () => {
    const dir = tree({ 'a.js': 'export const a = 1;\n', 'lib/b.txt': 'x\0b\0y' }, { git: true });
    assert.equal(treeFingerprint(dir), GIT_PIN);
  });
  test('git with `* text=auto`: LF and CRLF versions of a file have the same fingerprint (git hashes the normalised blob)', () => {
    const lf = tree({ '.gitattributes': '* text=auto\n', 'a.txt': 'line\n' }, { git: true });
    const crlf = tree({ '.gitattributes': '* text=auto\n', 'a.txt': 'line\r\n' }, { git: true });
    assert.equal(treeFingerprint(lf), treeFingerprint(crlf));
    // The same write on a committed file: evidence taken before it still counts as fresh.
    commit(lf);
    const before = treeFingerprint(lf);
    put(lf, { 'a.txt': 'line\r\n' });
    assert.equal(freshness(lf, null, { tree_fingerprint: before }, {}), 'full');
    // Without the attribute the two differ.
    assert.notEqual(treeFingerprint(tree({ 'a.txt': 'line\n' }, { git: true })), treeFingerprint(tree({ 'a.txt': 'line\r\n' }, { git: true })));
  });
  test('a byte-level change of a tracked file always changes the git fingerprint', { todo: 'INV-42: under a git clean filter / text=auto, a CRLF<->LF rewrite of a tracked file leaves the fingerprint (and so evidence freshness) unchanged' }, () => {
    const dir = tree({ '.gitattributes': '* text=auto\n', 'a.txt': 'line\n' }, { git: true });
    const before = treeFingerprint(dir);
    put(dir, { 'a.txt': 'line\r\n' });
    assert.notEqual(treeFingerprint(dir), before);
  });
});

describe('INV-41 a commit alone does not change the fingerprint (git)', () => {
  test('untracked -> staged -> committed -> amended message: one fingerprint; HEAD is not part of it', () => {
    const dir = tree({ 'a.js': '1', 'lib/b.js': '2', '.gitignore': 'out/\n' }, { git: true });
    const untracked = treeFingerprint(dir);
    spawnSync('git', ['add', '-A'], { cwd: dir });
    assert.equal(treeFingerprint(dir), untracked, 'staged');
    spawnSync('git', ['commit', '-qm', 'one'], { cwd: dir });
    assert.equal(treeFingerprint(dir), untracked, 'committed');
    spawnSync('git', ['commit', '-q', '--amend', '-m', 'two'], { cwd: dir });
    assert.equal(treeFingerprint(dir), untracked, 'amended');
    spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'empty'], { cwd: dir });
    assert.equal(treeFingerprint(dir), untracked, 'empty commit');
    spawnSync('git', ['checkout', '-q', '-b', 'other'], { cwd: dir });
    assert.equal(treeFingerprint(dir), untracked, 'another branch at the same tree');
  });
  test('a commit of a CHANGE keeps the fingerprint the change already had', () => {
    const dir = tree({ 'a.js': '1' }, { git: true });
    commit(dir);
    put(dir, { 'a.js': '2' });
    const dirty = treeFingerprint(dir);
    commit(dir);
    assert.equal(treeFingerprint(dir), dirty);
  });
});

describe('INV-43 what the fingerprint deliberately leaves out (writes that keep evidence fresh)', () => {
  test('git: the root engineering/ directory, git-ignored files and the executable bit', () => {
    const dir = tree({ 'a.js': '1', '.gitignore': 'out/\n*.gen.js\n' }, { git: true });
    commit(dir);
    const before = treeFingerprint(dir);
    put(dir, { 'engineering/plan.md': '# plan', 'out/bundle.js': 'x', 'src/api.gen.js': 'x' });
    fs.chmodSync(path.join(dir, 'a.js'), 0o755);
    assert.equal(treeFingerprint(dir), before);
    put(dir, { 'src/engineering/notes.md': 'x' });
    assert.notEqual(treeFingerprint(dir), before, 'only the ROOT engineering/ is left out');
  });
  test('no git: root-level engineering/, build output and dot directories, and artifact extensions', () => {
    const dir = tree({ 'a.js': '1' });
    const before = treeFingerprint(dir);
    put(dir, { 'engineering/plan.md': 'x', 'build/x.js': 'x', 'dist/x.js': 'x', '.cache/x': 'x', 'run.log': 'x', 'src/x.pyc': 'x', 'src/node_modules/m/index.js': 'x' });
    assert.equal(treeFingerprint(dir), before);
    put(dir, { 'src/build/gen.js': 'x' });
    assert.notEqual(treeFingerprint(dir), before, 'a nested build/ directory is source');
  });
});

describe('INV-44 scoped fingerprints', () => {
  for (const git of [true, false]) {
    test(`${git ? 'git' : 'no git'}: include changes exactly with the included files; exclude ignores exactly the excluded files`, () => {
      const dir = tree({ 'src/a/x.js': '1', 'src/b/y.js': '2', 'README.md': 'r' }, { git });
      const inc = () => treeFingerprint(dir, { include: ['src/a/**'] });
      const exc = () => treeFingerprint(dir, { exclude: ['src/b/**'] });
      const [i0, e0, full] = [inc(), exc(), treeFingerprint(dir)];
      assert.equal(treeFingerprint(dir, {}), full);
      assert.equal(treeFingerprint(dir, { include: [], exclude: [] }), full, 'no scope = the full fingerprint');
      put(dir, { 'src/b/y.js': '22' });
      assert.deepEqual([inc(), exc()], [i0, e0], 'a write outside include / inside exclude');
      put(dir, { 'README.md': 'rr' });
      assert.equal(inc(), i0);
      assert.notEqual(exc(), e0);
      put(dir, { 'src/a/x.js': '11' });
      assert.notEqual(inc(), i0);
    });
  }
});

describe('INV-45 determinism', () => {
  test('the fingerprint does not depend on creation order or on the directory', () => {
    for (const git of [true, false]) {
      const a = tree({ 'a.js': '1', 'b.js': '2', 'lib/c.js': '3' }, { git });
      const b = tree({ 'lib/c.js': '3', 'b.js': '2', 'a.js': '1' }, { git });
      assert.equal(treeFingerprint(a), treeFingerprint(b));
      assert.equal(treeFingerprint(a), treeFingerprint(a));
      assert.match(treeFingerprint(a), git ? /^git2:[0-9a-f]{64}$/ : /^fs2:[0-9a-f]{64}$/);
    }
  });
});
