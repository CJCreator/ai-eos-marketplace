// Tests for the loopholes closed after the second review: forging the ledger's files, claiming a merge that
// did not happen, re-pointing branches, and a final check whose verifier was lost.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { planFromInput, save, load, runCli, MERGE_TURN_MARK } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';
import { commandVerdict, decide } from '../../plugins/swarm-orchestrator/scripts/safety-hook.mjs';

// The scripts look at these; make sure the developer's shell does not leak in.
delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const PLAN = {
  goal: { title: 'Two small functions with tests' },
  final_check: 'node --test tests/',
  items: [
    { id: 'a', title: 'add()', files: ['a.js'], check: 'node --test tests/a_test.js' },
    { id: 'b', title: 'slug()', files: ['b.js'], check: 'node --test tests/b_test.js' },
  ],
};

function project(t, { mode = 'git', mutate } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (mode === 'git') fs.mkdirSync(path.join(dir, '.git'));
  const L = planFromInput(PLAN, { mode });
  if (mutate) mutate(L);
  save(dir, L);
  return dir;
}
const verified = (L) => L.items.forEach((i) => { i.state = 'verified'; i.author = `author-${i.id}`; i.worker = { branch: `wt-${i.id}` }; });
const cli = (dir, ...argv) => runCli(argv, dir);
const edit = (dir, input) => decide('edit', JSON.stringify({ cwd: dir, ...input }), dir);
const shell = (dir, command, extra = {}) => decide('command', JSON.stringify({ cwd: dir, tool_input: { command }, ...extra }), dir);

// ------------------------------------------------------------------ the ledger's own files

test('nobody edits the ledger or its notes by hand, the coordinator included', (t) => {
  const dir = project(t);
  for (const file of ['.swarm/ledger.json', `.swarm/${MERGE_TURN_MARK}`, '.swarm/.session', '.swarm/.gate', '.swarm/agents/abc', '.swarm/history/run-1.json']) {
    const main = edit(dir, { tool_input: { file_path: file } });
    assert.equal(main.block, true, `main session writing ${file}`);
    assert.match(main.message, /only through ledger commands/);
    const abs = edit(dir, { tool_input: { file_path: path.join(dir, file) } });
    assert.equal(abs.block, true, `absolute path to ${file}`);
  }
});

test('the coordinator may still write its plan input and scratch files inside .swarm', (t) => {
  const dir = project(t);
  assert.equal(edit(dir, { tool_input: { file_path: '.swarm/plan-input.json' } }).block, false);
  assert.equal(edit(dir, { tool_input: { file_path: '.swarm/tmp/report-a.txt' } }).block, false);
});

test('shell commands cannot create the merge-reply marker or overwrite the ledger', (t) => {
  const dir = project(t);
  const blocked = [
    `echo ok > .swarm/${MERGE_TURN_MARK}`,
    `touch .swarm/${MERGE_TURN_MARK}`,
    `New-Item -ItemType File .swarm\\${MERGE_TURN_MARK}`,
    'echo "{}" > .swarm/ledger.json',
    'Set-Content -Path .swarm\\ledger.json -Value "{}"',
    'cp other.json .swarm/ledger.json',
    'echo s1 > .swarm/.session',
  ];
  for (const command of blocked) assert.equal(shell(dir, command).block, true, command);
  const allowed = ['cat .swarm/ledger.json', 'echo "[done] a" > .swarm/tmp/report-a.txt', 'Get-Content .swarm\\ledger.json'];
  for (const command of allowed) assert.equal(shell(dir, command).block, false, command);
});

// ------------------------------------------------------------------ where a worker's git commands run

test('a worker may cd into its own copy and commit there, but not into the user\'s copy', (t) => {
  const dir = project(t);
  const own = path.join(dir, '.claude', 'worktrees', 'w1');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, '.git'), 'gitdir: elsewhere\n'); // a working copy has a .git file
  const ctx = { isSubagent: true, role: 'worker', gitMode: true, inMainCheckout: true, root: dir, cwd: dir };

  assert.equal(commandVerdict(`cd "${own}" && git add -A && git commit -m "swarm(a): add"`, ctx), null, 'cd to own copy, then commit');
  assert.match(commandVerdict('git commit -m x', ctx), /own working copy/, 'commit in the user\'s copy');
  assert.match(commandVerdict(`cd "${dir}" && git commit -m x`, { ...ctx, cwd: own, inMainCheckout: false }), /own working copy/, 'cd back to the user\'s copy');
  assert.match(commandVerdict('cd $TARGET && git commit -m x', { ...ctx, cwd: own, inMainCheckout: false }), /own working copy/, 'cd to an unknown place');
  assert.match(commandVerdict(`GIT_DIR="${path.join(dir, '.git')}" git commit -m x`, { ...ctx, cwd: own, inMainCheckout: false }), /own working copy/, 'GIT_DIR prefix');
  assert.equal(commandVerdict('git commit -m x', { ...ctx, cwd: own, inMainCheckout: false }), null, 'plain commit in own copy');
});

test('a "~" inside a folder name is an ordinary character; only a leading "~" means the home folder', (t) => {
  // Windows short names look like C:\Users\RUNNER~1\..., which is where CI runners keep their temp folder.
  const dir = project(t);
  const own = path.join(dir, '.claude', 'worktrees', 'w~1');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, '.git'), 'gitdir: elsewhere\n');
  const ctx = { isSubagent: true, role: 'worker', gitMode: true, inMainCheckout: true, root: dir, cwd: dir };
  assert.equal(commandVerdict(`cd "${own}" && git commit -m "swarm(a): add"`, ctx), null, 'the folder is followed and recognised as the worker\'s own copy');
  assert.match(commandVerdict('cd ~/somewhere && git commit -m x', { ...ctx, cwd: own, inMainCheckout: false }), /own working copy/, 'a home-folder path is an unknown place');
});

test('re-pointing branches and references is blocked for everyone', () => {
  const blocked = [
    'git branch -f main HEAD', 'git branch --force main HEAD', 'git branch -M main', 'git branch -m old new',
    'git update-ref refs/heads/main abc123', 'git update-ref -d refs/heads/x', 'git fetch . HEAD:main', 'git fetch origin feature:main',
  ];
  for (const ctx of [{}, { isSubagent: true, role: 'worker', gitMode: true, inMainCheckout: false }]) {
    for (const command of blocked) assert.ok(commandVerdict(command, ctx), `${command} (${ctx.isSubagent ? 'worker' : 'main'})`);
  }
  for (const command of ['git fetch origin', 'git branch --show-current', 'git branch', 'git branch -a', 'git symbolic-ref HEAD']) {
    assert.equal(commandVerdict(command, {}), null, command);
  }
});

// ------------------------------------------------------------------ the merge claim

test('"merged" is checked against git when the folder is a real repository', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  if (git('init', '-q', '-b', 'main').status !== 0) return t.skip('git is not available');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  git('add', 'base.txt'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'wt-a');
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const add = (x, y) => x + y;\n');
  git('add', 'a.js'); git('commit', '-q', '-m', 'swarm(a): add');
  git('checkout', '-q', '-');

  const L = planFromInput(PLAN, { mode: 'git' });
  verified(L);
  L.run.merge = { asked: true, approved: true, declined: false, words: 'yes' };
  save(dir, L);

  const early = cli(dir, 'merged', 'a');
  assert.equal(early.code, 1, early.out);
  assert.match(early.out, /not in the current branch/);
  assert.equal(load(dir).items[0].merged, false);

  assert.equal(git('merge', '-q', '--no-edit', 'wt-a').status, 0);
  const after = cli(dir, 'merged', 'a');
  assert.equal(after.code, 0, after.out);
  assert.equal(load(dir).items[0].merged, true);

  const missing = cli(dir, 'merged', 'b'); // branch wt-b does not exist
  assert.equal(missing.code, 1, missing.out);
});

// ------------------------------------------------------------------ found in the first live run

test('status shows each item its own proof line when one verifier reply covers several items', (t) => {
  const reply = [
    '[pass] a | node --test tests/a_test.js | tests 3, pass 3, fail 0. Diff touches only a.js.',
    '[pass] b | node --test tests/b_test.js | tests 8, pass 8, fail 0. Diff touches only b.js.',
  ].join('\n');
  const dir = project(t, { mutate: (L) => {
    verified(L);
    L.items.forEach((i) => i.verdicts.push({ verdict: 'pass', by: 'verifier-1', model: 'sonnet', command: i.check, output: reply }));
  } });
  const out = cli(dir, 'status').out;
  const proofs = out.split('\n').filter((l) => l.includes('proof:'));
  assert.equal(proofs.length, 2, out);
  assert.match(proofs[0], /\[pass\] a \|.*tests 3/);
  assert.doesNotMatch(proofs[0], /tests 8/);
  assert.match(proofs[1], /\[pass\] b \|.*tests 8/);
  assert.doesNotMatch(proofs[1], /tests 3/);
});

// ------------------------------------------------------------------ small state-machine gaps

test('a lost whole-plan-check verifier can be requeued', (t) => {
  const dir = project(t, { mode: 'shared', mutate: (L) => { verified(L); L.run.agents['verifier-1'] = 'verifier'; } });
  assert.equal(cli(dir, 'final', '--start', '--agent', 'verifier-1').code, 0);
  assert.equal(load(dir).run.final_check.state, 'checking');
  assert.equal(cli(dir, 'requeue', '--final').code, 1, 'needs a reason');
  const r = cli(dir, 'requeue', '--final', '--why', 'verifier lost');
  assert.equal(r.code, 0, r.out);
  assert.equal(load(dir).run.final_check.state, 'pending');
  assert.match(r.out, /whole-plan check/);
  assert.equal(cli(dir, 'requeue', '--final', '--why', 'again').code, 1, 'nothing is running now');
});

test('an item waiting to be verified cannot have its check swapped', (t) => {
  const dir = project(t, { mutate: (L) => { L.items[0].state = 'built'; L.items[0].author = 'author-a'; L.items[0].worker = { branch: 'wt-a' }; } });
  const r = cli(dir, 'amend', 'a', '--check', 'true', '--words', 'the user said so');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /queued, in rework or failed/);
  assert.equal(load(dir).items[0].check, PLAN.items[0].check);
  assert.equal(cli(dir, 'amend', 'b', '--check', 'node --test tests/b2_test.js', '--words', 'use the new test file').code, 0, 'a queued item can be amended');
});

test('a blocked author keeps its item: wait then answer returns it to the same author', (t) => {
  const dir = project(t, { mutate: (L) => { L.items[0].state = 'building'; L.items[0].author = 'author-a'; L.run.agents['author-a'] = 'author'; } });
  assert.equal(cli(dir, 'wait', 'a', '--question', 'Which date format?').code, 0);
  assert.equal(load(dir).items[0].state, 'waiting_user');
  const r = cli(dir, 'answer', 'a');
  assert.equal(r.code, 0, r.out);
  assert.equal(load(dir).items[0].state, 'rework');
  assert.match(r.out, /author-a/);
});
