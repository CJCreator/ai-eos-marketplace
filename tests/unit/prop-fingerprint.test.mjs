// B06 (9566624): the tree fingerprint is content-only (lib/fingerprint.mjs treeFingerprint, git mode). A commit of an
// unchanged tree never changes it (HEAD is not part of it); an edit to any non-ignored file changes it, including a
// file under a directory named like a build output (build/, out/, coverage/ …), which is no longer dropped by name.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { treeFingerprint } from '../../plugins/ai-eos/scripts/lib/fingerprint.mjs';
import { array, forAll, int, map, pick, record, string, tuple } from '../helpers/prop.mjs';
import { cleanup, tempProject } from '../helpers/env.mjs';

let dir;
before(() => { dir = tempProject('node-web'); });
after(() => cleanup(dir));

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.email=prop@example.invalid', '-c', 'user.name=prop', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

// Paths under directory names the old fingerprint skipped (build, out, coverage, target, .next …) and plain ones.
const file = map(tuple(pick(['src', 'src/build', 'build', 'lib/out', 'coverage', 'pkg/target', 'app/.next', 'src/__pycache__x', 'docs']), pick(['a.js', 'b.ts', 'c.txt', 'x.py'])), ([d, f]) => `${d}/${f}`);

test('B06 a commit never changes the fingerprint; an edit to any non-ignored file does (8 runs: each commits)', () => {
  const input = record({
    files: array(tuple(file, string({ chars: 'abc\n ', maxLength: 10 })), { minLength: 1, maxLength: 4 }),
    edit: int(0, 3),
    addition: string({ chars: 'xyz', minLength: 1, maxLength: 3 }),
    mode: pick(['before-commit', 'after-commit']),
  });
  forAll(input, ({ files, edit, addition, mode }) => {
    for (const [rel, content] of files) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const before = treeFingerprint(dir);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'prop');
    assert.equal(treeFingerprint(dir), before, 'a commit of the same content changed the fingerprint');
    const [rel] = files[edit % files.length];
    const committed = treeFingerprint(dir);
    fs.appendFileSync(path.join(dir, rel), addition);
    const edited = treeFingerprint(dir);
    assert.notEqual(edited, committed, `an edit to ${rel} left the fingerprint unchanged`);
    if (mode === 'after-commit') {
      git('add', '-A');
      git('commit', '-q', '-m', 'prop edit');
      assert.equal(treeFingerprint(dir), edited, 'committing the edit changed the fingerprint');
    }
  }, { runs: 8, shrinkBudget: 10 });
});
