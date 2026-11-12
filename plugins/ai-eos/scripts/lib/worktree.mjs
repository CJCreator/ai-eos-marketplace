// Several features at once: one AI-EOS workflow per git worktree.
//
// `aieos worktree new <name>` adds `<parent>/<repo>-aieos-<name>` on branch `ai-eos/<name>`, starts a fresh
// workflow there (its own workflow id, `WF-<date>-<name>-xxxx`) and records it in the main checkout's
// registry `engineering/.ai-eos/worktrees.json` (gitignored). The worktree keeps a pointer back to the main
// checkout in its own `engineering/.ai-eos/worktree.json` (gitignored).
//
// Merge-friendliness: every workflow record lives in the live workspace (`engineering/.ai-eos/**` and the
// workflow Markdown), which two branches would both rewrite. Archiving inside a worktree copies the records to
// `engineering/archive/<workflow_id>/` (unique per worktree) and then restores the live workspace to the base
// commit's content, so the branch's net change there is zero and only the archive directory, the code and the
// repository-level Markdown (requirements, analysis, architecture, risks, decisions) and config travel back.
//
// git runs through spawnSync without a shell (argument arrays, no quoting), so paths with spaces and Windows
// drive paths are passed as they are.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RuleError, UsageError } from './errors.mjs';
import { ENGINEERING_FILES, initWorkspace } from './init.mjs';
import { atomicWrite, atomicWriteJson, exists, nowIso, readJson, updateJson } from './io.mjs';
import { normalizeAbs, relToRoot, toPosix, workspace } from './paths.mjs';

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const BRANCH_PREFIX = 'ai-eos/';
export const REGISTRY_FILE = 'worktrees.json';
export const POINTER_FILE = 'worktree.json';

/** Engineering inputs that describe the repository, copied into a new worktree when its base lacks them. */
export const SHARED_INPUTS = ['ai-eos.config.json', 'requirements.md', 'repo-analysis.md', 'architecture.md', 'risks.md', 'decisions.md'];

/** Workflow Markdown the archive resets: restored to the base's content when a worktree workflow is archived. */
const WORKFLOW_MARKDOWN = ENGINEERING_FILES.filter((n) => !['requirements.md', 'repo-analysis.md', 'architecture.md', 'risks.md', 'decisions.md'].includes(n));

/** Files a merge of two archived worktree branches may still conflict in, and why (shown by `worktree list`). */
export const MANUAL_MERGE = [
  'engineering/requirements.md: requirement sections added by both branches (and their REQ ids, which may collide), and Status rows the archive marks implemented when they sit next to each other',
  'engineering/repo-analysis.md, architecture.md, risks.md, decisions.md: edited by both features',
  'engineering/ai-eos.config.json: checks added by both features (`aieos check add`)',
  'application code both features change, as with any two branches',
];

export function registryPath(mainRoot) {
  return `${workspace(mainRoot).dot}/${REGISTRY_FILE}`;
}

export function pointerPath(root) {
  return `${workspace(root).dot}/${POINTER_FILE}`;
}

/** The worktree pointer of this checkout ({ name, branch, base, main_root, workflow_id }), or null. */
export function readPointer(root) {
  try {
    const p = readJson(pointerPath(root), null);
    return p && typeof p.name === 'string' && typeof p.main_root === 'string' ? p : null;
  } catch {
    return null;
  }
}

export function loadRegistry(mainRoot) {
  try {
    const r = readJson(registryPath(mainRoot), null);
    return { worktrees: Array.isArray(r?.worktrees) ? r.worktrees.filter((w) => w && typeof w.name === 'string' && typeof w.path === 'string') : [] };
  } catch {
    return { worktrees: [] };
  }
}

/** Run git without a shell. Throws a RuleError when git itself is missing. */
export function git(cwd, args, { input, buffer = false } = {}) {
  const r = spawnSync('git', args, {
    cwd, input, encoding: buffer ? 'buffer' : 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 64 * 1024 * 1024, shell: false,
  });
  if (r.error) {
    if (r.error.code === 'ENOENT') throw new RuleError('git is not installed or not on PATH; `aieos worktree` needs git');
    throw new RuleError(`git ${args[0]} failed: ${r.error.message}`);
  }
  const text = (v) => (buffer ? v : String(v ?? ''));
  return { ok: r.status === 0, status: r.status, stdout: text(r.stdout), stderr: buffer ? String(r.stderr ?? '') : String(r.stderr ?? '').trim() };
}

function gitOut(cwd, args, what) {
  const r = git(cwd, args);
  if (!r.ok) throw new RuleError(`${what}: ${r.stderr || `git ${args.join(' ')} exited ${r.status}`}`);
  return r.stdout.trim();
}

/** The checkouts git knows ([{ path, branch, head }]); the first is the main checkout. */
export function gitWorktrees(root) {
  const r = git(root, ['worktree', 'list', '--porcelain']);
  if (!r.ok) throw new RuleError(`Not a git repository (or git too old for worktrees): ${root}. \`aieos worktree\` needs a git repository with at least one commit.`);
  const out = [];
  let cur = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: normalizeAbs(line.slice(9)), branch: null, head: null };
      out.push(cur);
    } else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
  }
  return out;
}

const samePath = (a, b) => (relToRoot(a, b) === '' && relToRoot(b, a) === '') || realAbs(a) === realAbs(b);

/** The main checkout's root for any checkout of the repository (the project root itself when it is the main one). */
export function mainRootOf(root) {
  const pointer = readPointer(root);
  if (pointer && fs.existsSync(pointer.main_root)) return normalizeAbs(pointer.main_root);
  const list = gitWorktrees(root);
  if (!list.length) throw new RuleError(`Cannot find the main checkout of ${root}`);
  const top = normalizeAbs(gitOut(root, ['rev-parse', '--show-toplevel'], 'Not a git repository'));
  // The project may sit in a subdirectory of the repository: keep that offset in the main checkout.
  // Real paths on both sides: git reports resolved names (macOS /private/var, Windows long names for 8.3 temp dirs).
  const offset = toPosix(path.relative(realAbs(top), realAbs(root)));
  return normalizeAbs(path.join(list[0].path, offset));
}

export function validateName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new UsageError(`Worktree name must be 1-40 characters of lowercase letters, digits and dashes, starting with a letter or digit (got ${JSON.stringify(name ?? '')})`);
  }
  return name;
}

/** `<parent of the repository>/<repository folder>-aieos-<name>`. */
export function worktreePathFor(mainRoot, name) {
  const top = normalizeAbs(gitOut(mainRoot, ['rev-parse', '--show-toplevel'], 'Not a git repository'));
  return normalizeAbs(path.join(path.dirname(top), `${path.basename(top)}-aieos-${name}`));
}

export function projectIn(worktreeTop, mainRoot) {
  const top = normalizeAbs(gitOut(mainRoot, ['rev-parse', '--show-toplevel'], 'Not a git repository'));
  return normalizeAbs(path.join(worktreeTop, toPosix(path.relative(realAbs(top), realAbs(mainRoot)))));
}

function freshWorkflowId(name) {
  return `WF-${nowIso().slice(0, 10).replace(/-/g, '')}-${name}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Create a worktree with its own workflow. Returns { name, branch, path, base, workflow_id, copied, start }.
 */
export async function createWorktree(root, name, { base } = {}) {
  validateName(name);
  const mainRoot = mainRootOf(root);
  const registry = loadRegistry(mainRoot);
  if (registry.worktrees.some((w) => w.name === name)) throw new RuleError(`A worktree named "${name}" is already registered; pick another name or \`aieos worktree remove ${name}\` first`);
  const branch = `${BRANCH_PREFIX}${name}`;
  if (git(mainRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok) {
    throw new RuleError(`Branch ${branch} already exists; pick another name, or delete the branch yourself (\`git branch -d ${branch}\`) if it is merged`);
  }
  const ref = typeof base === 'string' && base ? base : 'HEAD';
  // A ref is never an option: `--base --foo` must not reach git as a flag.
  if (ref.startsWith('-')) throw new UsageError(`--base must be a branch, tag or commit, not an option (got ${JSON.stringify(ref)})`);
  const baseSha = git(mainRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!baseSha.ok) {
    throw new RuleError(ref === 'HEAD' ? 'The repository has no commit yet: commit something first (a worktree starts from a commit)' : `Unknown base ref "${ref}"`);
  }
  const sha = baseSha.stdout.trim();
  const wtTop = worktreePathFor(mainRoot, name);
  if (fs.existsSync(wtTop)) throw new RuleError(`${wtTop} already exists; remove it or pick another name`);

  const add = git(mainRoot, ['worktree', 'add', '-b', branch, wtTop, sha]);
  if (!add.ok) throw new RuleError(`git worktree add failed: ${add.stderr}`);
  const wtRoot = projectIn(wtTop, mainRoot);
  try {
    // Loaded here, not at the top: archive.mjs imports this module (restoreBaseWorkspace), and the guard hooks
    // that import siblingWorktreeOf need none of the archive code.
    const { resetLiveWorkspace } = await import('./archive.mjs');
    // Shared inputs first: a missing file is copied from the main checkout before init would write a template.
    const copied = [];
    const mainWs = workspace(mainRoot);
    const wtWs = workspace(wtRoot);
    for (const file of SHARED_INPUTS) {
      const src = file === 'ai-eos.config.json' ? mainWs.config : mainWs.md(file);
      const dest = file === 'ai-eos.config.json' ? wtWs.config : wtWs.md(file);
      if (!exists(dest) && exists(src)) {
        atomicWrite(dest, fs.readFileSync(src));
        copied.push(`engineering/${file}`);
      }
    }
    initWorkspace(wtRoot);
    // Always a fresh workflow: the base may carry the main checkout's workflow (any state), and two worktrees
    // must never share a workflow id (their archives would collide).
    const workflowId = freshWorkflowId(name);
    resetLiveWorkspace(wtRoot, { workflowId });
    atomicWriteJson(pointerPath(wtRoot), { name, branch, base: sha, main_root: mainRoot, workflow_id: workflowId, created_at: nowIso() });
    // Keep the main checkout's registry out of git: refresh its ignore file when it has a workspace.
    if (fs.existsSync(mainWs.state)) initWorkspace(mainRoot);
    const entry = { name, branch, path: wtRoot, base: sha, workflow_id: workflowId, created_at: nowIso() };
    updateJson(registryPath(mainRoot), { worktrees: [] }, (r) => {
      r.worktrees = (Array.isArray(r.worktrees) ? r.worktrees : []).filter((w) => w?.name !== name);
      r.worktrees.push(entry);
    });
    return { ...entry, main_root: mainRoot, copied, start: startCommand(wtRoot) };
  } catch (err) {
    // Roll back: the checkout, and the branch just created at the base (it has no commits of its own).
    git(mainRoot, ['worktree', 'remove', '--force', wtTop]);
    git(mainRoot, ['branch', '-D', branch]);
    throw err;
  }
}

export function startCommand(p) {
  return process.platform === 'win32' ? `cd /d "${p.replace(/\//g, '\\')}" && claude` : `cd '${p.replace(/'/g, `'\\''`)}' && claude`;
}

/** The archive directory (relative to the worktree root) holding this workflow's archive.json, or null. */
export function findArchive(wtRoot, workflowId) {
  if (!workflowId) return null;
  const dir = path.join(workspace(wtRoot).eng, 'archive');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const n of names.filter((x) => x === workflowId || x.startsWith(`${workflowId}-`)).sort().reverse()) {
    try {
      const a = readJson(path.join(dir, n, 'archive.json'), null);
      if (a?.workflow_id === workflowId) return { dir: `engineering/archive/${n}`, final_state: a.final_state ?? null, archived_at: a.archived_at ?? null };
    } catch { /* unreadable: not this one */ }
  }
  return null;
}

/** True when the branch has commits of its own and all of them are in the main checkout's HEAD. */
export function isMerged(mainRoot, entry) {
  const tip = git(mainRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${entry.branch}`]);
  if (!tip.ok) return false;
  if (entry.base && tip.stdout.trim() === entry.base) return false;
  return git(mainRoot, ['merge-base', '--is-ancestor', `refs/heads/${entry.branch}`, 'HEAD']).ok;
}

/** One registered worktree's status, reading its state.json read-only. */
export function worktreeStatus(mainRoot, entry, { known = null, self = null } = {}) {
  const present = fs.existsSync(entry.path) && (known === null || known.some((p) => samePath(p, entry.path) || relToRoot(entry.path, p) !== null));
  const row = {
    name: entry.name, branch: entry.branch, path: entry.path, workflow_id: entry.workflow_id ?? null,
    status: present ? 'active' : 'missing', state: null, percent: null, eta_ms: null, archived: null, merged: false,
    self: self !== null && samePath(self, entry.path),
  };
  if (!present) return row;
  const archived = findArchive(entry.path, entry.workflow_id);
  if (archived) {
    row.status = 'archived';
    row.archived = archived;
    row.state = archived.final_state;
    row.percent = archived.final_state === 'COMPLETED' ? 100 : null;
    row.eta_ms = archived.final_state === 'COMPLETED' ? 0 : null;
  } else {
    let s = null;
    try { s = readJson(workspace(entry.path).state, null); } catch { s = null; }
    if (s && (!entry.workflow_id || s.workflow_id === entry.workflow_id)) {
      row.state = s.state ?? null;
      row.percent = Number.isFinite(s.progress?.percent) ? s.progress.percent : 0;
      row.eta_ms = Number.isFinite(s.progress?.eta_ms) ? s.progress.eta_ms : null;
    } else row.status = s ? 'foreign' : 'no-workspace';
  }
  try { row.merged = isMerged(mainRoot, entry); } catch { row.merged = false; }
  // Merge guard: a branch that carries changes to the live workspace (its workflow was committed unarchived, or the
  // archive's base restore was not committed) collides with other branches on EV-0001, F-001, state.json, ...
  row.live_workspace_files = [];
  try {
    if (entry.base) {
      const d = git(mainRoot, ['diff', '--name-only', '-z', entry.base, `refs/heads/${entry.branch}`, '--', 'engineering/.ai-eos']);
      if (d.ok) row.live_workspace_files = d.stdout.split('\0').filter(Boolean);
    }
  } catch { /* advisory */ }
  return row;
}

export function listWorktrees(root) {
  const mainRoot = mainRootOf(root);
  let known = null;
  try { known = gitWorktrees(mainRoot).map((w) => w.path); } catch { known = null; }
  const rows = loadRegistry(mainRoot).worktrees.map((e) => worktreeStatus(mainRoot, e, { known, self: root }));
  return { main_root: mainRoot, worktrees: rows, manual_merge: MANUAL_MERGE };
}

/**
 * Remove a registered worktree (never its branch). Refuses unless its workflow was archived COMPLETED or its
 * branch is merged into the main checkout's HEAD, unless `force`.
 */
export function removeWorktree(root, name, { force = false } = {}) {
  validateName(name);
  const mainRoot = mainRootOf(root);
  const entry = loadRegistry(mainRoot).worktrees.find((w) => w.name === name);
  if (!entry) throw new RuleError(`No registered worktree named "${name}" (see \`aieos worktree list\`)`);
  if (relToRoot(root, entry.path) !== null) throw new RuleError(`Run \`aieos worktree remove ${name}\` from the main checkout (${mainRoot}), not from inside the worktree`);
  const row = worktreeStatus(mainRoot, entry);
  const finished = row.archived && row.archived.final_state === 'COMPLETED';
  if (row.status !== 'missing' && !force && !finished && !row.merged) {
    throw new RuleError(`The workflow in ${name} is ${row.archived ? `archived as ${row.archived.final_state}` : row.state ?? 'not started'} and ${entry.branch} is not merged. Finish and archive it (or merge the branch), or re-run with --force`);
  }
  let gitRemoved = false;
  if (row.status !== 'missing') {
    const top = git(entry.path, ['rev-parse', '--show-toplevel']);
    const target = top.ok ? top.stdout.trim() : entry.path;
    const r = git(mainRoot, ['worktree', 'remove', ...(force ? ['--force'] : []), target]);
    if (!r.ok) throw new RuleError(`git worktree remove failed: ${r.stderr}${force ? '' : ' (uncommitted changes? commit them, or re-run with --force to discard them)'}`);
    gitRemoved = true;
  } else {
    git(mainRoot, ['worktree', 'prune']);
  }
  updateJson(registryPath(mainRoot), { worktrees: [] }, (r) => {
    r.worktrees = (Array.isArray(r.worktrees) ? r.worktrees : []).filter((w) => w?.name !== name);
  });
  return { name, branch: entry.branch, path: entry.path, removed: gitRemoved, was: row.status, merged: row.merged, branch_kept: true };
}

function walk(dir, base, out) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const rel = `${base}/${e.name}`;
    if (e.isDirectory()) walk(path.join(dir, e.name), rel, out);
    else out.push(rel);
  }
  return out;
}

/**
 * After an archive inside a worktree: put the live workspace (engineering/.ai-eos/** and the workflow Markdown)
 * back to the base commit's content, deleting files the base did not have unless git ignores them. Returns
 * { base, restored, removed } or null outside a worktree. The archive directory and repository-level Markdown
 * are untouched, so they are what the branch carries back.
 */
export function restoreBaseWorkspace(root) {
  const pointer = readPointer(root);
  if (!pointer || !pointer.base) return null;
  const base = pointer.base;
  const scope = ['engineering/.ai-eos', ...WORKFLOW_MARKDOWN.map((n) => `engineering/${n}`)];
  const ls = git(root, ['ls-tree', '-r', '-z', '--name-only', base, '--', ...scope]);
  if (!ls.ok) throw new RuleError(`Cannot read the base commit ${base.slice(0, 12)}: ${ls.stderr}`);
  const baseFiles = ls.stdout.split('\0').filter(Boolean);
  const restored = [];
  for (const rel of baseFiles) {
    const show = git(root, ['show', `${base}:./${rel}`], { buffer: true });
    if (!show.ok) continue;
    atomicWrite(path.join(root, rel), show.stdout);
    restored.push(rel);
  }
  const keep = new Set(baseFiles);
  const removed = [];
  // Repeat until stable: removing an ignore file the base lacks (engineering/.ai-eos/.gitignore) un-ignores
  // the runtime files it covered, which then go too.
  for (let pass = 0; pass < 4; pass++) {
    const candidates = [
      ...walk(workspace(root).dot, 'engineering/.ai-eos', []),
      ...WORKFLOW_MARKDOWN.map((n) => `engineering/${n}`).filter((rel) => fs.existsSync(path.join(root, rel))),
    ].filter((rel) => !keep.has(rel));
    if (!candidates.length) break;
    let ignored = new Set();
    const ci = git(root, ['check-ignore', '-z', '--stdin'], { input: candidates.join('\0') + '\0' });
    // check-ignore --stdin -z reads NUL-separated paths and prints the ignored ones (exit 1: none ignored).
    if (ci.ok) ignored = new Set(ci.stdout.split('\0').filter(Boolean));
    const doomed = candidates.filter((rel) => !ignored.has(rel));
    if (!doomed.length) break;
    for (const rel of doomed) {
      try {
        fs.rmSync(path.join(root, rel), { force: true, maxRetries: 10, retryDelay: 50 });
        removed.push(rel);
      } catch { /* left for the developer; git status shows it */ }
    }
  }
  // Drop directories the removals emptied (git does not track empty ones; this keeps the tree tidy).
  const prune = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) if (e.isDirectory()) prune(path.join(dir, e.name));
    try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* not empty */ }
  };
  prune(workspace(root).dot);
  return { base, restored, removed, branch: pointer.branch, name: pointer.name };
}

/**
 * The registered sibling checkout that holds `absPath` (another worktree, or the main checkout when `root` is a
 * worktree), or null. File reads only (no git): cheap enough for a guard hook.
 */
export function siblingWorktreeOf(root, absPath) {
  if (relToRoot(absPath, root) !== null) return null;
  // Compare real paths: git records resolved paths (macOS /var is /private/var), while a tool call or the
  // session's cwd may name the same directory through a symlink.
  const realRoot = realAbs(root);
  const realTarget = realAbs(absPath);
  if (relToRoot(realTarget, realRoot) !== null) return null;
  const pointer = readPointer(root);
  const mainRoot = pointer ? normalizeAbs(pointer.main_root) : normalizeAbs(root);
  const candidates = loadRegistry(mainRoot).worktrees.map((w) => ({ name: w.name, path: w.path }));
  if (pointer) candidates.push({ name: 'main', path: mainRoot });
  for (const c of candidates) {
    const real = realAbs(c.path);
    if (samePath(c.path, root) || samePath(real, realRoot)) continue;
    if (relToRoot(absPath, c.path) !== null || relToRoot(realTarget, real) !== null) return c;
  }
  return null;
}

/** The real path of `p`, resolving symlinks through its nearest existing ancestor (the file itself may not exist yet). */
export function realAbs(p) {
  let cur = normalizeAbs(p);
  const rest = [];
  for (;;) {
    try {
      const real = normalizeAbs(fs.realpathSync.native(cur));
      return rest.length ? `${real}/${rest.reverse().join('/')}` : real;
    } catch {
      const parent = normalizeAbs(path.dirname(cur));
      if (parent === cur) return normalizeAbs(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}
