// P13 (67d2b6a, 6fca710): sibling-worktree detection holds through a symlink alias (macOS /var -> /private/var, a Windows
// 8.3 short name or junction). Whether the session root, the registered worktree paths or the path a tool call names are
// spelled through an alias or not, siblingWorktreeOf names the same sibling as it does on real paths (lib/worktree.mjs).
// The project-offset half of the fix (mainRootOf/projectIn) needs real git worktrees; it is covered by the existing
// worktree regression test and is not repeated here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { normalizeAbs } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { siblingWorktreeOf } from '../../plugins/ai-eos/scripts/lib/worktree.mjs';
import { array, bool, forAll, pick, record } from '../helpers/prop.mjs';
import { cleanup, tempDir } from '../helpers/env.mjs';

let base;
const NAMES = ['main', 'wt1', 'wt2', 'other'];
const real = (n) => `${base}/${n === 'main' ? 'repo' : n === 'other' ? 'unrelated' : `repo-aieos-${n}`}`;
const alias = (n) => `${base}/alias-${n}`;

before(() => {
  base = normalizeAbs(fs.realpathSync(tempDir('aieos-prop-wt-')));
  for (const n of NAMES) {
    fs.mkdirSync(`${real(n)}/engineering/.ai-eos`, { recursive: true });
    fs.mkdirSync(`${real(n)}/src`, { recursive: true });
    fs.symlinkSync(real(n), alias(n), 'dir');
  }
});
after(() => cleanup(base));

const input = record({
  session: pick(['main', 'wt1']), // the checkout the session runs in
  sessionAlias: bool(),
  registryAlias: array(bool(), { minLength: 2, maxLength: 2 }), // how the registry spells wt1 and wt2
  pointerAlias: bool(), // how a worktree's pointer spells the main root
  target: pick(NAMES),
  targetAlias: bool(),
  tail: pick(['', 'src', 'src/a.js', 'engineering/x.md', 'new/dir/f.txt']),
});

test('P13 siblingWorktreeOf gives the same answer through aliases as on real paths (400 runs)', () => {
  forAll(input, ({ session, sessionAlias, registryAlias, pointerAlias, target, targetAlias, tail }) => {
    const spell = (n, a) => (a ? alias(n) : real(n));
    fs.writeFileSync(`${real('main')}/engineering/.ai-eos/worktrees.json`, JSON.stringify({ worktrees: [
      { name: 'wt1', path: spell('wt1', registryAlias[0]) }, { name: 'wt2', path: spell('wt2', registryAlias[1]) },
    ] }));
    for (const n of ['wt1', 'wt2']) fs.writeFileSync(`${real(n)}/engineering/.ai-eos/worktree.json`, JSON.stringify({ name: n, main_root: spell('main', pointerAlias) }));
    const root = spell(session, sessionAlias);
    const abs = `${spell(target, targetAlias)}${tail ? `/${tail}` : ''}`;
    // On real paths: the target's own checkout, unless it is the session's, or not a registered checkout at all.
    const expected = target === session || target === 'other' ? null : target;
    const got = siblingWorktreeOf(root, abs);
    assert.equal(got?.name ?? null, expected, `siblingWorktreeOf(${root}, ${abs})`);
  }, { runs: 400 });
});
