// Per-task snapshots (1.11): what a task's owned files looked like when its lock was acquired, so that the work an
// agent left behind can be undone explicitly (`aieos task revert <TASK>`, cmd/task.mjs) and a cancelled speculative
// start can be put back automatically (lib/speculative.mjs). Every `lock acquire` takes one (cmd/lock.mjs); every lock
// release records the end hash of each owned file (lib/locks.mjs removeLock -> endTaskSnapshot).
//
// - recordTaskSnapshot: HEAD as `base`, and every file inside the task's ownership with its SHA-256. A file equal to its
//   blob in `base` is restored from git (source 'base'); a dirty or untracked file is copied under
//   engineering/.ai-eos/snapshots/<id>/ (source 'snapshot'). The copy is capped (MAX_COPY_FILES / MAX_COPY_BYTES):
//   past the cap the file is only hashed (source 'uncopied'), the snapshot is `partial: true`, and a revert refuses
//   those paths. No git stash is ever used (it is shared with every worktree and session), and the index is never written.
// - endTaskSnapshot: at lock release, the hash of every owned file ({ path: sha | absent }): the state the task left.
// - restoreTaskSnapshot: put the owned files back to the recorded state, with every "never revert" rule:
//     engineering/ and paths outside the ownership; paths a running lock owns; git-ignored files (never recorded);
//     a file whose content is neither its content at dispatch nor the task's end content (a later task, the developer
//     or a tool changed it since); a file whose latest touch record belongs to another task. Before it changes
//     anything, the current content of each file it will change is copied to snapshots/<id>/partial/ so `undoRevert`
//     can bring the partial work back.
// - undoRevert: restore that partial work (a path changed since the revert is refused).
//
// Records live in engineering/.ai-eos/snapshots.json: { entries: [{ id, task_id, kind: 'task'|'speculative', files_owned,
// taken_at, base, git, partial, partial_reason, files: [{ path, sha256, source: 'base'|'snapshot'|'uncopied' }],
// status: 'running'|'ended'|'reverted', ended_at, end: { path: sha256 }, inherited_partial: [path], revert: {...} }] }.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendEvent } from './events.mjs';
import { matchAny } from './glob.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';

const ANCHORED = { anchored: true };
const EMPTY = { entries: [] };
const WALK_SKIP = new Set(['.git', 'node_modules', 'engineering']);
export const MAX_COPY_FILES = 200;
export const MAX_COPY_BYTES = 20 * 1024 * 1024;

export function snapshotsPath(root) {
  return `${workspace(root).dot}/snapshots.json`;
}

export function snapshotDir(root, id) {
  return `${workspace(root).dot}/snapshots/${id}`;
}

export function loadSnapshots(root) {
  return readJson(snapshotsPath(root), structuredClone(EMPTY)) || structuredClone(EMPTY);
}

/** The newest snapshot of a task (optionally only one of `statuses`), or null. */
export function latestSnapshot(root, taskId, statuses = null) {
  const list = loadSnapshots(root).entries.filter((e) => e.task_id === taskId && (!statuses || statuses.includes(e.status)));
  return list.length ? list[list.length - 1] : null;
}

export function getSnapshot(root, id) {
  return loadSnapshots(root).entries.find((e) => e.id === id) || null;
}

function git(root, args, opts = {}) {
  return spawnSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' }, ...opts,
  });
}

export function gitBase(root) {
  if (git(root, ['rev-parse', '--is-inside-work-tree']).stdout?.trim() !== 'true') return { git: false, base: null };
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  return { git: true, base: head.status === 0 ? head.stdout.trim() : null };
}

function walk(root, dir = '', out = []) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!WALK_SKIP.has(e.name)) walk(root, rel, out);
    } else if (e.isFile()) out.push(rel);
  }
  return out;
}

/**
 * Files that exist now inside `globs` (POSIX paths relative to root; engineering/ excluded). In git: tracked and
 * untracked-not-ignored files; ignored files (node_modules, build output) are never recorded or reverted.
 */
export function ownedFiles(root, globs, { isGit = gitBase(root).git } = {}) {
  let files;
  if (isGit) {
    const r = git(root, ['ls-files', '-z', '-c', '-o', '--exclude-standard']);
    files = [...new Set(String(r.stdout || '').split('\0').filter(Boolean))];
  } else {
    files = walk(root);
  }
  return files
    .filter((f) => !f.startsWith('engineering/') && matchAny(f, globs, ANCHORED))
    .filter((f) => {
      try { return fs.statSync(path.join(root, f)).isFile(); } catch { return false; }
    })
    .sort();
}

export function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const hashOrNull = (abs) => {
  try { return fs.existsSync(abs) ? sha256(abs) : null; } catch { return null; }
};

/**
 * Paths among `files` whose working-tree content equals their blob in `base` (git filters applied). Paths go to
 * `git hash-object` as arguments in chunks (not on stdin, which is newline-delimited: a file name with a newline
 * would misalign every hash after it).
 */
function cleanAtBase(root, base, files) {
  if (!base || !files.length) return new Set();
  const wanted = new Set(files);
  const tree = git(root, ['ls-tree', '-r', '-z', base]);
  const blobs = new Map();
  for (const rec of String(tree.stdout || '').split('\0').filter(Boolean)) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(rec);
    if (m && wanted.has(m[2])) blobs.set(m[2], m[1]);
  }
  const tracked = files.filter((f) => blobs.has(f));
  const clean = new Set();
  for (let i = 0; i < tracked.length; i += 100) {
    const chunk = tracked.slice(i, i + 100);
    const hashed = git(root, ['hash-object', '--', ...chunk]);
    const shas = String(hashed.stdout || '').trim().split('\n');
    if (hashed.status !== 0 || shas.length !== chunk.length) continue;
    chunk.forEach((f, j) => { if (shas[j] === blobs.get(f)) clean.add(f); });
  }
  return clean;
}

const POSIX = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * Take the snapshot of `task`'s owned files. Must run before the agent starts writing. An earlier running or ended
 * snapshot of the same task is superseded (dropped); the paths it had changed are kept as `inherited_partial` (what an
 * earlier attempt left in the tree, for the packet note). Returns the entry.
 */
export function recordTaskSnapshot(root, task, { kind = 'task', now = nowIso() } = {}) {
  const { git: isGit, base } = gitBase(root);
  const files = ownedFiles(root, task.files_owned || [], { isGit });
  const clean = isGit ? cleanAtBase(root, base, files) : new Set();
  const id = `${task.task_id}-${Date.parse(now) || Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = snapshotDir(root, id);
  let copiedFiles = 0;
  let copiedBytes = 0;
  let partialReason = null;
  const recorded = files.map((f) => {
    const abs = path.join(root, f);
    let source = clean.has(f) ? 'base' : 'snapshot';
    if (source === 'snapshot') {
      const size = fs.statSync(abs).size;
      if (copiedFiles + 1 > MAX_COPY_FILES || copiedBytes + size > MAX_COPY_BYTES) {
        source = 'uncopied';
        partialReason ??= copiedFiles + 1 > MAX_COPY_FILES ? `more than ${MAX_COPY_FILES} dirty or untracked files at dispatch` : `dirty or untracked files over ${Math.round(MAX_COPY_BYTES / 1048576)} MB at dispatch`;
      } else {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        fs.copyFileSync(abs, path.join(dir, f));
        copiedFiles++;
        copiedBytes += size;
      }
    }
    return { path: f, sha256: sha256(abs), source };
  });
  const entry = {
    id, task_id: task.task_id, kind, files_owned: [...(task.files_owned || [])], taken_at: now,
    base, git: isGit, partial: Boolean(partialReason), ...(partialReason ? { partial_reason: partialReason } : {}),
    files: recorded, status: 'running',
  };
  const dropped = [];
  updateJson(snapshotsPath(root), EMPTY, (data) => {
    data.entries = data.entries || [];
    const keep = [];
    for (const e of data.entries) {
      if (e.task_id !== task.task_id) { keep.push(e); continue; }
      // What the previous attempt left in the tree, relative to what it started from.
      if (e.status === 'ended' && !entry.inherited_partial) {
        const left = e.files.filter((f) => !f.path.startsWith('engineering/') && hashOrNull(path.join(root, f.path)) !== f.sha256).map((f) => f.path);
        const created = Object.keys(e.end || {}).filter((p) => !e.files.some((f) => f.path === p) && fs.existsSync(path.join(root, p)));
        const all = [...left, ...created];
        if (all.length) entry.inherited_partial = all.slice(0, 50);
      }
      dropped.push(e.id);
    }
    data.entries = [...keep, entry];
  });
  for (const old of dropped) fs.rmSync(snapshotDir(root, old), { recursive: true, force: true });
  return entry;
}

/**
 * Record how the task left its owned files (called when its lock is removed). Idempotent: an ended snapshot is kept.
 * Returns the updated entry, or null when the task has no running snapshot.
 */
export function endTaskSnapshot(root, taskId, { now = nowIso() } = {}) {
  const entry = latestSnapshot(root, taskId, ['running']);
  if (!entry) return null;
  const end = {};
  for (const f of ownedFiles(root, entry.files_owned, { isGit: entry.git })) end[f] = hashOrNull(path.join(root, f));
  return updateJson(snapshotsPath(root), EMPTY, (data) => {
    const e = (data.entries || []).find((x) => x.id === entry.id);
    if (!e || e.status !== 'running') return e || null;
    Object.assign(e, { status: 'ended', ended_at: now, end });
    return e;
  });
}

/** Remove a snapshot record and its saved files. */
export function dropSnapshot(root, id) {
  updateJson(snapshotsPath(root), EMPTY, (data) => { data.entries = (data.entries || []).filter((e) => e.id !== id); });
  fs.rmSync(snapshotDir(root, id), { recursive: true, force: true });
}

/** Merge `fields` into a snapshot record. */
export function updateSnapshot(root, id, fields) {
  return updateJson(snapshotsPath(root), EMPTY, (data) => {
    const e = (data.entries || []).find((x) => x.id === id);
    if (e) Object.assign(e, fields);
    return e || null;
  });
}

/** Latest touch record per path after `since` (ms): path -> { task_id, agent_type }. */
function latestTouches(touched, since) {
  const map = new Map();
  for (const t of touched || []) {
    const at = Date.parse(t.at);
    if (Number.isFinite(since) && Number.isFinite(at) && at < since) continue;
    map.set(POSIX(t.path), { task_id: t.task_id ?? null, agent_type: t.agent_type ?? null });
  }
  return map;
}

function copyBlobFromBase(root, entry, p, { gitFailed = false } = {}) {
  const abs = path.join(root, p);
  const want = entry.files.find((f) => f.path === p)?.sha256;
  // `git restore` applies the working-tree filters (core.autocrlf turns LF into CRLF); the raw blob is the exact bytes in
  // most cases. It is also the fallback when git restore is missing (git older than 2.23) or fails.
  const blob = git(root, ['cat-file', 'blob', `${entry.base}:${p}`], { encoding: 'buffer' });
  if (blob.status !== 0) return;
  const exact = crypto.createHash('sha256').update(blob.stdout).digest('hex') === want;
  if (exact || gitFailed) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, blob.stdout);
  }
}

/**
 * Put the task's owned files back to their content at dispatch. Returns { restored: [path], deleted: [path],
 * unchanged: n, refused: [{ path, reason }], mismatched: [path], saved: [{ path, sha256 }], after: { path: sha|null },
 * dry_run }. With `dryRun` nothing is written and restored/deleted list what would change.
 * `otherLocks`: locks of other running tasks; a path any of them owns is refused. `touched`: touched.json entries.
 * `savePartial` (default true): copy the current content of every file about to change to snapshots/<id>/partial/.
 */
export function restoreTaskSnapshot(root, entry, { otherLocks = [], touched = [], dryRun = false, savePartial = true } = {}) {
  const recorded = new Map(entry.files.map((f) => [f.path, f]));
  const end = entry.end || null;
  const since = Date.parse(entry.taken_at);
  const touches = latestTouches(touched, since);
  const now = ownedFiles(root, entry.files_owned, { isGit: entry.git });
  const paths = [...new Set([...recorded.keys(), ...now])].sort();
  const out = { restored: [], deleted: [], unchanged: 0, refused: [], mismatched: [], saved: [], after: {}, dry_run: dryRun };
  const refuse = (p, reason) => out.refused.push({ path: p, reason });
  const ownedBy = (p) => otherLocks.find((l) => matchAny(p, l.files_owned || [], ANCHORED));
  // Paths the task wrote outside its ownership (touch records): listed, never reverted.
  for (const [p, t] of touches) {
    if (t.task_id !== entry.task_id) continue;
    if (p.startsWith('engineering/')) refuse(p, 'engineering/ is never reverted');
    else if (!matchAny(p, entry.files_owned, ANCHORED)) refuse(p, `outside ${entry.task_id}'s ownership; not reverted`);
  }
  const plan = [];
  for (const p of paths) {
    if (!matchAny(p, entry.files_owned, ANCHORED) || p.startsWith('engineering/')) { refuse(p, `outside ${entry.task_id}'s ownership`); continue; }
    const owner = ownedBy(p);
    if (owner) { refuse(p, `owned by running task ${owner.task_id}`); continue; }
    const abs = path.join(root, p);
    const rec = recorded.get(p);
    const cur = hashOrNull(abs);
    const start = rec ? rec.sha256 : null;
    if (cur === start) { out.unchanged++; continue; }
    if (end && cur !== (Object.hasOwn(end, p) ? end[p] : null)) { refuse(p, `changed since ${entry.task_id} stopped (a later task or the developer); not reverted`); continue; }
    const t = touches.get(p);
    if (t && t.task_id && t.task_id !== entry.task_id) { refuse(p, `last written by task ${t.task_id}; not reverted`); continue; }
    if (rec?.source === 'uncopied') { refuse(p, 'its original content was not saved (snapshot size cap)'); continue; }
    plan.push({ p, abs, rec, cur });
  }
  // Back up the content that is about to be overwritten or deleted.
  const partialDir = `${snapshotDir(root, entry.id)}/partial`;
  let files = 0;
  let bytes = 0;
  const todo = [];
  for (const item of plan) {
    if (!dryRun && savePartial && item.cur !== null) {
      const size = fs.statSync(item.abs).size;
      if (files + 1 > MAX_COPY_FILES || bytes + size > MAX_COPY_BYTES) { refuse(item.p, 'too large to back up for --undo (snapshot size cap)'); continue; }
      fs.mkdirSync(path.dirname(path.join(partialDir, item.p)), { recursive: true });
      fs.copyFileSync(item.abs, path.join(partialDir, item.p));
      out.saved.push({ path: item.p, sha256: item.cur });
      files++;
      bytes += size;
    }
    todo.push(item);
  }
  for (const { p, rec } of todo) (rec ? out.restored : out.deleted).push(p);
  if (dryRun) return out;
  const fromBase = [];
  for (const { p, abs, rec } of todo) {
    out.after[p] = rec ? rec.sha256 : null;
    if (!rec) { fs.rmSync(abs, { force: true }); continue; }
    if (rec.source === 'base' && entry.base) fromBase.push(p);
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.copyFileSync(path.join(snapshotDir(root, entry.id), p), abs);
    }
  }
  // In chunks, so a long list stays under the command-line limit (Windows: 32k characters). `git restore --worktree`
  // leaves the index alone (`git checkout <commit> -- paths` would stage the base content).
  for (let i = 0; i < fromBase.length; i += 100) {
    const chunk = fromBase.slice(i, i + 100);
    if (git(root, ['restore', `--source=${entry.base}`, '--worktree', '--', ...chunk]).status !== 0) {
      for (const p of chunk) copyBlobFromBase(root, entry, p, { gitFailed: true });
    }
  }
  for (const p of fromBase) if (hashOrNull(path.join(root, p)) !== recorded.get(p).sha256) copyBlobFromBase(root, entry, p);
  for (const p of out.restored) if (hashOrNull(path.join(root, p)) !== recorded.get(p).sha256) out.mismatched.push(p);
  return out;
}

/**
 * Bring back what `restoreTaskSnapshot` backed up (entry.revert: { saved, after }). A path changed since the revert
 * (current content differs from what the revert left) or owned by a running lock is refused. Returns the same shape as
 * restoreTaskSnapshot ({ restored, deleted, unchanged, refused, mismatched }).
 */
export function undoRevert(root, entry, { otherLocks = [], dryRun = false } = {}) {
  const rev = entry.revert || { saved: [], after: {} };
  const saved = new Map((rev.saved || []).map((s) => [s.path, s.sha256]));
  const out = { restored: [], deleted: [], unchanged: 0, refused: [], mismatched: [], saved: [], after: {}, dry_run: dryRun };
  const partialDir = `${snapshotDir(root, entry.id)}/partial`;
  for (const p of Object.keys(rev.after || {}).sort()) {
    const abs = path.join(root, p);
    const owner = otherLocks.find((l) => matchAny(p, l.files_owned || [], ANCHORED));
    if (owner) { out.refused.push({ path: p, reason: `owned by running task ${owner.task_id}` }); continue; }
    const cur = hashOrNull(abs);
    const want = saved.has(p) ? saved.get(p) : null;
    if (cur === want) { out.unchanged++; continue; }
    if (cur !== rev.after[p]) { out.refused.push({ path: p, reason: 'changed since the revert; not touched' }); continue; }
    if (want !== null && !fs.existsSync(path.join(partialDir, p))) { out.refused.push({ path: p, reason: 'its backup is missing' }); continue; }
    (want === null ? out.deleted : out.restored).push(p);
    if (dryRun) continue;
    if (want === null) fs.rmSync(abs, { force: true });
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.copyFileSync(path.join(partialDir, p), abs);
    }
  }
  if (!dryRun) for (const p of out.restored) if (hashOrNull(path.join(root, p)) !== saved.get(p)) out.mismatched.push(p);
  return out;
}

/**
 * Partial work a task left, for the notes printed on FAILED / BLOCKED / stale release / resume and in the next
 * dispatch packet: { files: [path], inherited: bool, snapshot_id } or null. After a lock release (status 'ended') it is
 * what a revert would change; for a running snapshot, what an earlier attempt left (`inherited_partial`).
 */
export function partialWork(root, taskId, { touched = [] } = {}) {
  const entry = latestSnapshot(root, taskId, ['running', 'ended']);
  if (!entry) return null;
  if (entry.status === 'running') {
    return entry.inherited_partial?.length ? { files: entry.inherited_partial, inherited: true, snapshot_id: entry.id } : null;
  }
  try {
    const r = restoreTaskSnapshot(root, entry, { dryRun: true, touched });
    const files = [...r.restored, ...r.deleted];
    return files.length ? { files, inherited: false, snapshot_id: null } : null;
  } catch {
    return null;
  }
}

/** One sentence naming the partial work and how to revert it, or null when there is none. */
export function partialWorkNote(root, taskId) {
  const w = partialWork(root, taskId);
  if (!w) return null;
  const shown = w.files.slice(0, 5).join(', ') + (w.files.length > 5 ? ` (+${w.files.length - 5} more)` : '');
  return w.inherited
    ? `An earlier attempt of ${taskId} left partial work in ${w.files.length} file(s): ${shown}. Read it before editing; \`aieos task revert ${taskId}\` (orchestrator) discards it.`
    : `Partial work of ${taskId} remains in ${w.files.length} file(s): ${shown}. \`aieos task revert ${taskId} --dry-run\` shows what a revert would change; \`aieos task revert ${taskId}\` discards it (\`--undo\` brings it back).`;
}

/**
 * The partial-work note of a task whose agent stopped without finishing (also logged: event `partial_work`), or null
 * when it changed nothing. Exported for the commands that end a task unfinished (FAILED, BLOCKED, resume).
 */
export function noteAndLogPartial(root, taskId, why) {
  let note;
  try { note = partialWorkNote(root, taskId); } catch { note = null; }
  if (note) appendEvent(root, 'partial_work', { task_id: taskId, reason: why, note });
  return note;
}
