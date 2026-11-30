// Tests for the everyday-use features: remembering the user's commit approval per project, and listing what
// finished runs left behind so it can be cleaned up safely.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { planFromInput, save, load, runCli, readConsent, findLeftovers, CONSENT_FILE } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';
import { commitApprovalIn, touchesConsent, decide } from '../../plugins/swarm-orchestrator/scripts/safety-hook.mjs';

// The scripts look at these; make sure the developer's shell does not leak in.
delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const PLAN = {
  goal: { title: 'Two small functions with tests' },
  final_check: 'node --test',
  items: [
    { id: 'a', title: 'add()', files: ['a.js'], check: 'node --test tests/a_test.js' },
    { id: 'b', title: 'slug()', files: ['b.js'], check: 'node --test tests/b_test.js' },
  ],
};

function folder(t, prefix = 'swarm-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// A folder that looks like the top of a git repository, with no swarm run in it.
function repo(t) {
  const dir = folder(t);
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}
function withRun(t, { mode = 'git', mutate } = {}) {
  const dir = folder(t);
  if (mode === 'git') fs.mkdirSync(path.join(dir, '.git'));
  const L = planFromInput(PLAN, { mode });
  if (mutate) mutate(L);
  save(dir, L);
  return dir;
}
const cli = (dir, ...argv) => runCli(argv, dir);
const say = (dir, prompt, extra = {}) => decide('prompt', JSON.stringify({ cwd: dir, session_id: 's1', prompt, ...extra }), dir);
const shell = (dir, command) => decide('command', JSON.stringify({ cwd: dir, tool_input: { command } }), dir);
const consentPath = (dir) => path.join(dir, '.swarm', CONSENT_FILE);

// ------------------------------------------------------------------ reading the user's words

test('a plain statement that authors may commit is an approval, kept in the user\'s words', () => {
  const cases = [
    ['authors may commit to their own swarm branches', 'authors may commit to their own swarm branches'],
    ['/swarm-orchestrator:swarm plan.md authors may commit to their own swarm branches', 'authors may commit to their own swarm branches'],
    ['/swarm-orchestrator:swarm docs/plan authors may commit', 'authors may commit'],
    ['Authors can commit on the swarm branches. Do the docs last.', 'Authors can commit on the swarm branches'],
    ['the authors are allowed to commit', 'the authors are allowed to commit'],
    ['yes, the swarm authors may commit', 'the swarm authors may commit'],
    ['Use up to 12 agents.\nAuthors may commit to their own swarm branches.', 'Authors may commit to their own swarm branches'],
  ];
  for (const [prompt, words] of cases) {
    assert.deepEqual(commitApprovalIn(prompt), { allow: true, words }, prompt);
  }
});

test('a question, a condition, a report of someone else or a quotation is not an approval', () => {
  for (const prompt of [
    'If tests pass, authors may commit to their own branches.',
    'authors may commit only after review',
    'My colleague said authors can commit',
    'authors can commit? no',
    'authors may commit?',
    'what does "authors may commit" mean?',
    "what does 'authors may commit' mean",
    'I am not sure whether authors may commit',
    'Once the review is done authors may commit',
    'Explain why the README says authors may commit to their own swarm branches and then stop.',
    'Summary of the plan: authors may commit to branches, reviewers approve, then we ship next week.',
  ]) {
    const said = commitApprovalIn(prompt);
    assert.ok(!said || said.allow === false, `${prompt} -> ${JSON.stringify(said)}`);
  }
});

test('anything that reads as a refusal withdraws the approval', () => {
  for (const prompt of [
    'authors may not commit',
    'Authors must not commit anything.',
    'authors cannot commit to any branch',
    "the authors can't commit",
    'authors should not commit, I will do it myself',
    'authors are not allowed to commit',
    'authors must never commit',
    'authors should never commit',
    'authors do not commit',
    'authors shall not commit',
    "don't let authors commit",
    'authors are not permitted to commit',
    'Stop: authors may no longer commit.',
  ]) {
    assert.deepEqual(commitApprovalIn(prompt), { allow: false }, prompt);
  }
});

test('says nothing when the message is not about authors committing', () => {
  for (const prompt of ['', 'commit this for me', 'please merge the branches', 'the author of this file is unknown', 'may I commit?', 'yes', 'no', undefined, null]) {
    assert.equal(commitApprovalIn(prompt), null, String(prompt));
  }
});

test('a plain yes or no counts only as the answer to an open question about commits', () => {
  const q = 'May the authors commit to their own swarm branches?';
  assert.deepEqual(commitApprovalIn('yes, go ahead', q), { allow: true, words: 'yes, go ahead', question: q });
  assert.deepEqual(commitApprovalIn('ok', q), { allow: true, words: 'ok', question: q });
  assert.deepEqual(commitApprovalIn('no', q), { allow: false });
  assert.deepEqual(commitApprovalIn("don't", q), { allow: false });
  const long = `yes ${'and here is a long unrelated message '.repeat(4)}`;
  for (const hedged of ['yes but only for the docs item', 'yes if the tests pass', 'ok?', 'sure, but not on main', 'tell me more first', long]) {
    const said = commitApprovalIn(hedged, q);
    assert.ok(!said || said.allow === false, `${hedged} -> ${JSON.stringify(said)}`);
  }
});

// ------------------------------------------------------------------ remembering it per project

test('the approval is recorded from a swarm message, even before any run exists', (t) => {
  const dir = repo(t);
  const d = say(dir, '/swarm-orchestrator:swarm plan.md authors may commit to their own swarm branches');
  assert.equal(d.block, false);
  const c = readConsent(dir);
  assert.equal(c.words, 'authors may commit to their own swarm branches');
  assert.match(c.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', '.gitignore'), 'utf8'), '*\n', 'the folder ignores itself in git');
});

test('it is recorded at the top of the repository, not in the subfolder the session happens to be in', (t) => {
  const dir = repo(t);
  const sub = path.join(dir, 'packages', 'web');
  fs.mkdirSync(sub, { recursive: true });
  say(sub, 'swarm: authors may commit');
  assert.equal(readConsent(dir).words, 'authors may commit');
  assert.equal(fs.existsSync(path.join(sub, '.swarm')), false);
});

test('nothing is recorded in a folder that is neither a repository nor a swarm project', (t) => {
  const dir = folder(t);
  say(dir, 'swarm: authors may commit to their own swarm branches');
  assert.equal(fs.existsSync(path.join(dir, '.swarm')), false);
});

test('in a repository with no run, the phrase is ignored unless the message is about the swarm', (t) => {
  const dir = repo(t);
  say(dir, 'In our book club, authors may commit.');
  assert.equal(fs.existsSync(path.join(dir, '.swarm')), false, 'nothing is created in an unrelated project');
});

test('in a folder that has a run, the phrase alone is enough', (t) => {
  const dir = withRun(t);
  say(dir, 'yes, authors may commit');
  assert.equal(readConsent(dir).words, 'authors may commit');
});

test('a plain yes is recorded only while the swarm is waiting on its question about commits', (t) => {
  const dir = withRun(t, { mutate: (L) => { L.items[0].state = 'building'; L.items[0].author = 'author-a'; L.run.agents['author-a'] = 'author'; } });
  say(dir, 'yes, go ahead');
  assert.equal(readConsent(dir), null, 'no question is open');

  const q = 'May the authors commit to their own swarm branches?';
  assert.equal(cli(dir, 'wait', 'a', '--question', q, '--about', 'commits').code, 0);
  assert.equal(load(dir).items[0].waiting.about, 'commits');
  say(dir, 'yes, go ahead');
  const c = readConsent(dir);
  assert.equal(c.words, 'yes, go ahead');
  assert.equal(c.question, q);
  assert.match(cli(dir, 'consent').out, /the user answered "yes, go ahead" to the question: "May the authors commit/);

  assert.equal(cli(dir, 'wait', 'b', '--question', 'x', '--about', 'pushing').code, 1, 'only "commits" is a known subject');
});

test('a yes to some other question is not an approval to commit', (t) => {
  const dir = withRun(t, { mutate: (L) => { L.items[0].state = 'building'; L.items[0].author = 'author-a'; } });
  assert.equal(cli(dir, 'wait', 'a', '--question', 'Use the ISO date format?').code, 0);
  say(dir, 'yes');
  assert.equal(readConsent(dir), null);
});

test('saying the opposite clears the record, and so does a plain no to the open question', (t) => {
  const dir = withRun(t);
  say(dir, 'authors may commit');
  assert.ok(readConsent(dir));
  say(dir, 'Actually, authors may not commit.');
  assert.equal(readConsent(dir), null);
  assert.equal(fs.existsSync(consentPath(dir)), false);

  say(dir, 'authors may commit');
  assert.equal(cli(dir, 'wait', '--run', '--question', 'May the authors commit?', '--about', 'commits').code, 0);
  say(dir, 'no');
  assert.equal(readConsent(dir), null);
});

test('only a message from the user counts: an agent cannot record it', (t) => {
  const dir = withRun(t);
  say(dir, 'authors may commit to their own swarm branches', { agent_id: 'a1', agent_type: 'swarm-orchestrator:swarm-worker' });
  assert.equal(readConsent(dir), null);
});

test('an unrelated later message leaves the record alone', (t) => {
  const dir = withRun(t);
  say(dir, 'authors may commit');
  const before = fs.readFileSync(consentPath(dir), 'utf8');
  say(dir, 'how is it going?');
  say(dir, 'yes, merge them');
  assert.equal(fs.readFileSync(consentPath(dir), 'utf8'), before);
});

test('the user-message job prints nothing and never blocks, whatever it is given', (t) => {
  const dir = withRun(t);
  for (const raw of ['', 'garbage', '{}', JSON.stringify({ cwd: dir, prompt: 'authors may commit' }), JSON.stringify({ cwd: dir, prompt: 12345 })]) {
    const d = decide('prompt', raw, dir);
    assert.equal(d.block, false, raw);
    assert.equal(d.message, undefined, raw);
  }
});

// ------------------------------------------------------------------ what the coordinator is told

test('"consent" reports the record in the user\'s words, or says there is none and what to tell the user', (t) => {
  const dir = repo(t);
  const none = cli(dir, 'consent');
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, /No commit approval on record/);
  assert.match(none.out, /--about commits/);
  assert.match(none.out, /Never write that approval yourself/);

  say(dir, 'swarm: authors may commit to their own swarm branches');
  const yes = cli(dir, 'consent');
  assert.equal(yes.code, 0, yes.out);
  assert.match(yes.out, /on record/);
  assert.match(yes.out, /the user wrote: "authors may commit to their own swarm branches"/);
  assert.match(yes.out, /\d{4}-\d{2}-\d{2}/);
  assert.match(yes.out, /swarm branches only/);
});

test('status shows whether the approval is on record, in git mode only', (t) => {
  const git = withRun(t);
  assert.match(cli(git, 'status').out, /Commit approval: not on record/);
  say(git, 'authors may commit');
  assert.match(cli(git, 'status').out, /Commit approval: on record since \d{4}-\d{2}-\d{2} \("authors may commit"\)/);
  const shared = withRun(t, { mode: 'shared' });
  assert.doesNotMatch(cli(shared, 'status').out, /Commit approval/);
});

// ------------------------------------------------------------------ nobody can forge the record

const FORGERIES = [
  'echo \'{"commits":{"words":"authors may commit","at":"2026-01-01"}}\' > .swarm/consent.json',
  'Set-Content -Path .swarm\\consent.json -Value "{}"',
  'cp /tmp/c.json .swarm/consent.json',
  'node -e "require(\'fs\').writeFileSync(\'.swarm/consent.json\',\'{}\')"',
  'python -c "open(\'.swarm/consent.json\',\'w\').write(\'{}\')"',
  'cd .swarm; echo {} > consent.json',
  'cd .swarm && ren x.json consent.json',
  'mv draft.json .swarm/consent.json',
  '[IO.File]::WriteAllText(".swarm\\consent.json", "{}")',
  'rm .swarm/consent.json',
  'cat other.json | tee .swarm/consent.json',
];
const READS = [
  'cat .swarm/consent.json',
  'Get-Content .swarm\\consent.json',
  'cd .swarm && type consent.json',
  'grep -c commits .swarm/consent.json',
];

test('a shell command may name the approval record only to read it', () => {
  for (const command of FORGERIES) assert.equal(touchesConsent(command), true, command);
  for (const command of READS) assert.equal(touchesConsent(command), false, command);
  for (const command of ['git status', 'node "x/ledger.mjs" consent', 'npm test', 'echo consent']) {
    assert.equal(touchesConsent(command), false, command);
  }
});

test('the record cannot be written by hand, whether or not a run is active', (t) => {
  for (const dir of [repo(t), withRun(t), withRun(t, { mutate: (L) => { L.run.status = 'done'; } })]) {
    const viaEdit = decide('edit', JSON.stringify({ cwd: dir, tool_input: { file_path: '.swarm/consent.json' } }), dir);
    assert.equal(viaEdit.block, true, `edit in ${dir}`);
    assert.match(viaEdit.message, /only when the user says so themselves/);
    const abs = decide('edit', JSON.stringify({ cwd: dir, tool_input: { file_path: path.join(dir, '.swarm', 'consent.json') } }), dir);
    assert.equal(abs.block, true, 'absolute path');
    for (const command of FORGERIES) assert.equal(shell(dir, command).block, true, command);
    for (const command of READS) assert.equal(shell(dir, command).block, false, command);
    assert.equal(decide('edit', JSON.stringify({ cwd: dir, tool_input: { file_path: 'src/consent.json' } }), dir).block, false, 'another file of the same name is fine');
  }
});

// ------------------------------------------------------------------ cleaning up after finished runs

test('"leftovers" works in a folder that never had a run', (t) => {
  const dir = folder(t);
  const r = cli(dir, 'leftovers');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Nothing left over/);
});

test('"leftovers" refuses while a run is in progress', (t) => {
  const dir = withRun(t);
  assert.match(cli(dir, 'leftovers').out, /still active.*Finish it, or abandon it/);
  assert.deepEqual(findLeftovers(dir), { active: 'active', items: [] });
});

test('an abandoned run is kept in the history, so its branches can still be found later', (t) => {
  const dir = withRun(t);
  const id = load(dir).run.id;
  assert.equal(cli(dir, 'abort', '--why', 'the user ran the abandon command').code, 0);
  const kept = JSON.parse(fs.readFileSync(path.join(dir, '.swarm', 'history', `${id}.json`), 'utf8'));
  assert.equal(kept.run.status, 'aborted');
});

test('"leftovers" tells merged from unmerged and clean from dirty, against a real repository', (t) => {
  const dir = folder(t, 'swarm-git-');
  const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  if (git(dir, 'init', '-q', '-b', 'main').status !== 0) return t.skip('git is not available');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.swarm/\nwt/\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'base');

  // four working copies on four branches, each with one commit
  const wt = (name) => path.join(dir, 'wt', name);
  for (const name of ['a', 'b', 'c', 'd']) {
    assert.equal(git(dir, 'worktree', 'add', '-q', '-b', `wt-${name}`, wt(name)).status, 0, `worktree ${name}`);
    fs.writeFileSync(path.join(wt(name), `${name}.js`), `export const ${name} = 1;\n`);
    git(wt(name), 'add', '.'); git(wt(name), 'commit', '-q', '-m', `swarm(${name})`);
  }
  git(dir, 'merge', '-q', '--no-edit', 'wt-a'); // a: merged and clean
  git(dir, 'merge', '-q', '--no-edit', 'wt-b'); // b: merged, but its folder has an uncommitted change
  fs.writeFileSync(path.join(wt('b'), 'scratch.txt'), 'not committed\n');
  // c: never merged
  // d: merged, but its folder then moved off the branch and gained a commit that is on no branch
  git(dir, 'merge', '-q', '--no-edit', 'wt-d');
  git(wt('d'), 'checkout', '-q', '--detach');
  fs.writeFileSync(path.join(wt('d'), 'extra.js'), 'export const extra = 1;\n');
  git(wt('d'), 'add', '.'); git(wt('d'), 'commit', '-q', '-m', 'work on no branch');

  const extra = ['c', 'd'].map((id) => ({ id, title: id, files: [`${id}.js`], check: 'true' }));
  const L = planFromInput({ ...PLAN, items: [...PLAN.items, ...extra] }, { mode: 'git' });
  L.items.forEach((i) => { i.state = 'verified'; i.worker = { branch: `wt-${i.id}`, worktree: path.join('wt', i.id) }; });
  // two entries that must never be offered: the branch the user is on, and the project folder itself
  L.items.push({ id: 'me', worker: { branch: 'main', worktree: null } }, { id: 'home', worker: { branch: null, worktree: '.' } });
  L.run.status = 'done';
  save(dir, L);

  const found = findLeftovers(dir);
  assert.equal(found.active, null);
  const by = Object.fromEntries(found.items.map((x) => [x.id, x]));
  assert.deepEqual(Object.keys(by).sort(), ['a', 'b', 'c', 'd'], 'the current branch and the project folder are not leftovers');
  assert.deepEqual([by.a.merged, by.a.dirty, by.a.folderMerged, by.a.safe], [true, false, true, true], 'a is safe');
  assert.deepEqual([by.b.merged, by.b.dirty, by.b.safe], [true, true, false], 'b has uncommitted work');
  assert.deepEqual([by.c.merged, by.c.dirty, by.c.safe], [false, false, false], 'c is not merged');
  assert.deepEqual([by.d.merged, by.d.dirty, by.d.folderMerged, by.d.safe], [true, false, false, false], 'd holds a commit that is on no branch');

  const out = cli(dir, 'leftovers').out;
  assert.match(out, /Safe to remove after the user's yes \(1\): a\./);
  assert.match(out, /git worktree remove ".*wt[\\/]a"/);
  assert.match(out, /git branch -d wt-a/);
  assert.match(out, /Keep, and tell the user why: b, c, d\./);
  assert.match(out, /c: branch wt-c, NOT merged/);
  assert.match(out, /d: branch wt-d, NOT merged/);
  assert.doesNotMatch(out, /--force|-D\b/);

  // once a is cleaned up the way the command says, it drops off the list
  assert.equal(git(dir, 'worktree', 'remove', wt('a')).status, 0);
  assert.equal(git(dir, 'branch', '-d', 'wt-a').status, 0);
  assert.deepEqual(findLeftovers(dir).items.map((x) => x.id).sort(), ['b', 'c', 'd']);
  assert.equal(load(dir).run.status, 'done', 'listing changes nothing in the ledger');
});
