// Incremental review: which VERIFIED tasks changed since their last review, and which changed
// files no task owns. review.json records a content fingerprint of each task's touched files at the
// time it was reviewed; a later edit to any of them changes the fingerprint and re-lists the task.
// Each review kind (`code`, `security`) keeps its own record per task.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { matchAny } from './glob.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { toPosix, workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';
import { loadState, taskState } from './state.mjs';
import { loadReport } from './trace.mjs';

const EMPTY = { tasks: {} };

/** Review kinds tracked separately per task: `tasks.T.code` and `tasks.T.security`. */
export const REVIEW_KINDS = ['code', 'security'];

/** A task's record for one kind; a legacy flat record (fingerprint at top level) reads as `code`. */
export function reviewRecord(entry, kind = 'code') {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.fingerprint === 'string') return kind === 'code' ? entry : null;
  const rec = entry[kind];
  return rec && typeof rec === 'object' ? rec : null;
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return {};
  if (typeof entry.fingerprint === 'string') return { code: entry };
  return entry;
}

export function reviewPath(root) {
  return `${workspace(root).dot}/review.json`;
}

export function loadReview(root) {
  const data = readJson(reviewPath(root), null);
  return data && typeof data.tasks === 'object' && data.tasks ? data : structuredClone(EMPTY);
}

function cleanRel(p) {
  return toPosix(String(p)).replace(/^\.\//, '');
}

function isWorkspacePath(p) {
  return p === 'engineering' || p.startsWith('engineering/');
}

/**
 * Files changed on this branch: `git diff --name-only` against the merge base with origin/HEAD,
 * origin/main, origin/master, main or master (falling back to HEAD), plus untracked files.
 * engineering/ is excluded. Returns null outside a git repository.
 */
export function changedFiles(root) {
  const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  const inside = git('rev-parse', '--is-inside-work-tree');
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') return null;
  let ref = null;
  for (const cand of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    const mb = git('merge-base', 'HEAD', cand);
    if (mb.status === 0 && mb.stdout.trim()) { ref = mb.stdout.trim(); break; }
  }
  if (!ref && git('rev-parse', '--verify', '-q', 'HEAD').status === 0) ref = 'HEAD';
  const files = new Set();
  const add = (out) => {
    for (const f of (out || '').split('\0').filter(Boolean)) {
      const rel = cleanRel(f);
      if (rel && !rel.endsWith('/') && !isWorkspacePath(rel)) files.add(rel);
    }
  };
  if (ref) add(git('diff', '--name-only', '--relative', '-z', ref, '--', '.', ':(exclude)engineering').stdout);
  add(git('ls-files', '--others', '--exclude-standard', '-z', '--', '.', ':(exclude)engineering').stdout);
  return [...files].sort();
}

/** sha256 over the sorted paths and their contents (a missing file hashes as '<missing>'). */
export function fingerprintFiles(root, files) {
  const hash = crypto.createHash('sha256');
  for (const rel of [...files].sort()) {
    hash.update(`\0${rel}\0`);
    try {
      hash.update(fs.readFileSync(path.join(root, rel)));
    } catch {
      hash.update('<missing>');
    }
  }
  return hash.digest('hex');
}

/** A task's touched files: its report's created/modified files ∪ changed files inside its ownership. */
export function taskFiles(root, task, changed) {
  const files = new Set();
  const report = loadReport(root, task.task_id);
  for (const f of [...(report?.files_created || []), ...(report?.files_modified || [])]) {
    const rel = cleanRel(f);
    if (rel && !isWorkspacePath(rel)) files.add(rel);
  }
  for (const f of changed || []) if (matchAny(f, task.files_owned || [], { anchored: true })) files.add(f);
  return [...files].sort();
}

/**
 * Review status of every task. Returns
 * { kind, pending: [{task_id, agent, files, reason}], reviewed: [task_id], unowned: [path], verified: [task_id], git: bool }
 * for one review kind (`code` by default, or `security`).
 */
export function reviewStatus(root, { kind = 'code' } = {}) {
  const { plan } = loadPlan(root);
  const tasks = plan?.tasks || [];
  const state = loadState(root);
  const review = loadReview(root);
  const changed = changedFiles(root);
  const pending = [];
  const reviewed = [];
  const verified = [];
  const claimed = new Set();
  for (const task of tasks) {
    const files = taskFiles(root, task, changed);
    for (const f of files) claimed.add(f);
    if (taskState(state, task.task_id) !== 'VERIFIED') continue;
    verified.push(task.task_id);
    const prior = reviewRecord(review.tasks[task.task_id], kind);
    const fingerprint = fingerprintFiles(root, files);
    if (prior && prior.fingerprint === fingerprint) {
      reviewed.push(task.task_id);
      continue;
    }
    pending.push({ task_id: task.task_id, agent: task.agent, files, reason: prior ? 'changed since review' : 'never reviewed' });
  }
  const unowned = (changed || []).filter((f) => !claimed.has(f) && !tasks.some((t) => matchAny(f, t.files_owned || [], { anchored: true })));
  return { kind, pending, reviewed, unowned, verified, git: changed !== null };
}

/**
 * Record a review (of `kind`) of VERIFIED tasks. Returns { kind, marked: [{task_id, fingerprint, files}], errors: [text] };
 * nothing is written when any task is unknown or not VERIFIED.
 */
export function markReviewed(root, taskIds, { reviewer = null, kind = 'code' } = {}) {
  const { plan } = loadPlan(root);
  const tasks = plan?.tasks || [];
  const state = loadState(root);
  const errors = [];
  const selected = [];
  for (const id of taskIds) {
    const task = tasks.find((t) => t.task_id === id);
    if (!task) errors.push(`Unknown task ${id}`);
    else if (taskState(state, id) !== 'VERIFIED') errors.push(`${id} is ${taskState(state, id)}; only VERIFIED tasks are reviewed`);
    else selected.push(task);
  }
  if (errors.length) return { marked: [], errors };
  const changed = changedFiles(root);
  const at = nowIso();
  const marked = selected.map((task) => {
    const files = taskFiles(root, task, changed);
    return { task_id: task.task_id, fingerprint: fingerprintFiles(root, files), files };
  });
  updateJson(reviewPath(root), EMPTY, (data) => {
    if (!data.tasks || typeof data.tasks !== 'object') data.tasks = {};
    for (const m of marked) {
      const entry = normalizeEntry(data.tasks[m.task_id]);
      entry[kind] = { fingerprint: m.fingerprint, files: m.files, reviewed_at: at, reviewer: reviewer || null };
      data.tasks[m.task_id] = entry;
    }
  });
  return { kind, marked, errors: [] };
}
