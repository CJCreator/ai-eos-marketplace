// Unit tests: a commit does not stale evidence (lib/fingerprint.mjs, 1.11.0). A PASS recorded on a working tree keeps its
// fingerprint after `git add -A && git commit` of that same tree; an edit still changes it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { treeFingerprint } from '../../plugins/ai-eos/scripts/lib/fingerprint.mjs';
import { cleanup, tempDir, write } from '../helpers/env.mjs';

let dir;
const git = (...args) => {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

before(() => {
  dir = tempDir('aieos-fingerprint-');
  git('init', '-q');
  git('config', 'user.name', 'AI-EOS Test');
  git('config', 'user.email', 'test@example.com');
  write(dir, 'src/a.js', 'export const a = 1;\n');
  write(dir, 'README.md', '# demo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
});
after(() => cleanup(dir));

test('a commit leaves the fingerprint of an untracked and a modified file unchanged', () => {
  write(dir, 'src/b.js', 'export const b = 2;\n'); // untracked
  write(dir, 'src/a.js', 'export const a = 3;\n'); // tracked, modified
  const pass = treeFingerprint(dir);
  git('add', '-A');
  git('commit', '-q', '-m', 'work');
  assert.equal(treeFingerprint(dir), pass, 'PASS -> commit: the fingerprint is equal');
  assert.equal(treeFingerprint(dir), pass, 'deterministic');
});

test('staging and committing an edit change nothing; a further edit differs', () => {
  write(dir, 'README.md', '# demo, edited\n');
  const edited = treeFingerprint(dir);
  git('add', 'README.md');
  assert.equal(treeFingerprint(dir), edited, 'staging the same content changes nothing');
  git('commit', '-q', '-m', 'readme');
  assert.equal(treeFingerprint(dir), edited, 'the commit of that edit changes nothing');
  fs.appendFileSync(path.join(dir, 'README.md'), 'one more line\n');
  assert.notEqual(treeFingerprint(dir), edited, 'an edit after the commit differs');
});

test('reverting an edit restores the fingerprint; an ignored file does not count; a deleted file differs', () => {
  const before = treeFingerprint(dir);
  fs.writeFileSync(path.join(dir, 'src', 'b.js'), 'export const b = 9;\n');
  assert.notEqual(treeFingerprint(dir), before, 'a content edit differs');
  fs.writeFileSync(path.join(dir, 'src', 'b.js'), 'export const b = 2;\n');
  assert.equal(treeFingerprint(dir), before, 'the same content hashes the same');
  write(dir, '.gitignore', 'build/\n');
  write(dir, 'build/out.js', 'ignored\n');
  git('add', '.gitignore');
  git('commit', '-q', '-m', 'ignore build');
  const withIgnored = treeFingerprint(dir);
  write(dir, 'build/more.js', 'ignored too\n');
  assert.equal(treeFingerprint(dir), withIgnored, 'an ignored file is not part of the fingerprint');
  fs.rmSync(path.join(dir, 'README.md'));
  assert.notEqual(treeFingerprint(dir), withIgnored, 'a deleted tracked file differs');
});
