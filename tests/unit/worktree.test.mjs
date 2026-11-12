// Unit tests (plan Q2): `aieos worktree new|list|remove` on real git repositories (WT-1), merge-friendliness of
// two archived worktree workflows (WT-2) and the guards on a sibling worktree's files (WT-3).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { mainRootOf, projectIn, realAbs, siblingWorktreeOf, worktreePathFor } from '../../plugins/ai-eos/scripts/lib/worktree.mjs';
import { aieos, cleanup, decisionOf, hook, tempDir } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/** A git repository (folder name with a space) holding a committed AI-EOS workspace; returns its root. */
function repo({ workspace = true } = {}) {
  const parent = tempDir('aieos-wt-');
  dirs.push(parent);
  const root = path.join(parent, 'my repo');
  fs.mkdirSync(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'AI-EOS Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
  if (workspace) assert.equal(aieos(root, ['init']).code, 0);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  return root;
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const stateOf = (root) => readJson(path.join(root, 'engineering', '.ai-eos', 'state.json'));

/** Mark a workflow COMPLETED directly in its state file (the transitions themselves are tested elsewhere). */
function complete(root) {
  const file = path.join(root, 'engineering', '.ai-eos', 'state.json');
  const s = readJson(file);
  s.history.push({ at: new Date().toISOString(), from: s.state, to: 'COMPLETED', actor: 'test', reason: 'test' });
  s.state = 'COMPLETED';
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
}

test('WT-1: worktree new refuses outside git, before the first commit, a bad name and an existing branch', () => {
  const bare = tempDir('aieos-nogit-');
  dirs.push(bare);
  let r = aieos(bare, ['worktree', 'new', 'auth']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Not a git repository/);

  const empty = tempDir('aieos-nocommit-');
  dirs.push(empty);
  git(empty, 'init', '-q');
  r = aieos(empty, ['worktree', 'new', 'auth']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no commit yet/);

  const root = repo();
  r = aieos(root, ['worktree', 'new', '../x']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /lowercase letters, digits and dashes/);
  assert.ok(git(root, 'branch', 'ai-eos/taken').ok);
  r = aieos(root, ['worktree', 'new', 'taken']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Branch ai-eos\/taken already exists/);
  r = aieos(root, ['worktree', 'new', 'auth', '--base', 'no-such-ref']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Unknown base ref/);
  r = aieos(root, ['worktree', 'list', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.worktrees, []);
});

test('WT-1: new creates the checkout, a fresh workflow and the registry entry; list reads it; remove refuses an unfinished workflow', () => {
  const root = repo();
  const r = aieos(root, ['worktree', 'new', 'auth', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const wt = r.json.path;
  assert.equal(r.json.branch, 'ai-eos/auth');
  assert.equal(path.basename(wt), 'my repo-aieos-auth');
  assert.equal(realAbs(path.dirname(wt)), realAbs(path.dirname(root)));
  assert.match(r.json.workflow_id, /^WF-\d{8}-auth-[a-z0-9]+$/);
  assert.match(r.json.start, /my repo-aieos-auth/);
  assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD').out, 'ai-eos/auth');
  assert.equal(stateOf(wt).workflow_id, r.json.workflow_id);
  assert.equal(stateOf(wt).state, 'DRAFT');
  assert.notEqual(stateOf(root).workflow_id, r.json.workflow_id);
  // The registry and the pointer stay out of git.
  assert.equal(git(root, 'status', '--porcelain', '--', 'engineering/.ai-eos/worktrees.json').out, '');
  assert.equal(git(wt, 'check-ignore', 'engineering/.ai-eos/worktree.json').ok, true);
  assert.equal(realAbs(readJson(path.join(wt, 'engineering', '.ai-eos', 'worktree.json')).main_root), realAbs(root));

  const again = aieos(root, ['worktree', 'new', 'auth']);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already registered/);

  // list, from the main checkout and from the worktree (which marks itself).
  let list = aieos(root, ['worktree', 'list', '--json']);
  assert.equal(list.code, 0, list.stderr);
  assert.equal(list.json.worktrees.length, 1);
  assert.deepEqual(
    (({ name, branch, status, state, percent, self, merged }) => ({ name, branch, status, state, percent, self, merged }))(list.json.worktrees[0]),
    { name: 'auth', branch: 'ai-eos/auth', status: 'active', state: 'DRAFT', percent: 0, self: false, merged: false },
  );
  assert.ok('eta_ms' in list.json.worktrees[0]);
  list = aieos(wt, ['worktree', 'list', '--json']);
  assert.equal(list.json.worktrees[0].self, true);
  assert.match(aieos(root, ['worktree', 'list']).stdout, /auth\s+ai-eos\/auth\s+DRAFT 0%/);

  // remove: refused while unfinished, refused from inside the worktree, done with --force; the branch stays.
  let rm = aieos(root, ['worktree', 'remove', 'auth']);
  assert.equal(rm.code, 1);
  assert.match(rm.stderr, /not merged/);
  rm = aieos(wt, ['worktree', 'remove', 'auth', '--force']);
  assert.equal(rm.code, 1);
  assert.match(rm.stderr, /from the main checkout/);
  rm = aieos(root, ['worktree', 'remove', 'auth', '--force', '--json']);
  assert.equal(rm.code, 0, rm.stderr);
  assert.equal(rm.json.removed, true);
  assert.equal(fs.existsSync(wt), false);
  assert.ok(git(root, 'rev-parse', '--verify', 'refs/heads/ai-eos/auth').ok, 'the branch is never deleted');
  assert.deepEqual(aieos(root, ['worktree', 'list', '--json']).json.worktrees, []);
});

test('WT-1: a worktree deleted behind the engine is listed missing and can be unregistered', () => {
  const root = repo();
  const wt = aieos(root, ['worktree', 'new', 'gone', '--json']).json.path;
  fs.rmSync(wt, { recursive: true, force: true });
  assert.equal(aieos(root, ['worktree', 'list', '--json']).json.worktrees[0].status, 'missing');
  const rm = aieos(root, ['worktree', 'remove', 'gone', '--json']);
  assert.equal(rm.code, 0, rm.stderr);
  assert.equal(rm.json.removed, false);
  assert.deepEqual(aieos(root, ['worktree', 'list', '--json']).json.worktrees, []);
});

test('WT-1: a COMPLETED workflow archived in its worktree is removable without --force', () => {
  const root = repo();
  const wt = aieos(root, ['worktree', 'new', 'done', '--json']).json.path;
  fs.writeFileSync(path.join(wt, 'feature.js'), 'export const done = true;\n');
  complete(wt);
  const a = aieos(wt, ['archive', '--force', '--reason', 'test fabricates the COMPLETED state, the gate is not satisfied', '--json']);
  assert.equal(a.code, 0, a.stderr);
  assert.ok(a.json.worktree, 'the archive reports the base restore');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'done feature');
  const row = aieos(root, ['worktree', 'list', '--json']).json.worktrees[0];
  assert.equal(row.status, 'archived');
  assert.equal(row.state, 'COMPLETED');
  assert.equal(row.percent, 100);
  const rm = aieos(root, ['worktree', 'remove', 'done', '--json']);
  assert.equal(rm.code, 0, rm.stderr);
  assert.equal(rm.json.removed, true);
});

test('WT-2: two worktree workflows get distinct ids; their archived branches merge back conflicting only in requirements.md', () => {
  const root = repo();
  const baseState = fs.readFileSync(path.join(root, 'engineering', '.ai-eos', 'state.json'), 'utf8');
  const made = {};
  for (const name of ['auth', 'billing']) {
    const r = aieos(root, ['worktree', 'new', name, '--json']);
    assert.equal(r.code, 0, r.stderr);
    made[name] = r.json;
  }
  assert.notEqual(made.auth.workflow_id, made.billing.workflow_id);

  for (const name of ['auth', 'billing']) {
    const wt = made[name].path;
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'src', `${name}.js`), `export const ${name} = 1;\n`);
    // Both workflows record EV-0001, F-001 and their own requirement at the end of requirements.md.
    let r = aieos(wt, ['check', 'add', 'CHK-UNIT', '--name', 'unit tests', '--command', 'node -e 0', '--category', 'unit']);
    assert.equal(r.code, 0, r.stderr);
    r = aieos(wt, ['check', 'run', 'CHK-UNIT', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(wt, 'engineering', '.ai-eos', 'evidence', 'EV-0001.json')));
    r = aieos(wt, ['finding', 'add', '--severity', 'minor', '--title', `${name} nit`]);
    assert.equal(r.code, 0, r.stderr);
    fs.appendFileSync(path.join(wt, 'engineering', 'requirements.md'), `\n## REQ-${name === 'auth' ? '101' : '201'} ${name}\n\n| Field | Value |\n|---|---|\n| Status | proposed |\n`);
    git(wt, 'add', '-A');
    git(wt, 'commit', '-qm', `${name}: work in progress`);
    complete(wt);
    r = aieos(wt, ['archive', '--force', '--reason', 'test fabricates the COMPLETED state, the gate is not satisfied', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.archive_dir, `engineering/archive/${made[name].workflow_id}`);
    git(wt, 'add', '-A');
    git(wt, 'commit', '-qm', `${name}: archived`);
    // The branch's net change to the live workspace is nothing: only the archive, code and repository Markdown.
    const changed = git(wt, 'diff', '--name-only', made[name].base, 'HEAD').out.split('\n').filter(Boolean);
    assert.deepEqual(changed.filter((f) => !f.startsWith('engineering/archive/')).sort(), ['engineering/ai-eos.config.json', 'engineering/requirements.md', `src/${name}.js`]);
    assert.ok(changed.includes(`engineering/archive/${made[name].workflow_id}/.ai-eos/evidence/EV-0001.json`));
  }

  const first = git(root, 'merge', '--no-edit', 'ai-eos/auth');
  assert.ok(first.ok, `${first.out}\n${first.err}`);
  const second = git(root, 'merge', '--no-edit', 'ai-eos/billing');
  assert.equal(second.ok, false, 'both features appended a requirement: the documented conflict');
  // The identical check both added merges cleanly; requirements both appended at the end do not.
  const conflicts = git(root, 'diff', '--name-only', '--diff-filter=U').out.split('\n').filter(Boolean).sort();
  assert.deepEqual(conflicts, ['engineering/requirements.md']);
  // Every workflow record merged cleanly: two unique archives, the live workspace untouched.
  for (const name of ['auth', 'billing']) {
    assert.ok(fs.existsSync(path.join(root, 'engineering', 'archive', made[name].workflow_id, '.ai-eos', 'evidence', 'EV-0001.json')));
    assert.ok(fs.existsSync(path.join(root, 'src', `${name}.js`)));
  }
  assert.equal(fs.readFileSync(path.join(root, 'engineering', '.ai-eos', 'state.json'), 'utf8'), baseState);
  git(root, 'merge', '--abort');

  // Both branches are merged once the conflicts are resolved: remove needs no --force then.
  git(root, 'merge', '--no-edit', '-X', 'ours', 'ai-eos/billing');
  const rows = aieos(root, ['worktree', 'list', '--json']).json.worktrees;
  assert.deepEqual(rows.map((w) => [w.name, w.merged]), [['auth', true], ['billing', true]]);
});

test('WT-2: a base without a committed workspace: the archived branch leaves no live workspace files behind', () => {
  const root = repo({ workspace: false });
  const r = aieos(root, ['worktree', 'new', 'solo', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const wt = r.json.path;
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'workspace');
  complete(wt);
  assert.equal(aieos(wt, ['archive', '--force', '--reason', 'test fabricates the COMPLETED state, the gate is not satisfied', '--json']).code, 0);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'archived');
  const changed = git(wt, 'diff', '--name-only', r.json.base, 'HEAD').out.split('\n').filter(Boolean);
  assert.ok(changed.length > 0);
  assert.deepEqual(changed.filter((f) => !f.startsWith('engineering/archive/') && !/^engineering\/(requirements|repo-analysis|architecture|risks|decisions)\.md$|^engineering\/ai-eos\.config\.json$/.test(f)), []);
  assert.equal(git(wt, 'status', '--porcelain').out, '', 'nothing left untracked');
});

test('WT-3: siblingWorktreeOf names the registered sibling checkout holding a path, never the own one', () => {
  const root = repo();
  const wt = aieos(root, ['worktree', 'new', 'auth', '--json']).json.path;
  assert.equal(siblingWorktreeOf(root, `${wt}/src/x.js`)?.name, 'auth');
  assert.equal(realAbs(siblingWorktreeOf(root, `${wt}/src/x.js`).path), realAbs(wt));
  assert.equal(siblingWorktreeOf(root, `${root}/src/x.js`), null);
  assert.equal(siblingWorktreeOf(root, path.join(path.dirname(root), 'elsewhere', 'x.js')), null);
  assert.equal(siblingWorktreeOf(wt, `${root}/README.md`)?.name, 'main');
  assert.equal(realAbs(siblingWorktreeOf(wt, `${root}/README.md`).path), realAbs(root));
  assert.equal(siblingWorktreeOf(wt, `${wt}/README.md`), null);
});

test('WT-3: an AI-EOS agent in the main checkout is denied a write into a sibling worktree', () => {
  const root = repo();
  const wt = aieos(root, ['worktree', 'new', 'auth', '--json']).json.path;
  const target = path.join(wt, 'README.md');
  const sub = { agent_id: 'agent-1', agent_type: 'ai-eos:backend-engineer' };
  assert.equal(decisionOf(hook('guard-write', { ...sub, cwd: root, tool_name: 'Write', tool_input: { file_path: target, content: 'x' } })), 'deny');
  assert.equal(decisionOf(hook('guard-write', { ...sub, cwd: root, tool_name: 'Edit', tool_input: { file_path: target, old_string: 'a', new_string: 'b' } })), 'deny');
});

// Needs the sibling-worktree rule in scripts/lib/policy.mjs (plan Q2, WT-3); see the worktree report.
test('WT-3: the main session is denied a write into a sibling worktree, by Write and by shell', () => {
  const root = repo();
  const wt = aieos(root, ['worktree', 'new', 'auth', '--json']).json.path;
  const target = path.join(wt, 'README.md');
  assert.equal(decisionOf(hook('guard-write', { cwd: root, tool_name: 'Write', tool_input: { file_path: target, content: 'x' } })), 'deny');
  assert.equal(decisionOf(hook('guard-bash', { cwd: root, tool_name: 'Bash', tool_input: { command: `echo x > "${target}"` } })), 'deny');
  // From the worktree, the main checkout is the sibling.
  assert.equal(decisionOf(hook('guard-write', { cwd: wt, tool_name: 'Write', tool_input: { file_path: path.join(root, 'README.md'), content: 'x' } })), 'deny');
});

// Windows names temp dirs in 8.3 form (RUNNER~1) while git reports long names; macOS /var is /private/var. A project
// root spelled differently from git's must still map to itself, and the new worktree to <repo>-aieos-<name>.
test('WT-1: a project root reached through a symlink resolves to the same checkout and worktree path', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, () => {
  const root = repo();
  const link = path.join(tempDir(), 'via-link');
  fs.symlinkSync(path.dirname(root), link, 'dir');
  const viaLink = path.join(link, path.basename(root));
  assert.equal(realAbs(mainRootOf(viaLink)), realAbs(root));
  const wtTop = worktreePathFor(viaLink, 'auth');
  assert.equal(path.basename(wtTop), `${path.basename(root)}-aieos-auth`);
  // The project inside the new worktree is the worktree itself, not a path back into the main checkout.
  assert.equal(realAbs(projectIn(wtTop, viaLink)), realAbs(wtTop));
  const r = aieos(viaLink, ['worktree', 'new', 'auth', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(path.basename(r.json.path), `${path.basename(root)}-aieos-auth`);
  assert.equal(siblingWorktreeOf(viaLink, path.join(r.json.path, 'x.js'))?.name, 'auth');
});

test('WT-4: --base never reaches git as an option', () => {
  const root = repo();
  const r = aieos(root, ['worktree', 'new', 'dash', '--base=--help']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /not an option/);
  assert.deepEqual(aieos(root, ['worktree', 'list', '--json']).json.worktrees, []);
  assert.ok(!git(root, 'show-ref', '--verify', '--quiet', 'refs/heads/ai-eos/dash').ok, 'no branch was created');
});

test('WT-4: worktree list warns when a branch carries live workspace changes (merge guard), and not after the archive restore', () => {
  const root = repo();
  const made = aieos(root, ['worktree', 'new', 'guard', '--json']).json;
  const wt = made.path;
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'committed the live workflow unarchived');
  let list = aieos(root, ['worktree', 'list', '--json']);
  assert.ok(list.json.worktrees[0].live_workspace_files.length > 0);
  assert.match(aieos(root, ['worktree', 'list']).stdout, /WARNING: ai-eos\/guard changes \d+ live workspace file/);
  complete(wt);
  assert.equal(aieos(wt, ['archive', '--force', '--reason', 'test fabricates the COMPLETED state', '--json']).code, 0);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'archived');
  list = aieos(root, ['worktree', 'list', '--json']);
  assert.deepEqual(list.json.worktrees[0].live_workspace_files, [], 'the base restore leaves a net-zero live workspace');
  assert.doesNotMatch(aieos(root, ['worktree', 'list']).stdout, /WARNING/);
});
