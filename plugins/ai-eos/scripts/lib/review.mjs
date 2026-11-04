// Incremental review: which VERIFIED tasks changed since their last review, and which changed
// files no task owns. review.json records a content fingerprint of each task's touched files at the
// time it was reviewed; a later edit to any of them changes the fingerprint and re-lists the task.
// Each review kind (`code`, `security`) keeps its own record per task.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from './config.mjs';
import { anyOverlap, matchAny } from './glob.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { reviewModels } from './models.mjs';
import { toPosix, workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';
import { sensitiveKind } from './policy.mjs';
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
 * A review record that only notes why no reviewer ran (`review mark --reason skipped-low-risk`): its
 * reason starts with "skipped". It keeps the task out of an incremental pending list, but a final
 * review (`final: true`) still lists the task, so skipping never removes a task from the final review.
 */
export function isSkipRecord(rec) {
  return Boolean(rec) && typeof rec.reason === 'string' && /^skipped/i.test(rec.reason);
}

/** Pending tasks at which an incremental review is due: `review.min_pending` (default 8, a positive integer). */
export const DEFAULT_MIN_PENDING = 8;
export function reviewMinPending(config) {
  const n = config?.review?.min_pending;
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MIN_PENDING;
}

/**
 * Review status of every task. Returns
 * { kind, pending: [{task_id, agent, files, reason}], reviewed: [task_id], skipped: [task_id], unowned: [path], verified: [task_id], git: bool }
 * for one review kind (`code` by default, or `security`). `skipped` lists tasks whose current record only notes a
 * skipped review; they count as reviewed unless `final` is set (the final review covers them).
 */
export function reviewStatus(root, { kind = 'code', final = false } = {}) {
  const { plan } = loadPlan(root);
  const tasks = plan?.tasks || [];
  const state = loadState(root);
  const review = loadReview(root);
  const changed = changedFiles(root);
  const pending = [];
  const reviewed = [];
  const skipped = [];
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
      if (isSkipRecord(prior)) {
        skipped.push(task.task_id);
        if (final) {
          pending.push({ task_id: task.task_id, agent: task.agent, files, reason: `${prior.reason}; not yet reviewed` });
          continue;
        }
      }
      reviewed.push(task.task_id);
      continue;
    }
    pending.push({ task_id: task.task_id, agent: task.agent, files, reason: prior ? 'changed since review' : 'never reviewed' });
  }
  const unowned = (changed || []).filter((f) => !claimed.has(f) && !tasks.some((t) => matchAny(f, t.files_owned || [], { anchored: true })));
  return { kind, pending, reviewed, skipped, unowned, verified, git: changed !== null };
}

// ---------------------------------------------------------------------------------------------------
// Sizing: how big and how sensitive is the scope under review (the whole branch, or only the pending tasks)?

const runGit = (root, ...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });

/** The commit changes are measured against: `base` when given, else the merge base with the default branch, else HEAD, else null. */
export function resolveBase(root, base = null) {
  let ref = base;
  if (!ref) {
    for (const cand of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
      const mb = runGit(root, 'merge-base', 'HEAD', cand);
      if (mb.status === 0 && mb.stdout.trim()) { ref = mb.stdout.trim(); break; }
    }
  }
  if (!ref) ref = runGit(root, 'rev-parse', '--verify', '-q', 'HEAD').status === 0 ? 'HEAD' : null;
  return ref;
}

/**
 * Changed lines per file against a base: tracked changes (`git diff --numstat`, added + deleted) plus untracked
 * files (their lines). engineering/ is excluded. Outside a git repository nothing can be diffed: `git` is false.
 * Returns { base, git, per_file: { path: lines } }.
 */
export function diffLines(root, base = null) {
  const inside = runGit(root, 'rev-parse', '--is-inside-work-tree');
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') return { base: base || 'working tree', git: false, per_file: {} };
  const ref = resolveBase(root, base);
  const per = {};
  if (ref) {
    const r = runGit(root, '-c', 'core.quotePath=false', 'diff', '--numstat', '--no-renames', ref, '--', '.', ':(exclude)engineering');
    for (const row of (r.stdout || '').split('\n').filter(Boolean)) {
      const [add, del, ...rest] = row.split('\t');
      const file = cleanRel(rest.join('\t'));
      if (file) per[file] = (Number(add) || 0) + (Number(del) || 0);
    }
  }
  const untracked = runGit(root, '-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '--', '.', ':(exclude)engineering');
  for (const file of (untracked.stdout || '').split('\n').filter(Boolean)) {
    const rel = cleanRel(file);
    try { per[rel] = fs.readFileSync(path.join(root, rel), 'utf8').split('\n').length; } catch { per[rel] = 0; /* unreadable: counted as a file only */ }
  }
  return { base: ref || 'working tree', git: true, per_file: per };
}

/**
 * Size of a set of files: { base, git, files, lines, sensitive, per_file }. `files` null = every changed file of
 * the branch (the final review); an array = only those (a pending scope). A listed file that is not in the diff
 * counts as a file with no changed lines; outside git its line count is its length.
 */
export function measureFiles(root, { files = null, base = null, extra = [] } = {}) {
  const d = diffLines(root, base);
  const names = files === null ? Object.keys(d.per_file) : [...new Set(files.map(cleanRel))];
  const per_file = {};
  let lines = 0;
  for (const f of names.sort()) {
    let n = d.per_file[f];
    if (n === undefined) {
      n = 0;
      if (!d.git) {
        try { n = fs.readFileSync(path.join(root, f), 'utf8').split('\n').length; } catch { n = 0; }
      }
    }
    per_file[f] = n;
    lines += n;
  }
  const sensitive = names.filter((f) => sensitiveKind(f, extra));
  return { base: d.base, git: d.git, files: names.length, lines, sensitive, per_file };
}

// ---------------------------------------------------------------------------------------------------
// Security review only where it is needed.

/**
 * Does a scope need a security review? Yes when it touches a sensitive (P2) path, contains a P2 task or the
 * project is regulated. Pure: `scope` = { tasks: [{task_id, permission_level?}], files: [path] }.
 * Returns { needed, reasons: [text], reason, sensitive: [path], p2_tasks: [task_id], regulated }.
 */
export function securityRisk(scope, { regulated = false, extra = [] } = {}) {
  const sensitive = [...new Set((scope?.files || []).filter((f) => sensitiveKind(f, extra)))].sort();
  const p2 = (scope?.tasks || []).filter((t) => t.permission_level === 'P2').map((t) => t.task_id);
  const reasons = [];
  if (sensitive.length) reasons.push(`touches sensitive path(s): ${sensitive.slice(0, 3).join(', ')}${sensitive.length > 3 ? ` (+${sensitive.length - 3})` : ''}`);
  if (p2.length) reasons.push(`P2 task(s): ${p2.join(', ')}`);
  if (regulated) reasons.push('regulated project');
  const needed = reasons.length > 0;
  return {
    needed, reasons, sensitive, p2_tasks: p2, regulated: Boolean(regulated),
    reason: needed ? reasons.join('; ') : 'low risk: no sensitive path, no P2 task, project not regulated',
  };
}

/**
 * securityRisk for a scope given by task IDs and files (a pending scope or one slice of it): the P2 tasks come from
 * the plan, the regulated flag and project-defined sensitive paths from the config (loaded unless passed).
 * `scope` = { task_ids: [id], files: [path] }, files including any unowned changed files.
 */
export function securityReviewNeeded(root, scope, { config = null } = {}) {
  const cfg = config || loadConfig(root).config;
  const { plan } = loadPlan(root);
  const ids = new Set(scope?.task_ids || []);
  const tasks = (plan?.tasks || []).filter((t) => ids.has(t.task_id));
  return securityRisk({ tasks, files: scope?.files || [] }, { regulated: cfg?.regulated === true, extra: cfg?.guards?.extra_sensitive_paths || [] });
}

// ---------------------------------------------------------------------------------------------------
// The pending scope and its slices.

/**
 * The scope of an incremental review: the VERIFIED tasks not yet reviewed for `kind` (both kinds' union when kind is
 * null), their touched files and the changed files no task owns, sized by changed lines and sensitive paths.
 * `final` lists tasks whose only record for the kind is a skip. Returns
 * { kind, final, git, base, tasks: [{task_id, agent, files, lines, sensitive, reason, permission_level, complexity, depends_on, files_owned}],
 *   unowned: [path], files: [path], lines, sensitive: [path], per_file }.
 */
export function pendingScope(root, { kind = 'code', final = false, config = null, base = null } = {}) {
  const cfg = config || loadConfig(root).config;
  const statuses = (kind ? [kind] : REVIEW_KINDS).map((k) => reviewStatus(root, { kind: k, final }));
  const { plan } = loadPlan(root);
  const planTasks = plan?.tasks || [];
  const order = new Map(planTasks.map((t, i) => [t.task_id, i]));
  const byId = new Map();
  for (const s of statuses) for (const p of s.pending) if (!byId.has(p.task_id)) byId.set(p.task_id, p);
  const unowned = statuses[0]?.unowned || [];
  const fileSet = new Set(unowned);
  for (const p of byId.values()) for (const f of p.files) fileSet.add(f);
  const measured = measureFiles(root, { files: [...fileSet], base, extra: cfg.guards?.extra_sensitive_paths || [] });
  const sensitive = new Set(measured.sensitive);
  const tasks = [...byId.values()].sort((a, b) => (order.get(a.task_id) ?? 0) - (order.get(b.task_id) ?? 0)).map((p) => {
    const t = planTasks.find((x) => x.task_id === p.task_id) || {};
    return {
      task_id: p.task_id, agent: p.agent, files: p.files, reason: p.reason,
      lines: p.files.reduce((n, f) => n + (measured.per_file[f] || 0), 0),
      sensitive: p.files.filter((f) => sensitive.has(f)),
      permission_level: t.permission_level || 'P1', complexity: t.complexity || null,
      depends_on: t.depends_on || [], files_owned: t.files_owned || [],
    };
  });
  return {
    kind, final, git: measured.git, base: measured.base, tasks, unowned,
    files: Object.keys(measured.per_file), lines: measured.lines, sensitive: measured.sensitive, per_file: measured.per_file,
  };
}

/**
 * Partition a pending scope into up to `n` slices balanced by changed lines (greedy, largest first). Tasks that
 * share a touched file, depend on each other or own overlapping files stay in one slice when that costs at most
 * 25% in the heaviest slice; otherwise only shared files and dependencies keep them together, otherwise nothing
 * does. Unowned changed files join the lightest slice. n = 1 (the default) is one slice holding the whole scope.
 * Every task lands in exactly one slice. Returns [{ index (1-based), task_ids, files, unowned, lines, sensitive }].
 */
export function sliceScope(scope, n = 1) {
  const count = Math.max(1, Math.floor(Number(n)) || 1);
  const tasks = scope.tasks || [];
  const per = scope.per_file || {};
  const sensitive = new Set(scope.sensitive || []);
  const unowned = scope.unowned || [];
  const lineSum = (files) => files.reduce((sum, f) => sum + (per[f] || 0), 0);
  const make = (members, withUnowned) => {
    const files = [...new Set([...members.flatMap((t) => t.files), ...(withUnowned ? unowned : [])])].sort();
    return { task_ids: members.map((t) => t.task_id), files, unowned: withUnowned ? [...unowned] : [], lines: lineSum(files), sensitive: files.filter((f) => sensitive.has(f)) };
  };
  if (!tasks.length && !unowned.length) return [];
  if (count === 1 || tasks.length <= 1) return [{ index: 1, ...make(tasks, true) }];

  const weight = (t) => Math.max(1, t.lines ?? lineSum(t.files));
  const parent = tasks.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const link = (edges, p) => { for (const [a, b] of edges) { const ra = find(a); const rb = find(b); if (ra !== rb) p[Math.max(ra, rb)] = Math.min(ra, rb); } };
  const strong = [];
  const owner = new Map();
  const index = new Map(tasks.map((t, i) => [t.task_id, i]));
  tasks.forEach((t, i) => {
    for (const f of t.files) {
      if (owner.has(f)) strong.push([owner.get(f), i]);
      else owner.set(f, i);
    }
    for (const d of t.depends_on || []) if (index.has(d)) strong.push([index.get(d), i]);
  });
  const weak = [];
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) if ((tasks[i].files_owned || []).length && anyOverlap(tasks[i].files_owned, tasks[j].files_owned || [], { anchored: true })) weak.push([i, j]);
  }
  const groupsFor = (edges) => {
    for (let i = 0; i < parent.length; i++) parent[i] = i;
    link(edges, parent);
    const groups = new Map();
    tasks.forEach((t, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(t); });
    return [...groups.values()];
  };
  const pack = (groups) => {
    const items = groups.map((members) => ({ members, w: members.reduce((sum, t) => sum + weight(t), 0), first: Math.min(...members.map((t) => index.get(t.task_id))) }));
    items.sort((a, b) => b.w - a.w || a.first - b.first);
    const bins = Array.from({ length: Math.min(count, items.length) }, () => ({ w: 0, items: [], unowned: false }));
    const lightest = () => bins.reduce((best, b) => (b.w < best.w ? b : best), bins[0]);
    for (const it of items) {
      const bin = lightest();
      bin.items.push(it);
      bin.w += it.w;
    }
    // Unowned changed files are no task's: they go to the lightest slice rather than a reviewer of their own.
    if (unowned.length) {
      const bin = lightest();
      bin.unowned = true;
      bin.w += Math.max(1, lineSum(unowned));
    }
    return { bins, max: Math.max(...bins.map((b) => b.w)) };
  };
  const single = pack(tasks.map((t) => [t]));
  let chosen = single;
  for (const edges of [[...strong, ...weak], strong]) {
    const candidate = pack(groupsFor(edges));
    if (candidate.max <= single.max * 1.25) { chosen = candidate; break; }
  }
  return chosen.bins.filter((b) => b.items.length).map((b, i) => {
    const members = b.items.flatMap((it) => it.members).sort((x, y) => index.get(x.task_id) - index.get(y.task_id));
    return { index: i + 1, ...make(members, b.unowned) };
  });
}

/**
 * Per-slice reviewer models and, for the security kind, whether each slice needs a review.
 * Adds to every slice: `model` (the reviewer of `kind`), `review_models` (agent -> model, as `config models --review`),
 * `reason`, and for `security` (unless `final`) `needed` + `needed_reason`.
 */
export function describeSlices(root, scope, slices, { kind = 'code', config = null, final = false } = {}) {
  const cfg = config || loadConfig(root).config;
  const agent = kind === 'security' ? 'security-engineer' : 'code-reviewer';
  return slices.map((s) => {
    const models = reviewModels(cfg, { lines: s.lines, sensitive: s.sensitive });
    const out = { ...s, model: models[agent].model, reason: models[agent].reason, review_models: Object.fromEntries(Object.entries(models).map(([a, r]) => [a, r.model])) };
    if (kind === 'security' && !final) {
      const risk = securityReviewNeeded(root, { task_ids: s.task_ids, files: s.files }, { config: cfg });
      out.needed = risk.needed;
      out.needed_reason = risk.reason;
    } else {
      out.needed = true;
    }
    return out;
  });
}

/**
 * Record a review (of `kind`) of VERIFIED tasks. Returns { kind, marked: [{task_id, fingerprint, files}], errors: [text] };
 * nothing is written when any task is unknown or not VERIFIED. `reason` is stored on the record; a reason starting
 * with "skipped" (for example `skipped-low-risk`) notes that no reviewer ran, and a final review still lists the task.
 */
export function markReviewed(root, taskIds, { reviewer = null, kind = 'code', reason = null } = {}) {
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
      entry[kind] = { fingerprint: m.fingerprint, files: m.files, reviewed_at: at, reviewer: reviewer || null, ...(reason ? { reason: String(reason) } : {}) };
      data.tasks[m.task_id] = entry;
    }
  });
  return { kind, reason: reason || null, marked, errors: [] };
}
