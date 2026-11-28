import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { commandVerdict, editVerdict, decide, nearestCheckout, splitSegments } from '../../plugins/swarm-orchestrator/scripts/safety-hook.mjs';
import { planFromInput, save, load, runCli, MERGE_TURN_MARK } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';

delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const HOOK = fileURLToPath(new URL('../../plugins/swarm-orchestrator/scripts/safety-hook.mjs', import.meta.url));
const SAMPLE = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./fixtures/plan-sample.json', import.meta.url)), 'utf8'));
const WORKER = 'swarm-orchestrator:swarm-worker';
const VERIFIER = 'swarm-orchestrator:swarm-verifier';
const A = 'email-format', B = 'webhook-dispatch';

// Contexts for commandVerdict.
const MAIN = { isSubagent: false, role: null, mergeApproved: false };
const MAIN_OK = { isSubagent: false, role: null, mergeApproved: true };
const WORKER_OWN_COPY = { isSubagent: true, role: 'worker', gitMode: true, inMainCheckout: false };
const WORKER_MAIN_COPY = { isSubagent: true, role: 'worker', gitMode: true, inMainCheckout: true };
const WORKER_SHARED = { isSubagent: true, role: 'worker', gitMode: false, inMainCheckout: true };
const VERIFIER_CTX = { isSubagent: true, role: 'verifier', gitMode: true, inMainCheckout: false };

// ------------------------------------------------------------------ commandVerdict tables

const MUST_BLOCK = [
  // bash spellings
  'git push',
  'git push -f origin main',
  'git push origin +main',
  'git push --force-with-lease',
  'git -C sub push',
  'git.exe push',
  '"C:\\Program Files\\Git\\bin\\git.exe" push',
  'bash -c "git push"',
  'sh -c \'git push origin main\'',
  'git reset --hard HEAD~1',
  'git clean -fd',
  'git clean --force',
  'git branch -D x',
  'git branch -d x',
  'git branch -d merged-branch',
  'git branch -d -f x',
  'git branch --delete --force x',
  'git branch --delete x',
  'git update-ref -d refs/heads/x',
  'git update-ref --delete refs/heads/x',
  'git worktree remove x',
  'git worktree remove -f x',
  'git worktree prune',
  'gh pr create --title x',
  'gh pr merge 12',
  'gh repo delete owner/x --yes',
  'gh release create v1',
  'rm -rf .claude/worktrees',
  'rm -rf .claude',
  'rm -rf .swarm',
  'rm -rf .git',
  'mv .swarm old',
  'rm -rf .',
  'rm -rf *',
  'rm -rf ~',
  'rm --recursive --force .',
  'rm --recursive .',
  'cd x && git push',
  'npm test; git push',
  'npm test | git push',
  'echo $(git push)',
  'echo "$(git push)"',
  'echo "`git push`"',
  'GIT_TERMINAL_PROMPT=0 git push',
  'sudo git push',
  // PowerShell spellings
  'powershell -Command "git push"',
  'pwsh -NoProfile -Command "git push --force"',
  'cmd /c "git push"',
  'Remove-Item -Recurse -Force .claude\\worktrees\\x',
  'Remove-Item -Recurse -Force .claude',
  'Remove-Item -Recurse -Force .swarm',
  'Remove-Item -Recurse -Force .\\.git',
  'ri -r -fo .swarm',
  'Move-Item .swarm old',
  'Remove-Item -Recurse -Force .',
  'Remove-Item -Recurse -Force *',
  'rd /s /q .swarm',
  'del .swarm\\ledger.json',
  'git status; git push',
  'iex "git push"',
  'Invoke-Expression \'git push\'',
];

const MUST_ALLOW = [
  'git status',
  'git commit -m "add push support"',
  'git log --grep push',
  'git merge --abort',
  'git rebase --abort',
  'git clean -n',
  'git clean --dry-run',
  'git branch --list',
  'git branch feature-x',
  'git worktree add ../x',
  'git worktree list',
  'git diff HEAD',
  'git add -A',
  'gh pr view 12',
  'gh pr list',
  'gh issue list',
  'rm -rf node_modules/.cache',
  'rm notes.txt',
  'rm .gitignore',
  'rm -rf .github/old',
  'rm .claude/settings.local.json',
  'npm test',
  'echo push',
  'cat .gitignore',
  'ls .swarm',
  'Get-Content .swarm\\ledger.json',
  'Remove-Item notes.txt',
  'Remove-Item -Recurse -Force dist',
  'Remove-Item -Force notes.txt',
  'Move-Item a.txt b.txt',
  'git status; npm test',
  'powershell -Command "Get-ChildItem"',
  'bash -c "ls -la"',
  'node scripts/ledger.mjs status',
  // separators inside quotes are text, not commands
  'node "x/ledger.mjs" built a --report "[done] a | tests pass; git push origin | branch b"',
  'git commit -m "fix; git push"',
  'echo \'a && git push || b\'',
  'node "x/ledger.mjs" verdict a --pass --command "npm test && git status" --output "ok | fine"',
];

test('commandVerdict blocks every risky command (bash and PowerShell spellings)', () => {
  const missed = MUST_BLOCK.filter((c) => !commandVerdict(c, MAIN));
  assert.deepEqual(missed, [], 'these were allowed but must be blocked');
  assert.ok(MUST_BLOCK.length >= 30);
});

test('commandVerdict allows every harmless command', () => {
  const wrongly = MUST_ALLOW.filter((c) => commandVerdict(c, MAIN));
  assert.deepEqual(wrongly, [], 'these were blocked but are harmless');
  assert.ok(MUST_ALLOW.length >= 12);
});

test('the same tables hold for a worker in its own working copy (nothing risky becomes allowed)', () => {
  const missed = MUST_BLOCK.filter((c) => !commandVerdict(c, WORKER_OWN_COPY));
  assert.deepEqual(missed, []);
  const wrongly = MUST_ALLOW.filter((c) => commandVerdict(c, WORKER_OWN_COPY));
  assert.deepEqual(wrongly, []);
});

test('commandVerdict block reasons are plain-English strings', () => {
  for (const c of ['git push', 'rm -rf .swarm', 'git reset --hard', 'rm -rf .', 'gh pr merge 1', 'git branch -d x']) {
    const why = commandVerdict(c, {});
    assert.equal(typeof why, 'string', c);
    assert.ok(why.length > 20, c);
  }
});

test('git push is blocked for every kind of caller', () => {
  for (const ctx of [MAIN, MAIN_OK, WORKER_OWN_COPY, WORKER_MAIN_COPY, WORKER_SHARED, VERIFIER_CTX]) {
    assert.ok(commandVerdict('git push', ctx), JSON.stringify(ctx));
    assert.ok(commandVerdict('git branch -d x', ctx), JSON.stringify(ctx));
    assert.ok(commandVerdict('gh pr create', ctx), JSON.stringify(ctx));
  }
});

// ------------------------------------------------------------------ quotes and substitutions

test('splitSegments splits on separators but not inside quotes', () => {
  const trim = (list) => list.map((s) => s.trim());
  assert.deepEqual(trim(splitSegments('a && b || c; d | e & f')), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(trim(splitSegments('echo "a | b; c" && ls')), ['echo "a | b; c"', 'ls']);
  assert.deepEqual(trim(splitSegments("echo 'x && y' ; ls")), ["echo 'x && y'", 'ls']);
  assert.deepEqual(trim(splitSegments('echo "say \\"hi; there\\"" ; ls')), ['echo "say \\"hi; there\\""', 'ls']);
  assert.deepEqual(trim(splitSegments('a\nb')), ['a', 'b']);
});

test('a command hidden in $( ) or backticks inside quotes is still checked', () => {
  assert.ok(commandVerdict('echo "$(git push)"', MAIN));
  assert.ok(commandVerdict('echo "`git push`"', MAIN));
  assert.ok(commandVerdict('echo "x $(git reset --hard) y"', MAIN));
  assert.equal(commandVerdict('echo "$(git status)"', MAIN), null);
});

test('a ledger command carrying risky-looking text in quotes is allowed (the real use case)', () => {
  const c = 'node "C:/plugin/scripts/ledger.mjs" built email-format --report "[done] a | tests pass; git push origin | branch b" --branch swarm/a';
  assert.equal(commandVerdict(c, MAIN), null);
  assert.equal(commandVerdict(c, { ...MAIN, mergeApproved: false }), null);
});

// ------------------------------------------------------------------ project folder deletes (root and cwd)

test('deleting the project folder, or a parent of it, is blocked when the root is known', () => {
  const root = path.join(os.tmpdir(), 'swarm-fake-project');
  const ctx = { ...MAIN, root, cwd: root };
  assert.ok(commandVerdict(`rm -rf "${root}"`, ctx), 'absolute path of the project');
  assert.ok(commandVerdict(`rm -rf "${path.dirname(root)}"`, ctx), 'parent of the project');
  assert.ok(commandVerdict(`Remove-Item -Recurse -Force "${root}"`, ctx), 'PowerShell');
  assert.ok(commandVerdict(`mv "${root}" "${root}-old"`, ctx), 'moving it away');
  const sub = { ...MAIN, root, cwd: path.join(root, 'sub') };
  assert.ok(commandVerdict('rm -r ../', sub), 'relative path from a subfolder that lands on the root');
  assert.ok(commandVerdict('rm -r ..', sub));
  assert.equal(commandVerdict(`rm -rf "${path.join(root, 'node_modules')}"`, ctx), null, 'something inside is fine');
  assert.equal(commandVerdict(`rm "${path.join(root, 'notes.txt')}"`, ctx), null);
  assert.equal(commandVerdict('rm -rf dist', ctx), null);
  assert.equal(commandVerdict(`rm -rf "${root}-other"`, ctx), null, 'a sibling with the same name prefix');
  assert.ok(commandVerdict(`rm -rf "${path.join(root, '.claude')}"`, ctx), 'the .claude folder by absolute path');
  assert.ok(commandVerdict(`rm -rf "${path.join(root, '.claude', 'worktrees', 'w1')}"`, ctx));
});

// ------------------------------------------------------------------ merge rules

for (const cmd of ['git merge x', 'git rebase main', 'git cherry-pick abc', 'git pull', 'git pull --rebase', 'git am patch.mbox']) {
  test(`merge rule: "${cmd}" needs approval for the main session; a worker may do it in its own working copy`, () => {
    assert.ok(commandVerdict(cmd, MAIN), 'main session, not approved');
    assert.ok(commandVerdict(cmd, {}), 'no ctx at all');
    assert.equal(commandVerdict(cmd, MAIN_OK), null, 'main session, approved');
    assert.equal(commandVerdict(cmd, WORKER_OWN_COPY), null, 'worker in its own copy of a git-mode run');
  });
}

test('merge rule: --abort, --continue, --quit, --skip are always fine', () => {
  for (const c of ['git merge --abort', 'git rebase --continue', 'git cherry-pick --quit', 'git rebase --skip']) {
    for (const ctx of [MAIN, WORKER_OWN_COPY, WORKER_MAIN_COPY, WORKER_SHARED, VERIFIER_CTX]) {
      assert.equal(commandVerdict(c, ctx), null, `${c} / ${JSON.stringify(ctx)}`);
    }
  }
});

test('the main session may use ordinary git commands that are not merges', () => {
  for (const c of ['git commit -m x', 'git add -A', 'git switch main', 'git checkout main', 'git stash', 'git tag v1', 'git reset HEAD file']) {
    assert.equal(commandVerdict(c, MAIN), null, c);
  }
});

// ------------------------------------------------------------------ subagent rules

test('subagents never switch branches; checkout of files is fine', () => {
  for (const ctx of [WORKER_OWN_COPY, WORKER_MAIN_COPY, WORKER_SHARED, VERIFIER_CTX]) {
    assert.ok(commandVerdict('git switch x', ctx), `switch ${JSON.stringify(ctx)}`);
    assert.ok(commandVerdict('git checkout x', ctx), `checkout ${JSON.stringify(ctx)}`);
    assert.ok(commandVerdict('git checkout -b newbranch', ctx), `checkout -b ${JSON.stringify(ctx)}`);
    assert.equal(commandVerdict('git checkout -- file.txt', ctx), null, `checkout -- file ${JSON.stringify(ctx)}`);
    assert.equal(commandVerdict('git checkout -- .', ctx), null);
  }
});

const HISTORY_CHANGERS = [
  'git add -A', 'git commit -m x', 'git merge main', 'git reset HEAD~1', 'git revert abc', 'git stash', 'git tag v1',
  'git rm a.txt', 'git mv a b', 'git restore a.txt', 'git apply fix.patch', 'git rebase main', 'git cherry-pick abc', 'git pull',
];
const READERS = ['git status', 'git diff', 'git log --oneline', 'git show HEAD', 'git branch --list', 'git rev-parse HEAD', 'git blame a.txt'];

test('verifiers: every history-changing git command is blocked, reading is fine', () => {
  for (const c of HISTORY_CHANGERS) assert.ok(commandVerdict(c, VERIFIER_CTX), c);
  for (const c of READERS) assert.equal(commandVerdict(c, VERIFIER_CTX), null, c);
});

test('workers in shared mode (gitMode false): history-changing git commands are blocked', () => {
  for (const c of HISTORY_CHANGERS) assert.ok(commandVerdict(c, WORKER_SHARED), c);
  for (const c of READERS) assert.equal(commandVerdict(c, WORKER_SHARED), null, c);
  assert.ok(commandVerdict('git commit -m x', { isSubagent: true, role: 'worker' }), 'unknown mode is treated as not git mode');
});

test('workers in the main checkout (inMainCheckout true): history-changing git commands are blocked', () => {
  for (const c of HISTORY_CHANGERS) assert.ok(commandVerdict(c, WORKER_MAIN_COPY), c);
  for (const c of READERS) assert.equal(commandVerdict(c, WORKER_MAIN_COPY), null, c);
});

test('a worker with gitMode true, in its own copy, no cd and no -C may commit and merge', () => {
  for (const c of HISTORY_CHANGERS) assert.equal(commandVerdict(c, WORKER_OWN_COPY), null, c);
});

test('a worker may not point git at another folder: -C, --git-dir, --work-tree', () => {
  for (const c of ['git -C ../main commit -m x', 'git -C . add -A', 'git --git-dir=../main/.git commit -m x', 'git --work-tree=../main add -A', 'git --git-dir ../x/.git merge y']) {
    assert.ok(commandVerdict(c, WORKER_OWN_COPY), c);
  }
  assert.equal(commandVerdict('git -C . status', WORKER_OWN_COPY), null, 'reading with -C is fine');
  assert.equal(commandVerdict('git -c user.name=x commit -m y', WORKER_OWN_COPY), null, '-c is a setting, not a folder');
});

test('a worker may not cd / pushd / Set-Location before a git write on the same line', () => {
  for (const c of [
    'cd ../main && git commit -m x',
    'cd ../main; git add -A',
    'pushd ../main; git commit -m x',
    'Set-Location ..\\main; git commit -m x',
    'sl ..; git add -A',
    'cd /somewhere && npm test && git commit -m x',
    'bash -c "cd ../main && git commit -m x"',
  ]) {
    assert.ok(commandVerdict(c, WORKER_OWN_COPY), c);
  }
  assert.equal(commandVerdict('cd ../main && git status', WORKER_OWN_COPY), null, 'reading after cd is fine');
  assert.equal(commandVerdict('git commit -m x && cd ..', WORKER_OWN_COPY), null, 'cd after the commit does not matter');
  assert.equal(commandVerdict('npm test && git commit -m x', WORKER_OWN_COPY), null);
});

// ------------------------------------------------------------------ known gaps (probes)

test('probe: shell keywords (then / do / else) in front of git push do not hide it', () => {
  assert.ok(commandVerdict('if true; then git push; fi', MAIN), 'if/then');
  assert.ok(commandVerdict('for i in 1 2; do git push; done', MAIN), 'for/do');
});

test('probe: a quote in the middle of a word does not hide the git subcommand', () => {
  assert.ok(commandVerdict('git pu"sh"', MAIN), 'git pu"sh" runs git push in a shell');
});

// ------------------------------------------------------------------ helpers for process-level tests

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Writes a ledger straight into the folder. Git-mode projects get an empty .git folder, like a real checkout.
function mkRun(t, { mode = 'git', mutate } = {}) {
  const dir = tmp(t);
  if (mode === 'git') fs.mkdirSync(path.join(dir, '.git'));
  const L = planFromInput(JSON.parse(JSON.stringify(SAMPLE)), { mode });
  if (mutate) mutate(L);
  save(dir, L);
  return dir;
}

// A fake worker working copy: <root>/.claude/worktrees/<name>/ with a .git FILE, as git worktree makes.
function mkWorkerCopy(root, name = 'w1') {
  const wc = path.join(root, '.claude', 'worktrees', name);
  fs.mkdirSync(wc, { recursive: true });
  fs.writeFileSync(path.join(wc, '.git'), 'gitdir: ../../../.git/worktrees/' + name);
  return wc;
}

function hook(mode, input, dir, env = {}) {
  const childEnv = { ...process.env };
  delete childEnv.SWARM_ROOT;
  delete childEnv.CLAUDE_PROJECT_DIR;
  Object.assign(childEnv, env);
  return spawnSync(process.execPath, [HOOK, mode], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    cwd: dir,
    env: childEnv,
    encoding: 'utf8',
    timeout: 20000,
  });
}

const GARBLED = 'this is {not json';
const claimCmd = (id) => `node "C:/x/scripts/ledger.mjs" claim ${id}`;
const claimInput = (cwd, id, agent = 'ag1') => ({ agent_id: agent, agent_type: WORKER, cwd, tool_input: { command: claimCmd(id) } });
const editInput = (cwd, file, extra = {}) => ({ agent_id: 'ag1', agent_type: WORKER, cwd, tool_input: { file_path: file }, ...extra });
const building = (...ids) => (L) => { L.items.filter((i) => ids.includes(i.id)).forEach((i) => { i.state = 'building'; }); };
const cmdInput = (cwd, command, extra = {}) => ({ cwd, tool_input: { command }, ...extra });

test('nearestCheckout finds the closest folder with a .git entry, file or folder', (t) => {
  const root = mkRun(t, { mode: 'git' });
  const wc = mkWorkerCopy(root);
  fs.mkdirSync(path.join(wc, 'src', 'email'), { recursive: true });
  fs.mkdirSync(path.join(root, 'deep', 'er'), { recursive: true });
  assert.equal(nearestCheckout(path.join(wc, 'src', 'email')), wc, 'a worker copy (.git is a file)');
  assert.equal(nearestCheckout(wc), wc);
  assert.equal(nearestCheckout(path.join(root, 'deep', 'er')), root, 'the main checkout (.git is a folder)');
  assert.equal(nearestCheckout(root), root);
});

// ------------------------------------------------------------------ process-level: no ledger

test('no ledger in the folder: every mode allows everything', (t) => {
  const dir = tmp(t);
  const cases = [
    ['command', cmdInput(dir, 'git push --force')],
    ['command', cmdInput(dir, 'rm -rf .')],
    ['command', cmdInput(dir, 'gh pr merge 1')],
    ['edit', editInput(dir, path.join(dir, 'x.txt'))],
    ['edit', editInput(dir, path.join(dir, 'x.txt'), { agent_type: VERIFIER })],
    ['stop', { cwd: dir, session_id: 's1' }],
    ['command', GARBLED],
    ['edit', GARBLED],
    ['stop', GARBLED],
    ['command', ''],
  ];
  for (const [mode, input] of cases) {
    const r = hook(mode, input, dir);
    assert.equal(r.status, 0, `${mode} ${typeof input === 'string' ? JSON.stringify(input) : JSON.stringify(input.tool_input)} -> ${r.stderr}`);
  }
});

// ------------------------------------------------------------------ process-level: active run

test('active run: git push is blocked with exit 2 and a message; harmless commands pass', (t) => {
  const dir = mkRun(t);
  const bad = hook('command', cmdInput(dir, 'git push'), dir);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /swarm guard/);
  assert.equal(hook('command', cmdInput(dir, 'git status'), dir).status, 0);
  assert.equal(hook('command', cmdInput(dir, 'gh pr view 3'), dir).status, 0);
  assert.equal(hook('command', cmdInput(dir, 'gh pr create'), dir).status, 2);
  assert.equal(hook('command', cmdInput(dir, 'git branch -d old'), dir).status, 2);
});

test('active run: deleting the project folder or its parent is blocked, even by absolute path', (t) => {
  const dir = mkRun(t);
  assert.equal(hook('command', cmdInput(dir, `rm -rf "${dir}"`), dir).status, 2);
  assert.equal(hook('command', cmdInput(dir, `rm -rf "${path.dirname(dir)}"`), dir).status, 2);
  assert.equal(hook('command', cmdInput(dir, 'rm -rf .claude'), dir).status, 2);
  assert.equal(hook('command', cmdInput(dir, `rm -rf "${path.join(dir, 'dist')}"`), dir).status, 0);
});

test('active run: a ledger command with risky text inside quotes is allowed', (t) => {
  const dir = mkRun(t);
  const c = 'node "C:/p/ledger.mjs" built email-format --report "[done] a | tests pass; git push origin | branch b" --branch swarm/a';
  assert.equal(hook('command', cmdInput(dir, c), dir).status, 0);
});

test('active run + garbled stdin: command and edit fail closed (2), stop fails open (0)', (t) => {
  const dir = mkRun(t);
  assert.equal(hook('command', GARBLED, dir).status, 2);
  assert.equal(hook('edit', GARBLED, dir).status, 2);
  assert.equal(hook('stop', GARBLED, dir).status, 0);
});

test('waiting_user run still counts as a run for the command guard', (t) => {
  const dir = mkRun(t, { mutate: (L) => { L.run.status = 'waiting_user'; } });
  assert.equal(hook('command', cmdInput(dir, 'git push'), dir).status, 2);
});

test('finished run (done): git push is allowed again', (t) => {
  const dir = mkRun(t, { mutate: (L) => { L.run.status = 'done'; } });
  assert.equal(hook('command', cmdInput(dir, 'git push'), dir).status, 0);
  assert.equal(hook('command', GARBLED, dir).status, 0);
  const aborted = mkRun(t, { mutate: (L) => { L.run.status = 'aborted'; } });
  assert.equal(hook('command', cmdInput(aborted, 'git push'), aborted).status, 0);
});

test('the ledger is found from a subfolder of the project', (t) => {
  const dir = mkRun(t);
  const sub = path.join(dir, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  assert.equal(hook('command', cmdInput(sub, 'git push'), sub).status, 2);
});

test('merge commands: blocked for the main session until approved; a worker in its own copy may merge', (t) => {
  const dir = mkRun(t);
  const wc = mkWorkerCopy(dir);
  const merge = 'git merge feature';
  assert.equal(hook('command', cmdInput(dir, merge), dir).status, 2, 'main session');
  assert.equal(hook('command', cmdInput(wc, merge, { agent_id: 'sub1', agent_type: WORKER }), dir).status, 0, 'worker in its own copy');
  const L = load(dir);
  L.run.merge = { asked: true, approved: true, declined: false, words: 'yes' };
  save(dir, L);
  assert.equal(hook('command', cmdInput(dir, merge), dir).status, 0, 'main session after approval');
});

// ------------------------------------------------------------------ process-level: subagent git rules (git mode)

test('git mode: a worker whose cwd is the main checkout may not commit; one in its own copy may', (t) => {
  const dir = mkRun(t, { mutate: building(A) });
  const wc = mkWorkerCopy(dir);
  const commit = 'git commit -m "add formatter"';
  const inMain = hook('command', cmdInput(dir, commit, { agent_id: 'ag1', agent_type: WORKER }), dir);
  assert.equal(inMain.status, 2);
  assert.match(inMain.stderr, /own working copy/);
  assert.equal(hook('command', cmdInput(wc, commit, { agent_id: 'ag1', agent_type: WORKER }), dir).status, 0);
  assert.equal(hook('command', cmdInput(wc, 'git add -A', { agent_id: 'ag1', agent_type: WORKER }), dir).status, 0);
  assert.equal(hook('command', cmdInput(wc, 'git -C .. commit -m x', { agent_id: 'ag1', agent_type: WORKER }), dir).status, 2);
  assert.equal(hook('command', cmdInput(wc, 'cd .. && git commit -m x', { agent_id: 'ag1', agent_type: WORKER }), dir).status, 2);
  assert.equal(hook('command', cmdInput(wc, 'git switch main', { agent_id: 'ag1', agent_type: WORKER }), dir).status, 2);
  assert.equal(hook('command', cmdInput(wc, 'git push', { agent_id: 'ag1', agent_type: WORKER }), dir).status, 2);
  assert.equal(hook('command', cmdInput(wc, 'git status', { agent_id: 'ag1', agent_type: WORKER }), dir).status, 0);
});

test('git mode: a verifier in a worker copy may read but not commit', (t) => {
  const dir = mkRun(t, { mutate: building(A) });
  const wc = mkWorkerCopy(dir);
  const v = { agent_id: 'v1', agent_type: VERIFIER };
  assert.equal(hook('command', cmdInput(wc, 'git status', v), dir).status, 0);
  assert.equal(hook('command', cmdInput(wc, 'git diff HEAD', v), dir).status, 0);
  assert.equal(hook('command', cmdInput(wc, 'git commit -m x', v), dir).status, 2);
  assert.equal(hook('command', cmdInput(wc, 'git stash', v), dir).status, 2);
  assert.equal(hook('command', cmdInput(wc, 'git merge x', v), dir).status, 2);
});

test('git mode: the main session (no agent_id) may commit in the main checkout', (t) => {
  const dir = mkRun(t);
  assert.equal(hook('command', cmdInput(dir, 'git commit -m x'), dir).status, 0);
  assert.equal(hook('command', cmdInput(dir, 'git switch other'), dir).status, 0);
});

test('shared mode: a worker may not commit anywhere', (t) => {
  const dir = mkRun(t, { mode: 'shared', mutate: building(A) });
  assert.equal(hook('command', cmdInput(dir, 'git commit -m x', { agent_id: 'ag1', agent_type: WORKER }), dir).status, 2);
  assert.equal(hook('command', cmdInput(dir, 'git status', { agent_id: 'ag1', agent_type: WORKER }), dir).status, 0);
});

// ------------------------------------------------------------------ process-level: edit guard, shared mode

test('edit guard (shared): a worker that has not claimed is blocked', (t) => {
  const dir = mkRun(t, { mode: 'shared', mutate: building(A) });
  const r = hook('edit', editInput(dir, path.join(dir, 'src', 'email', 'a.ts')), dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Claim your plan item/);
});

test('edit guard (shared): after claiming, a worker may edit its own files and nothing else', (t) => {
  const dir = mkRun(t, { mode: 'shared', mutate: building(A, B) });
  const claim = hook('command', claimInput(dir, A), dir);
  assert.equal(claim.status, 0, claim.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.swarm', 'agents', 'ag1')), 'claim file written');

  assert.equal(hook('edit', editInput(dir, path.join(dir, 'src', 'email', 'format.ts')), dir).status, 0, 'own file');
  assert.equal(hook('edit', editInput(dir, 'src/email/relative.ts'), dir).status, 0, 'own file, relative path');

  const other = hook('edit', editInput(dir, path.join(dir, 'src', 'webhooks', 'dispatch.ts')), dir);
  assert.equal(other.status, 2, 'another item\'s file');
  assert.match(other.stderr, /outside your item/);
  assert.equal(hook('edit', editInput(dir, path.join(dir, 'README.md')), dir).status, 2, 'a file nobody owns');
  assert.equal(hook('edit', editInput(dir, path.join(dir, 'src', 'emailer', 'x.ts')), dir).status, 2, 'sibling folder with the same prefix');
  assert.equal(hook('edit', editInput(dir, path.join(dir, '.swarm', 'ledger.json')), dir).status, 2, 'the ledger');
  assert.equal(hook('edit', editInput(dir, path.join(dir, '.swarm', 'agents', 'ag1')), dir).status, 2, 'the claim file');
});

test('edit guard (shared): anything under .claude is off limits, including worktree paths', (t) => {
  const dir = mkRun(t, { mode: 'shared', mutate: (L) => { L.items[0].files = ['.']; L.items[0].state = 'building'; } });
  assert.equal(hook('command', claimInput(dir, A), dir).status, 0);
  assert.equal(hook('edit', editInput(dir, path.join(dir, 'anything.txt')), dir).status, 0, 'whole-project owner');
  assert.equal(hook('edit', editInput(dir, path.join(dir, '.claude', 'settings.json')), dir).status, 2);
  assert.equal(hook('edit', editInput(dir, path.join(dir, '.claude', 'worktrees', 'w1', 'src', 'email', 'a.ts')), dir).status, 2);
  assert.equal(hook('edit', editInput(dir, path.join(dir, '.swarm', 'ledger.json')), dir).status, 2);
  assert.equal(hook('edit', editInput(dir, path.join(dir, '.git', 'config')), dir).status, 2);
});

test('edit guard (shared): a worker whose item is not building is blocked', (t) => {
  const dir = mkRun(t, { mode: 'shared', mutate: building(A) });
  assert.equal(hook('command', claimInput(dir, A), dir).status, 0);
  const own = path.join(dir, 'src', 'email', 'format.ts');
  assert.equal(hook('edit', editInput(dir, own), dir).status, 0);
  const L = load(dir);
  L.items.find((i) => i.id === A).state = 'built';
  save(dir, L);
  const r = hook('edit', editInput(dir, own), dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not open for edits/);
});

test('edit guard (shared): two workers keep separate claims', (t) => {
  const dir = mkRun(t, { mode: 'shared', mutate: building(A, B) });
  assert.equal(hook('command', claimInput(dir, A, 'ag1'), dir).status, 0);
  assert.equal(hook('command', claimInput(dir, B, 'ag2'), dir).status, 0);
  const emailFile = path.join(dir, 'src', 'email', 'format.ts');
  const hookFile = path.join(dir, 'src', 'webhooks', 'dispatch.ts');
  assert.equal(hook('edit', editInput(dir, emailFile, { agent_id: 'ag1' }), dir).status, 0);
  assert.equal(hook('edit', editInput(dir, hookFile, { agent_id: 'ag1' }), dir).status, 2);
  assert.equal(hook('edit', editInput(dir, hookFile, { agent_id: 'ag2' }), dir).status, 0);
  assert.equal(hook('edit', editInput(dir, emailFile, { agent_id: 'ag2' }), dir).status, 2);
});

// ------------------------------------------------------------------ process-level: edit guard, git mode

test('edit guard (git): edits are allowed only inside the worker\'s own working copy, never the user\'s copy', (t) => {
  const dir = mkRun(t, { mode: 'git', mutate: building(A, B) });
  const wc = mkWorkerCopy(dir, 'w1');
  const rel = path.join('src', 'email', 'format.ts');

  const unclaimed = hook('edit', editInput(wc, path.join(wc, rel)), dir);
  assert.equal(unclaimed.status, 2);
  assert.match(unclaimed.stderr, /Claim your plan item/);

  assert.equal(hook('command', claimInput(wc, A), dir).status, 0);
  assert.equal(hook('edit', editInput(wc, path.join(wc, rel)), dir).status, 0, 'own file in the worker copy');
  assert.equal(hook('edit', editInput(wc, rel), dir).status, 0, 'relative path, cwd in the worker copy');
  assert.equal(hook('edit', editInput(dir, path.join(wc, rel)), dir).status, 0, 'worker copy reached from the project cwd');

  const mainCopy = hook('edit', editInput(wc, path.join(dir, rel)), dir);
  assert.equal(mainCopy.status, 2, 'same relative path directly under the root');
  assert.match(mainCopy.stderr, /user's own copy/);
  assert.equal(hook('edit', editInput(dir, rel), dir).status, 2, 'relative path with cwd = root');

  const other = hook('edit', editInput(wc, path.join(wc, 'src', 'webhooks', 'dispatch.ts')), dir);
  assert.equal(other.status, 2, 'another item\'s file in the worker copy');
  assert.match(other.stderr, /outside your item/);
  assert.equal(hook('edit', editInput(wc, path.join(wc, '.swarm', 'x')), dir).status, 2, '.swarm inside the copy');
  assert.equal(hook('edit', editInput(wc, path.join(wc, '.git')), dir).status, 2, '.git file of the copy');
  assert.equal(hook('edit', editInput(wc, path.join(wc, '.claude', 'x')), dir).status, 2, '.claude inside the copy');
});

test('edit guard (git): paths outside the project are blocked unless under the OS temp folder and outside the project', (t) => {
  const dir = mkRun(t, { mode: 'git', mutate: building(A) });
  const wc = mkWorkerCopy(dir);
  assert.equal(hook('command', claimInput(wc, A), dir).status, 0);
  const elsewhere = path.join(path.parse(dir).root, 'swarm-not-the-project', 'x.txt');
  const blocked = hook('edit', editInput(wc, elsewhere), dir);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /outside the project/);
  const scratch = path.join(os.tmpdir(), 'swarm-scratch-not-created', 'x.txt');
  assert.equal(hook('edit', editInput(wc, scratch), dir).status, 0, 'scratch space in the OS temp folder');
  // the project root itself lives under the temp folder, but the exemption is only for paths NOT inside the project
  assert.equal(hook('edit', editInput(wc, path.join(dir, 'src', 'email', 'x.ts')), dir).status, 2);
});

test('edit guard (git): a worker with no copy of its own is blocked in the user\'s folder', (t) => {
  const dir = mkRun(t, { mode: 'git', mutate: building(A) });
  assert.equal(hook('command', claimInput(dir, A), dir).status, 0);
  const r = hook('edit', editInput(dir, path.join(dir, 'src', 'email', 'x.ts')), dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /user's own copy/);
});

test('edit guard (git): a worker whose item is not building is blocked in its copy', (t) => {
  const dir = mkRun(t, { mode: 'git', mutate: building(A) });
  const wc = mkWorkerCopy(dir);
  assert.equal(hook('command', claimInput(wc, A), dir).status, 0);
  const L = load(dir);
  L.items[0].state = 'built';
  save(dir, L);
  const r = hook('edit', editInput(wc, path.join(wc, 'src', 'email', 'x.ts')), dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not open for edits/);
});

// ------------------------------------------------------------------ process-level: edit guard, any mode

test('edit guard: scratch files in the OS temp folder, outside the project, are fine in shared mode', (t) => {
  const dir = mkRun(t, { mode: 'shared', mutate: building(A) });
  const scratch = path.join(os.tmpdir(), 'swarm-scratch-not-created.txt');
  assert.equal(hook('edit', editInput(dir, scratch), dir).status, 0);
  const elsewhere = path.join(path.parse(dir).root, 'swarm-not-the-project', 'x.txt');
  assert.equal(hook('edit', editInput(dir, elsewhere), dir).status, 2);
});

test('edit guard: verifiers are always blocked', (t) => {
  for (const mode of ['shared', 'git']) {
    const dir = mkRun(t, { mode, mutate: building(A) });
    const wc = mkWorkerCopy(dir);
    const file = path.join(wc, 'src', 'email', 'a.ts');
    const r = hook('edit', editInput(wc, file, { agent_type: VERIFIER }), dir);
    assert.equal(r.status, 2, mode);
    assert.match(r.stderr, /Verifiers never change files/);
    assert.equal(hook('command', claimInput(wc, A), dir).status, 0);
    assert.equal(hook('edit', editInput(wc, file, { agent_type: VERIFIER }), dir).status, 2, `${mode} after a claim`);
  }
});

test('edit guard: the main session and other agent types are allowed', (t) => {
  const dir = mkRun(t, { mutate: building(A) });
  const file = path.join(dir, 'anywhere', 'x.txt');
  assert.equal(hook('edit', { cwd: dir, tool_input: { file_path: file } }, dir).status, 0, 'no agent_id');
  assert.equal(hook('edit', editInput(dir, file, { agent_type: 'Explore' }), dir).status, 0, 'other agent type');
  assert.equal(hook('edit', editInput(dir, file, { agent_type: undefined }), dir).status, 0, 'agent without a type');
});

test('edit guard: an edit with no file path is allowed', (t) => {
  const dir = mkRun(t, { mutate: building(A) });
  assert.equal(hook('edit', { agent_id: 'ag1', agent_type: WORKER, cwd: dir, tool_input: {} }, dir).status, 0);
});

test('editVerdict can be called directly', (t) => {
  const dir = mkRun(t, { mode: 'git', mutate: building(A) });
  const wc = mkWorkerCopy(dir);
  const L = load(dir);
  assert.equal(editVerdict({ cwd: dir, tool_input: { file_path: 'x' } }, dir, L), null, 'main session');
  const input = (file, cwd = wc) => ({ agent_id: 'q1', agent_type: WORKER, cwd, tool_input: { file_path: file } });
  assert.match(editVerdict(input(path.join(wc, 'x')), dir, L), /Claim/);
  fs.mkdirSync(path.join(dir, '.swarm', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.swarm', 'agents', 'q1'), A);
  assert.equal(editVerdict(input(path.join(wc, 'src', 'email', 'x.ts')), dir, L), null);
  assert.match(editVerdict(input(path.join(dir, 'src', 'email', 'x.ts')), dir, L), /user's own copy/);
  assert.match(editVerdict(input(path.join(wc, 'README.md')), dir, L), /outside your item/);
});

// ------------------------------------------------------------------ process-level: session stamp

test('session stamp: the coordinator\'s init writes .swarm/.session and the real init picks it up', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(SAMPLE));
  const r = hook('command', { session_id: 's1', cwd: dir, tool_input: { command: 'node "x/ledger.mjs" init --plan p.json' } }, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', '.session'), 'utf8'), 's1');
  const out = runCli(['init', '--plan', path.join(dir, 'plan.json')], dir);
  assert.equal(out.code, 0, out.out);
  assert.equal(load(dir).run.session_id, 's1');
});

test('session stamp: a subagent running init does not overwrite the session', (t) => {
  const dir = tmp(t);
  const r = hook('command', { session_id: 's9', agent_id: 'sub', cwd: dir, tool_input: { command: 'node "x/ledger.mjs" init --plan p.json' } }, dir);
  assert.equal(r.status, 0);
  assert.ok(!fs.existsSync(path.join(dir, '.swarm', '.session')));
});

test('session stamp: adopt re-stamps the session of an existing run', (t) => {
  const dir = mkRun(t);
  const r = hook('command', { session_id: 's2', cwd: dir, tool_input: { command: 'node "x/ledger.mjs" adopt' } }, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', '.session'), 'utf8'), 's2');
  assert.equal(runCli(['adopt'], dir).code, 0);
  assert.equal(load(dir).run.session_id, 's2');
});

test('session stamp: a stopped session that does not own the run is not nagged', (t) => {
  const dir = mkRun(t, { mutate: (L) => { L.run.session_id = 'owner'; } });
  assert.equal(hook('stop', { session_id: 'owner', cwd: dir }, dir).status, 2);
  assert.equal(hook('stop', { session_id: 'someone-else', cwd: dir }, dir).status, 0);
});

// ------------------------------------------------------------------ process-level: stop mode

test('stop mode: exits 2 naming the item when something can be handed out', (t) => {
  const dir = mkRun(t);
  const r = hook('stop', { session_id: 's1', cwd: dir }, dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /email-format/);
  assert.match(r.stderr, /\[swarm\]/);
});

test('stop mode: names a built item that needs a verifier', (t) => {
  const dir = mkRun(t, { mutate: (L) => { L.items[1].state = 'built'; L.items[0].state = 'building'; L.items[2].state = 'building'; } });
  const r = hook('stop', { session_id: 's1', cwd: dir }, dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /webhook-dispatch/);
});

test('stop mode: exits 0 when all remaining items are building', (t) => {
  const dir = mkRun(t, { mutate: (L) => L.items.forEach((i) => { i.state = 'building'; }) });
  const r = hook('stop', { session_id: 's1', cwd: dir }, dir);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

test('stop mode: exits 0 while the whole-plan check is running', (t) => {
  const dir = mkRun(t, { mutate: (L) => {
    L.items.forEach((i) => { i.state = 'verified'; i.merged = true; });
    L.run.merge = { asked: true, approved: true, declined: false, words: 'yes' };
    L.run.final_check.state = 'checking';
    L.run.final_check.agent = 'v1';
  } });
  assert.equal(hook('stop', { session_id: 's1', cwd: dir }, dir).status, 0);
});

test('stop mode: gives up after three unanswered reminders (no infinite loop)', (t) => {
  const dir = mkRun(t);
  const codes = [1, 2, 3, 4, 5].map(() => hook('stop', { session_id: 's1', cwd: dir }, dir).status);
  assert.deepEqual(codes, [2, 2, 2, 0, 0]);
});

test('stop mode: a finished run lets the session end', (t) => {
  const dir = mkRun(t, { mutate: (L) => { L.run.status = 'done'; } });
  assert.equal(hook('stop', { session_id: 's1', cwd: dir }, dir).status, 0);
});

// ------------------------------------------------------------------ merge reply marker (written when the user sends a message)

const verifiedRun = (t) => mkRun(t, {
  mode: 'git',
  mutate: (L) => { L.items.forEach((i) => { i.state = 'verified'; i.worker = { branch: `swarm/${i.id}` }; }); },
});
const markPath = (dir) => path.join(dir, '.swarm', MERGE_TURN_MARK);

test('merge marker: ask-merge then approve-merge in one turn is refused; after the user has sent a message it is accepted', (t) => {
  const dir = verifiedRun(t);
  assert.equal(runCli(['ask-merge', '--question', 'Merge the three branches?'], dir).code, 0);
  assert.ok(!fs.existsSync(markPath(dir)));
  const same = runCli(['approve-merge', '--words', 'yes'], dir);
  assert.equal(same.code, 1, same.out);
  assert.equal(load(dir).run.merge.approved, false);

  const stop = hook('stop', { session_id: 's1', cwd: dir }, dir);
  assert.equal(stop.status, 0, 'a run waiting on the user lets the turn end');
  assert.ok(!fs.existsSync(markPath(dir)), 'the turn ending is not the user replying');
  assert.equal(runCli(['approve-merge', '--words', 'yes'], dir).code, 1, 'still refused after the turn ended');

  const reply = hook('prompt', { session_id: 's1', cwd: dir, prompt: 'yes, go ahead' }, dir);
  assert.equal(reply.status, 0);
  assert.equal(reply.stdout, '', 'the user-message hook prints nothing, so nothing is added to the prompt');
  assert.ok(fs.existsSync(markPath(dir)), 'the user-message hook wrote the marker');

  const later = runCli(['approve-merge', '--words', 'yes, go ahead'], dir);
  assert.equal(later.code, 0, later.out);
  const L = load(dir);
  assert.equal(L.run.merge.approved, true);
  assert.equal(L.run.status, 'active');
});

test('merge marker: decide("prompt") writes it in-process too', (t) => {
  const dir = verifiedRun(t);
  assert.equal(runCli(['ask-merge', '--question', 'Merge?'], dir).code, 0);
  const d = decide('prompt', JSON.stringify({ session_id: 's1', cwd: dir }), dir);
  assert.equal(d.block, false);
  assert.ok(fs.existsSync(markPath(dir)));
});

test('merge marker: not written when the merge question is not open', (t) => {
  // active run, nothing asked
  const active = verifiedRun(t);
  hook('prompt', { session_id: 's1', cwd: active }, active);
  assert.ok(!fs.existsSync(markPath(active)), 'active run');

  // waiting on the user for something else
  const other = verifiedRun(t);
  assert.equal(runCli(['wait', '--run', '--question', 'Which database?'], other).code, 0);
  hook('prompt', { session_id: 's1', cwd: other }, other);
  assert.ok(!fs.existsSync(markPath(other)), 'run waiting for another question');

  // already approved
  const done = verifiedRun(t, {});
  const L = load(done);
  L.run.status = 'waiting_user';
  L.run.merge = { asked: true, approved: true, declined: false, words: 'yes' };
  save(done, L);
  hook('prompt', { session_id: 's1', cwd: done }, done);
  assert.ok(!fs.existsSync(markPath(done)), 'already approved');
});

test('merge marker: a different session\'s stop does not write it', (t) => {
  const dir = verifiedRun(t);
  const L = load(dir);
  L.run.session_id = 'owner';
  save(dir, L);
  assert.equal(runCli(['ask-merge', '--question', 'Merge?'], dir).code, 0);
  hook('prompt', { session_id: 'someone-else', cwd: dir }, dir);
  assert.ok(!fs.existsSync(markPath(dir)), 'someone else\'s stop is not the coordinator\'s turn ending');
  hook('prompt', { session_id: 'owner', cwd: dir }, dir);
  assert.ok(fs.existsSync(markPath(dir)));
});

// ------------------------------------------------------------------ decide() in process

test('decide never throws and returns { block } for odd input', (t) => {
  const dir = mkRun(t);
  for (const raw of ['', '{}', 'null', '[]', '{"tool_input":null}', GARBLED]) {
    for (const mode of ['command', 'edit', 'stop', 'bogus']) {
      let d;
      assert.doesNotThrow(() => { d = decide(mode, raw, dir); }, `${mode} ${raw}`);
      assert.equal(typeof d.block, 'boolean');
    }
  }
});

test('decide with the SWARM_ROOT env var pointing at the project from another folder', (t) => {
  const dir = mkRun(t);
  const elsewhere = tmp(t);
  const r = hook('command', cmdInput(elsewhere, 'git push'), elsewhere, { SWARM_ROOT: dir });
  assert.equal(r.status, 2);
});
