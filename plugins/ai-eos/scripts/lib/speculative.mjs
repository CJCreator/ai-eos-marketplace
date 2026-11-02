// Speculative start (1.9.0, opt-in with `scheduling: "speculative"`): a task whose dependencies are REPORTED but
// not yet VERIFIED may be dispatched (lib/schedule.mjs speculativeDeps). This module records each such dispatch
// and undoes it when a dependency fails:
//
// - recordSpeculative, at dispatch (cmd/lock.mjs acquireLock): the base commit (`git rev-parse HEAD`) and every
//   file inside the task's ownership with its SHA-256. A file that matches the base is restored from git later; a
//   file that does not (dirty or untracked before the task started) is copied to engineering/.ai-eos/speculative/.
//   No git stash is ever used: the stash is shared with every worktree and other sessions.
// - cancelSpeculativeTask: release the lock (event action 'speculative'), put every owned file back exactly as it
//   was at dispatch (files the task created are deleted), and move the task back to READY so it is re-queued.
//   Only paths inside the task's ownership are touched; a path another running task owns is refused, not reverted.
// - cancelSpeculative(root, depTaskId): cancel every running speculative start that relied on depTaskId.
// - reconcileSpeculative: confirm the starts whose dependencies are all VERIFIED (time saved), and cancel the ones
//   with a dependency that failed: BLOCKED, FAILED, back in rework, or named by an unresolved recovery item.
//
// Records live in engineering/.ai-eos/speculative.json: { entries: [{ id, task_id, deps, files_owned,
// dispatched_at, base, git, files: [{ path, sha256, source: 'base'|'snapshot' }], status: 'running'|'confirmed'|
// 'cancelled'|'superseded', confirmed_at, saved_ms, cancelled_at, lost_ms, reason, dep, restore }] }.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendEvent } from './events.mjs';
import { matchAny } from './glob.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { loadLocks, removeLock } from './locks.mjs';
import { workspace } from './paths.mjs';
import { loadRecovery } from './recovery.mjs';
import { loadState, setTaskState, taskState } from './state.mjs';

const ANCHORED = { anchored: true };
const EMPTY = { entries: [] };
const WALK_SKIP = new Set(['.git', 'node_modules', 'engineering']);
// Dependency states that mean "this guess is wrong": the dependency failed, or went back to be redone.
const FAILED_DEP = ['BLOCKED', 'FAILED', 'IN_PROGRESS', 'READY', 'PENDING'];

export function speculativePath(root) {
  return `${workspace(root).dot}/speculative.json`;
}

function snapshotDir(root, id) {
  return `${workspace(root).dot}/speculative/${id}`;
}

export function loadSpeculative(root) {
  return readJson(speculativePath(root), structuredClone(EMPTY)) || structuredClone(EMPTY);
}

/** The running speculative record of a task, or null. */
export function runningSpeculative(root, taskId) {
  return loadSpeculative(root).entries.find((e) => e.task_id === taskId && e.status === 'running') || null;
}

function git(root, args, opts = {}) {
  return spawnSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' }, ...opts,
  });
}

function gitBase(root) {
  if (git(root, ['rev-parse', '--is-inside-work-tree']).stdout?.trim() !== 'true') return { git: false, base: null };
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  return { git: true, base: head.status === 0 ? head.stdout.trim() : null };
}

function walk(root, dir = '', out = []) {
  let entries = [];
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

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Paths among `files` whose working-tree content equals their blob in `base` (git filters applied). */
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
  if (!tracked.length) return new Set();
  const hashed = git(root, ['hash-object', '--stdin-paths'], { input: `${tracked.join('\n')}\n` });
  const shas = String(hashed.stdout || '').trim().split('\n');
  return new Set(tracked.filter((f, i) => shas[i] === blobs.get(f)));
}

/**
 * Record a speculative dispatch of `task` relying on the REPORTED dependencies `deps`. Must run before the agent
 * starts writing. A running record of the same task is superseded. Returns the record.
 */
export function recordSpeculative(root, task, deps, { now = nowIso() } = {}) {
  const { git: isGit, base } = gitBase(root);
  const files = ownedFiles(root, task.files_owned || [], { isGit });
  const clean = isGit ? cleanAtBase(root, base, files) : new Set();
  const id = `${task.task_id}-${Date.parse(now) || Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = snapshotDir(root, id);
  const recorded = files.map((f) => {
    const abs = path.join(root, f);
    const source = clean.has(f) ? 'base' : 'snapshot';
    if (source === 'snapshot') {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.copyFileSync(abs, path.join(dir, f));
    }
    return { path: f, sha256: sha256(abs), source };
  });
  const entry = {
    id, task_id: task.task_id, deps: [...deps], files_owned: [...(task.files_owned || [])], dispatched_at: now,
    base, git: isGit, files: recorded, status: 'running',
  };
  const superseded = [];
  updateJson(speculativePath(root), EMPTY, (data) => {
    data.entries = data.entries || [];
    for (const e of data.entries) {
      if (e.task_id === task.task_id && e.status === 'running') {
        e.status = 'superseded';
        superseded.push(e.id);
      }
    }
    data.entries.push(entry);
  });
  for (const old of superseded) fs.rmSync(snapshotDir(root, old), { recursive: true, force: true });
  return entry;
}

/** Mark a task's running record superseded (it was re-dispatched without speculation). Returns true when one was. */
export function supersedeSpeculative(root, taskId) {
  const ids = [];
  updateJson(speculativePath(root), EMPTY, (data) => {
    for (const e of data.entries || []) {
      if (e.task_id === taskId && e.status === 'running') {
        e.status = 'superseded';
        ids.push(e.id);
      }
    }
  });
  for (const id of ids) fs.rmSync(snapshotDir(root, id), { recursive: true, force: true });
  return ids.length > 0;
}

/**
 * Put the task's owned files back to their content at dispatch. Pure file work, no state change.
 * Returns { restored: [path], deleted: [path], unchanged: n, refused: [{ path, reason }], mismatched: [path] }.
 * `otherLocks`: locks of other running tasks; a path any of them owns is refused (never reverted).
 */
export function restoreOwned(root, entry, { otherLocks = [] } = {}) {
  const recorded = new Map(entry.files.map((f) => [f.path, f]));
  const now = ownedFiles(root, entry.files_owned, { isGit: entry.git });
  const paths = [...new Set([...recorded.keys(), ...now])].sort();
  const out = { restored: [], deleted: [], unchanged: 0, refused: [], mismatched: [] };
  const fromBase = [];
  for (const p of paths) {
    if (!matchAny(p, entry.files_owned, ANCHORED) || p.startsWith('engineering/')) {
      out.refused.push({ path: p, reason: `outside ${entry.task_id}'s ownership` });
      continue;
    }
    const owner = otherLocks.find((l) => matchAny(p, l.files_owned || [], ANCHORED));
    if (owner) {
      out.refused.push({ path: p, reason: `owned by running task ${owner.task_id}` });
      continue;
    }
    const abs = path.join(root, p);
    const rec = recorded.get(p);
    const present = fs.existsSync(abs);
    if (!rec) {
      if (present) {
        fs.rmSync(abs, { force: true });
        out.deleted.push(p);
      }
      continue;
    }
    if (present && sha256(abs) === rec.sha256) {
      out.unchanged++;
      continue;
    }
    if (rec.source === 'base' && entry.base) {
      fromBase.push(p);
    } else {
      const saved = path.join(snapshotDir(root, entry.id), p);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.copyFileSync(saved, abs);
    }
    out.restored.push(p);
  }
  if (fromBase.length) {
    // In chunks, so a long list stays under the command-line limit (Windows: 32k characters).
    const failed = [];
    for (let i = 0; i < fromBase.length; i += 100) {
      const chunk = fromBase.slice(i, i + 100);
      if (git(root, ['checkout', entry.base, '--', ...chunk]).status !== 0) failed.push(...chunk);
    }
    if (failed.length) {
      // Fall back to the blob itself (for example an index.lock held by another process).
      for (const p of failed) {
        const blob = git(root, ['show', `${entry.base}:${p}`], { encoding: 'buffer' });
        if (blob.status === 0) {
          fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
          fs.writeFileSync(path.join(root, p), blob.stdout);
        }
      }
    }
  }
  // `git checkout` applies the working-tree filters (core.autocrlf on Windows turns LF into CRLF), so the file
  // can differ from what was there at dispatch. When it does, the raw blob is the exact bytes in most cases;
  // keep whichever matches the recorded hash.
  for (const p of fromBase) {
    const abs = path.join(root, p);
    if (fs.existsSync(abs) && sha256(abs) === recorded.get(p).sha256) continue;
    const blob = git(root, ['cat-file', 'blob', `${entry.base}:${p}`], { encoding: 'buffer' });
    if (blob.status === 0 && crypto.createHash('sha256').update(blob.stdout).digest('hex') === recorded.get(p).sha256) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, blob.stdout);
    }
  }
  for (const p of out.restored) {
    const abs = path.join(root, p);
    if (!fs.existsSync(abs) || sha256(abs) !== recorded.get(p).sha256) out.mismatched.push(p);
  }
  return out;
}

/**
 * Cancel one task's speculative start: release its lock, restore its owned files, move it back to READY.
 * `dep`: the dependency whose failure caused it (for the record and the event). A VERIFIED task is not
 * touched (it is reported as `skipped`). Returns { task_id, cancelled, skipped, from, restore, lost_ms } or
 * null when the task has no running speculative record.
 */
export function cancelSpeculativeTask(root, taskId, { dep = null, reason = 'speculative start cancelled', now = Date.now() } = {}) {
  const entry = runningSpeculative(root, taskId);
  if (!entry) return null;
  const from = taskState(loadState(root), taskId);
  if (from === 'VERIFIED') {
    return { task_id: taskId, cancelled: false, skipped: `${taskId} is already VERIFIED; re-plan it if ${dep || 'its dependency'} changes`, from, restore: null, lost_ms: 0 };
  }
  const why = dep ? `${reason}: dependency ${dep} failed verification` : reason;
  const released = removeLock(root, taskId, { action: 'speculative' });
  if (!released) appendEvent(root, 'lock', { task_id: taskId, action: 'speculative', agent_id: null });
  const otherLocks = loadLocks(root).locks.filter((l) => l.task_id !== taskId);
  const restore = restoreOwned(root, entry, { otherLocks });
  if (['IN_PROGRESS', 'REPORTED', 'FAILED', 'BLOCKED'].includes(from)) {
    setTaskState(root, taskId, 'READY', { actor: 'orchestrator', reason: why });
  }
  const lost = Math.max(0, now - (Date.parse(entry.dispatched_at) || now));
  updateJson(speculativePath(root), EMPTY, (data) => {
    const e = (data.entries || []).find((x) => x.id === entry.id);
    if (!e) return;
    Object.assign(e, { status: 'cancelled', cancelled_at: new Date(now).toISOString(), lost_ms: lost, reason: why, dep, restore });
  });
  if (!restore.mismatched.length) fs.rmSync(snapshotDir(root, entry.id), { recursive: true, force: true });
  appendEvent(root, 'speculative', { task_id: taskId, action: 'cancelled', dep, lost_ms: lost, restored: restore.restored.length, deleted: restore.deleted.length, refused: restore.refused.map((r) => r.path) });
  return { task_id: taskId, cancelled: true, skipped: null, from, restore, lost_ms: lost, lock_released: released };
}

/** Cancel every running speculative start that relied on `depTaskId`. Returns the cancelSpeculativeTask results. */
export function cancelSpeculative(root, depTaskId, { reason, now } = {}) {
  const victims = loadSpeculative(root).entries.filter((e) => e.status === 'running' && e.deps.includes(depTaskId));
  return victims.map((e) => cancelSpeculativeTask(root, e.task_id, { dep: depTaskId, reason, now })).filter(Boolean);
}

function verifiedAt(state, taskId) {
  const h = state?.tasks?.[taskId]?.history || [];
  const last = [...h].reverse().find((x) => x.to === 'VERIFIED');
  return last ? Date.parse(last.at) : null;
}

/**
 * Bring every running speculative start in line with the current state: a dependency that failed (BLOCKED,
 * FAILED, back in rework, or among the tasks of an OPEN/BLOCKED recovery item) cancels it; dependencies all
 * VERIFIED confirm it (saved_ms: how long before the last of them was verified it started).
 * Returns { confirmed: [task_id], cancelled: [results] }. Never throws on a missing workspace file.
 */
export function reconcileSpeculative(root, { now = Date.now() } = {}) {
  const running = loadSpeculative(root).entries.filter((e) => e.status === 'running');
  const result = { confirmed: [], cancelled: [] };
  if (!running.length) return result;
  const state = loadState(root);
  let failing = new Set();
  try {
    failing = new Set(loadRecovery(root).items.filter((i) => i.status === 'OPEN' || i.status === 'BLOCKED').flatMap((i) => i.task_ids || []));
  } catch { /* no recovery file yet */ }
  for (const e of running) {
    const bad = e.deps.find((d) => FAILED_DEP.includes(taskState(state, d)) || failing.has(d));
    if (bad) {
      const r = cancelSpeculativeTask(root, e.task_id, { dep: bad, now });
      if (r) result.cancelled.push(r);
      continue;
    }
    if (e.deps.every((d) => taskState(state, d) === 'VERIFIED')) {
      const at = Math.max(...e.deps.map((d) => verifiedAt(state, d) ?? now));
      const saved = Math.max(0, at - (Date.parse(e.dispatched_at) || at));
      updateJson(speculativePath(root), EMPTY, (data) => {
        const x = (data.entries || []).find((y) => y.id === e.id);
        if (x) Object.assign(x, { status: 'confirmed', confirmed_at: new Date(at).toISOString(), saved_ms: saved });
      });
      fs.rmSync(snapshotDir(root, e.id), { recursive: true, force: true });
      appendEvent(root, 'lock', { task_id: e.task_id, action: 'confirmed', agent_id: null });
      appendEvent(root, 'speculative', { task_id: e.task_id, action: 'confirmed', saved_ms: saved });
      result.confirmed.push(e.task_id);
    }
  }
  return result;
}

/**
 * For `report timing`: { starts, running, confirmed, cancelled, saved_ms, lost_ms, net_ms, tasks: [{ task_id,
 * status, deps, saved_ms, lost_ms, dep }] }. saved_ms counts confirmed starts (the head start they had);
 * lost_ms counts cancelled ones (the agent time thrown away).
 */
export function speculativeTiming(root) {
  const entries = loadSpeculative(root).entries.filter((e) => e.status !== 'superseded');
  const sum = (k) => entries.reduce((n, e) => n + (Number(e[k]) || 0), 0);
  const count = (s) => entries.filter((e) => e.status === s).length;
  const saved = sum('saved_ms');
  const lost = sum('lost_ms');
  return {
    starts: entries.length, running: count('running'), confirmed: count('confirmed'), cancelled: count('cancelled'),
    saved_ms: saved, lost_ms: lost, net_ms: saved - lost,
    tasks: entries.map((e) => ({ task_id: e.task_id, status: e.status, deps: e.deps, saved_ms: e.saved_ms ?? 0, lost_ms: e.lost_ms ?? 0, dep: e.dep ?? null })),
  };
}
