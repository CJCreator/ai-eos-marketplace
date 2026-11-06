// Risk-tiered batch verification: the core of `aieos tasks settle` (cmd/settle.mjs wires it to the CLI).
//
// With many agents running at once, one orchestrator turn per finished task (read report, read diff, run checks,
// `task done`) is the bottleneck. `settle` handles every REPORTED task in one pass:
//   - a task is ELIGIBLE for automatic verification when its report is valid and completed, no recovery item is open,
//     every recorded change (report files and the PostToolUse touch record) is inside its files_owned, and no blocker
//     finding is open. Complexity up to settle.max_complexity (default L) qualifies; L tasks and spilled-down M tasks
//     also need agent tests that all passed (report tests_executed). P2 and critical tasks settle as well, and come
//     back in `review_required` for a review record before the gate (review.required_for);
//   - the checks of all eligible tasks run once (one `check run-many --if-stale`, plus scoped runs for checks
//     that declare a scoped_command), and every eligible task whose checks all PASS goes through the same
//     `markTaskDone` core as `aieos task done`, so every precondition (evidence newer than the report, fresh
//     evidence, dependencies VERIFIED, ...) is identical;
//   - everything else is returned in `needs_attention` with the reasons, for the orchestrator's normal diff review
//     and failure-recovery. A failing check is never recovered here. A FAIL attributed to a concurrent run (other tasks
//     held locks) is skipped and never marked done; a real, environment or flaky FAIL needs attention.
// This module holds the decisions (pure where possible); process spawning and `markTaskDone` are injected.
import { attributionOf } from './attribution.mjs';
import { loadConfig } from './config.mjs';
import { readEvents } from './events.mjs';
import { loadFindings } from './findings.mjs';
import { matchAny } from './glob.mjs';
import { RuleError } from './errors.mjs';
import { loadPlan } from './plan.mjs';
import { loadRecovery } from './recovery.mjs';
import { validateReport } from './reports.mjs';
import { loadState, taskState } from './state.mjs';
import { testsFor as mapTests } from './testmap.mjs';
import { loadTouched } from './touched.mjs';
import { loadReport } from './trace.mjs';

export const COMPLEXITY_ORDER = ['XS', 'S', 'M', 'L', 'XL'];
/** Highest complexity settled without the orchestrator reading the diff (settle.max_complexity). */
export const MAX_SETTLE_COMPLEXITY = 'L';
/** Complexity from which a task needs passing agent tests to settle (settle.agent_tests_from). */
export const AGENT_TESTS_FROM = 'L';
/** Tasks that need a review record before the gate (review.required_for). */
export const DEFAULT_REVIEW_REQUIRED_FOR = ['P2', 'critical'];
/** A scoped run substitutes its files into one command line: keep that line bounded. */
export const MAX_SCOPED_FILES = 100;

const ANCHORED = { anchored: true };
const WORKSPACE = /^engineering(\/|$)/;
const cleanRel = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
const list = (items, max = 6) => `${items.slice(0, max).join(', ')}${items.length > max ? ` (+${items.length - max} more)` : ''}`;

/**
 * Did the dispatch run this task on a model it was spilled down to (capacity spill-down)? The dispatch event (and
 * the lock) may carry `spilled` / `model_spilled` / `spilled_from`, or a `model_reason` saying "spilled from ...".
 * Read defensively: returns a short description, or null when nothing says so.
 */
export function spillMarker(record) {
  if (!record || typeof record !== 'object') return null;
  const from = record.spilled_from ?? record.model_spilled_from;
  if (typeof from === 'string' && from) return `spilled from ${from}${record.model ? ` to ${record.model}` : ''}`;
  for (const key of ['spilled', 'model_spilled']) {
    const v = record[key];
    if (v === true) return `spilled${record.model ? ` to ${record.model}` : ''}`;
    if (typeof v === 'string' && v && v !== 'false') return `spilled: ${v}`;
    if (v && typeof v === 'object') return `spilled${typeof v.from === 'string' ? ` from ${v.from}` : ''}${typeof v.to === 'string' ? ` to ${v.to}` : record.model ? ` to ${record.model}` : ''}`;
  }
  if (typeof record.model_reason === 'string' && /\bspilled\b/i.test(record.model_reason)) return record.model_reason;
  return null;
}

/** The newest dispatch event of each task. */
export function latestDispatches(events) {
  const latest = new Map();
  for (const e of events || []) if (e?.type === 'dispatch' && e.task_id) latest.set(e.task_id, e);
  return latest;
}

/**
 * Files a task changed according to its report and the touch record, and which of them lie outside its ownership.
 * The `engineering/` workspace is left out (it is governed by the guards and is not source).
 */
export function changeFacts(task, report, touchedEntries = []) {
  const files = new Set();
  const add = (p) => {
    const rel = cleanRel(p);
    if (rel && !WORKSPACE.test(rel)) files.add(rel);
  };
  for (const f of [...(report?.files_created || []), ...(report?.files_modified || [])]) add(f);
  const agentId = report?._captured?.agent_id || null;
  for (const e of touchedEntries) {
    if (e?.task_id === task.task_id || (agentId && e?.agent_id === agentId)) add(e.path);
  }
  const all = [...files].sort();
  const owned = task.files_owned || [];
  return { files: all, outside: all.filter((f) => !matchAny(f, owned, ANCHORED)) };
}

/** Why the report cannot be settled (the same conditions `task done` enforces on it), as reasons. */
export function reportProblems(report) {
  if (!report) return ['no captured agent report'];
  const { _captured: captured, ...body } = report;
  const problems = [];
  const errors = validateReport(body, captured?.agent_type);
  if (errors.length) problems.push(`report invalid: ${errors.slice(0, 3).join('; ')}`);
  if (body.status !== 'completed') problems.push(`report status is "${body.status}"; only "completed" can be verified`);
  else if ((body.blockers || []).length) problems.push(`the report lists blockers: ${list(body.blockers.map((b) => (typeof b === 'string' ? b : JSON.stringify(b))), 3)}`);
  return problems;
}

/** Did the agent run tests and every one of them pass? (`tests_executed` non-empty, every entry `result: passed`.) */
export function agentTestsPassed(report) {
  const tests = report?.tests_executed;
  return Array.isArray(tests) && tests.length > 0 && tests.every((t) => t?.result === 'passed');
}

/** Does a task need a review record before the gate? `requiredFor` is review.required_for (permission levels or priorities). */
export function requiresReview(task, requiredFor = DEFAULT_REVIEW_REQUIRED_FOR) {
  return requiredFor.includes(task.permission_level || 'P1') || requiredFor.includes(task.priority);
}

/**
 * Pure tier decision. `facts`: { reportProblems[], openRecovery[{id,check_id}], changes: {files, outside},
 * blockers[{id,title}], spilled: string|null, agentTests: boolean, maxComplexity?, agentTestsFrom? }. Returns the reasons
 * the task needs the orchestrator; [] = eligible. P2 and critical priority are not reasons (see requiresReview).
 */
export function eligibilityReasons(task, facts) {
  const reasons = [...(facts.reportProblems || [])];
  const cap = facts.maxComplexity ?? MAX_SETTLE_COMPLEXITY;
  const capRank = COMPLEXITY_ORDER.indexOf(cap);
  const testsRank = COMPLEXITY_ORDER.indexOf(facts.agentTestsFrom ?? AGENT_TESTS_FROM);
  const rank = COMPLEXITY_ORDER.indexOf(task.complexity);
  if (rank === -1) reasons.push(`complexity ${task.complexity ?? 'unknown'} is not a known size: orchestrator diff review required`);
  else if (rank > capRank) reasons.push(`complexity ${task.complexity} is above ${cap}: orchestrator diff review required`);
  else if (!facts.agentTests) {
    if (rank >= testsRank) reasons.push(`complexity ${task.complexity} needs passing agent tests (tests_executed): orchestrator diff review required`);
    else if (facts.spilled && task.complexity === 'M') reasons.push(`M task dispatched on a spilled-down model (${facts.spilled}) needs passing agent tests (tests_executed): orchestrator diff review required`);
  }
  if (facts.openRecovery?.length) {
    reasons.push(`open recovery item ${facts.openRecovery.map((i) => `${i.id} (${i.check_id})`).join(', ')}: continue with the failure-recovery procedure`);
  }
  if (facts.changes?.outside?.length) {
    reasons.push(`changes outside files_owned (${list(facts.changes.outside)}): orchestrator diff review required`);
  } else if (!facts.changes?.files?.length) {
    reasons.push('no recorded changes (the report lists no files and the touch record has none): orchestrator diff review required');
  }
  if (facts.blockers?.length) reasons.push(`open blocker finding ${facts.blockers.map((f) => f.id).join(', ')}: resolve it first`);
  return reasons;
}

/** Order tasks so each comes after the ones it depends on (within the set); otherwise keep the given order. */
export function dependencyOrder(tasks) {
  const ids = new Set(tasks.map((t) => t.task_id));
  const done = new Set();
  const ordered = [];
  const visit = (t, trail = new Set()) => {
    if (done.has(t.task_id) || trail.has(t.task_id)) return;
    trail.add(t.task_id);
    for (const dep of t.depends_on || []) {
      const d = tasks.find((x) => x.task_id === dep);
      if (d && ids.has(dep)) visit(d, trail);
    }
    done.add(t.task_id);
    ordered.push(t);
  };
  for (const t of tasks) visit(t);
  return ordered;
}

/**
 * Decide how to run the checks of the eligible tasks. One entry per check id:
 *   - reusable PASS, or no scoped_command / impact off / nothing to scope: the full command through run-many
 *     (`--if-stale` reuses a fresh PASS);
 *   - a scoped_command: ONE scoped run over the union of the files every eligible task using the check changed under
 *     the check's `paths` (all changed files when it declares none). `task done` accepts it for each of those tasks
 *     because its files cover every changed file of the task under the paths. Not used when a task's files are
 *     unknown, a file no longer exists (a deletion is not coverable by a scoped run), the list is too long, a file name
 *     cannot be quoted safely, or the guard flags the scoped command.
 * `inputs`: { tasks, catalog, impact, reusable(id), filesOf(task), exists(file), scopedGuard(check, files), normalizeFiles(files) }.
 * A check that declares `test_glob` is scoped to the test files its tasks' changes map to (`testsFor`, lib/testmap.mjs):
 * if any changed file is uncovered, or a task maps to no test, the check runs in full.
 * `root` is passed to `testsFor`; `testsFor` is injectable (defaults to lib/testmap.mjs).
 * Returns { full: [ids], scoped: [{ check_id, files, task_ids }] }.
 */
export function planCheckRuns({ root, tasks, catalog, impact, reusable, filesOf, exists, scopedGuard = () => null, normalizeFiles = (f) => f, testsFor = mapTests }) {
  const users = new Map();
  for (const t of tasks) for (const v of t.validation || []) users.set(v.check_id, [...(users.get(v.check_id) || []), t]);
  const full = [];
  const scoped = [];
  for (const [id, using] of users) {
    const check = catalog.get(id);
    if (!check || !impact || !check.scoped_command || reusable(id)) {
      full.push(id);
      continue;
    }
    const scope = scopeFiles(root, check, using, { filesOf, exists, testsFor });
    let files = scope ? [...scope].sort() : [];
    if (files.length && files.length <= MAX_SCOPED_FILES && files.every((f) => !f.includes(',') && exists(f))) {
      let ok = true;
      try {
        files = normalizeFiles(files);
      } catch {
        ok = false;
      }
      if (ok && !scopedGuard(check, files)) {
        scoped.push({ check_id: id, files, task_ids: using.map((t) => t.task_id) });
        continue;
      }
    }
    full.push(id);
  }
  return { full, scoped };
}

/**
 * The files a check's scoped run covers for the tasks using it, or null when it must run in full. Without `test_glob`:
 * every changed file under the check's `paths`. With `test_glob`: the test files `testsFor` maps those changes to.
 */
function scopeFiles(root, check, using, { filesOf, exists, testsFor }) {
  const files = new Set();
  for (const t of using) {
    const changed = filesOf(t);
    if (!changed.length) return null;
    const under = check.paths?.length ? changed.filter((x) => matchAny(x, check.paths, ANCHORED)) : changed;
    if (!check.test_glob?.length) {
      for (const f of under) files.add(f);
      continue;
    }
    if (under.some((f) => !exists(f))) return null;
    if (!under.length) continue;
    const mapped = testsFor(root, check, under, { exists });
    if (!mapped || mapped.uncovered?.length || !mapped.tests?.length) return null;
    for (const f of mapped.tests) files.add(f);
  }
  return files;
}

/**
 * The reason a non-PASS check keeps a task from being settled, what the orchestrator does next, and whether it blocks
 * (`blocking: false` = the task is skipped for this pass: a concurrent FAIL, see lib/attribution.mjs).
 */
function failureReason(checkId, r) {
  if (!r) return { text: `${checkId} was not run`, next: 'run it: aieos check run', blocking: true };
  if (r.verdict === 'SKIPPED') return { text: `${checkId} was skipped (${String(r.error || 'open recovery item; its fix task has not reported yet').replace(/^skipped:\s*/, '')})`, next: 'failure-recovery', blocking: true };
  if (r.verdict === 'ERROR') return { text: `${checkId} could not run: ${r.error || 'unknown error'}`, next: 'aieos check run', blocking: true };
  const attribution = attributionOf({ verdict: r.verdict, concurrent: r.concurrent, attribution: r.attribution, attribution_reason: r.attribution_reason });
  if (attribution === 'concurrent') {
    return { text: `${checkId} FAIL (concurrent) ${r.evidence_id}: it ran while other tasks held locks; re-run after they report (no recovery attempt counted)`, next: 'rerun after the running tasks report', blocking: false };
  }
  if (attribution === 'environment') {
    return { text: `${checkId} FAIL (environment) ${r.evidence_id}: the failure comes from the environment, not the change${r.attribution_reason ? ` (${r.attribution_reason})` : ''}`, next: 'environment', blocking: true };
  }
  if (attribution === 'flaky') {
    return { text: `${checkId} FAIL (flaky) ${r.evidence_id}: the check failed intermittently${r.attribution_reason ? ` (${r.attribution_reason})` : ''}`, next: 'rerun', blocking: true };
  }
  return { text: `${checkId} ${r.verdict} ${r.evidence_id}${r.scoped ? ' (scoped run)' : ''}`, next: 'failure-recovery', blocking: true };
}

const DEPENDENCY_LINE = /^Dependency \S+ is /;

/**
 * Settle every REPORTED task. `io`:
 *   guardCheck(checkId) -> null | reason     (a check whose command the guard would ask/deny is never run here)
 *   planRuns(tasks) -> { full, scoped }       (see planCheckRuns; wired with real file system / git / evidence)
 *   runChecks({ full, scoped }) -> Map<check_id, { verdict, evidence_id, reused, concurrent, scoped, error }>
 *   markDone(taskId) -> { evidence: [...], labels: [...] }   (throws RuleError, as `task done` does)
 * Returns { ok, settled[], needs_attention[{task_id, reasons[], next, failed_checks?}], skipped[{task_id, reason}],
 *   review_required[task_id] (settled P2/critical tasks, review.required_for), checks: { full[], scoped[], results[] },
 *   evidence: {task: [EV...]} }; `dryRun` runs nothing and returns what would be settled.
 * `config` (default: loadConfig(root)) supplies settle.max_complexity, settle.agent_tests_from and review.required_for.
 */
export async function settleTasks(root, io, { dryRun = false, plan = null, config = null } = {}) {
  plan ??= loadPlan(root).plan;
  config ??= loadConfig(root).config;
  const state = loadState(root);
  const reported = (plan?.tasks || []).filter((t) => taskState(state, t.task_id) === 'REPORTED');
  const result = { ok: true, settled: [], needs_attention: [], skipped: [], review_required: [], checks: { full: [], scoped: [], results: [] }, evidence: {} };
  if (!reported.length) return result;

  // Settings (defaults when a key is absent or invalid): settle.max_complexity, settle.agent_tests_from, review.required_for.
  const settleCfg = config.settle && typeof config.settle === 'object' ? config.settle : {};
  const maxComplexity = COMPLEXITY_ORDER.includes(settleCfg.max_complexity) ? settleCfg.max_complexity : MAX_SETTLE_COMPLEXITY;
  const agentTestsFrom = COMPLEXITY_ORDER.includes(settleCfg.agent_tests_from) ? settleCfg.agent_tests_from : AGENT_TESTS_FROM;
  const requiredFor = Array.isArray(config.review?.required_for) ? config.review.required_for : DEFAULT_REVIEW_REQUIRED_FOR;

  // Facts, read once.
  const openRecovery = loadRecovery(root).items.filter((i) => i.status === 'OPEN' || i.status === 'BLOCKED');
  const blockers = loadFindings(root).findings.filter((f) => f.severity === 'blocker' && f.status === 'open');
  const touched = loadTouched(root).entries || [];
  const dispatches = reported.some((t) => t.complexity === 'M') ? latestDispatches(readEvents(root, { types: ['dispatch'] })) : new Map();

  const attention = new Map();
  const needs = (task, reasons, extra = {}) => {
    const entry = attention.get(task.task_id) || { task_id: task.task_id, reasons: [], next: extra.next || 'orchestrator diff review, then the normal check run and task done' };
    entry.reasons.push(...reasons);
    Object.assign(entry, { ...extra, reasons: entry.reasons });
    attention.set(task.task_id, entry);
  };

  let candidates = [];
  for (const task of reported) {
    // Recovery is per task (1.11.0): an item names the tasks it blocks. A task that only shares a check with an item
    // naming other tasks waits for that item; only the named tasks need attention.
    const named = openRecovery.filter((i) => (i.task_ids || []).includes(task.task_id));
    if (!named.length) {
      const waiting = openRecovery.find((i) => (task.validation || []).some((v) => v.check_id === i.check_id));
      if (waiting) {
        result.skipped.push({ task_id: task.task_id, reason: `waits for ${waiting.id} on ${waiting.check_id}` });
        continue;
      }
    }
    const report = loadReport(root, task.task_id);
    const facts = {
      reportProblems: reportProblems(report),
      openRecovery: named,
      changes: changeFacts(task, report, touched),
      blockers: blockers.filter((f) => (f.task_ids || []).includes(task.task_id) || String(f.source || '').endsWith(`:${task.task_id}`) || (f.file && matchAny(cleanRel(f.file), task.files_owned || [], ANCHORED))),
      spilled: spillMarker(dispatches.get(task.task_id)),
      agentTests: agentTestsPassed(report),
      maxComplexity,
      agentTestsFrom,
    };
    const reasons = eligibilityReasons(task, facts);
    if (reasons.length) needs(task, reasons, facts.openRecovery.length ? { next: 'failure-recovery' } : {});
    else candidates.push(task);
  }

  // A check whose command the guard would ask about or deny is run by the orchestrator (the guard prompts), not here.
  const guardVerdict = new Map();
  for (const task of candidates) {
    for (const v of task.validation || []) {
      if (!guardVerdict.has(v.check_id)) guardVerdict.set(v.check_id, io.guardCheck(v.check_id));
    }
  }
  candidates = candidates.filter((task) => {
    const flagged = (task.validation || []).filter((v) => guardVerdict.get(v.check_id));
    if (!flagged.length) return true;
    needs(task, flagged.map((v) => `${v.check_id}: ${guardVerdict.get(v.check_id)}; run it yourself (\`aieos check run ${v.check_id}\`) so the guard can ask`), { next: 'run the flagged check yourself' });
    return false;
  });

  // A task whose dependency is neither VERIFIED nor settled in this pass waits for a later one.
  const settleable = new Set(candidates.map((t) => t.task_id));
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of [...candidates]) {
      const waiting = (task.depends_on || []).find((d) => taskState(state, d) !== 'VERIFIED' && !settleable.has(d));
      if (waiting) {
        result.skipped.push({ task_id: task.task_id, reason: `waits for ${waiting} (${taskState(state, waiting)}, not VERIFIED)` });
        settleable.delete(task.task_id);
        candidates = candidates.filter((t) => t.task_id !== task.task_id);
        changed = true;
      }
    }
  }
  candidates = dependencyOrder(candidates);

  const runs = candidates.length ? io.planRuns(candidates) : { full: [], scoped: [] };
  result.checks.full = runs.full;
  result.checks.scoped = runs.scoped.map((s) => ({ check_id: s.check_id, files: s.files }));
  if (dryRun) {
    result.dry_run = true;
    result.would_settle = candidates.map((t) => t.task_id);
    result.review_required = candidates.filter((t) => requiresReview(t, requiredFor)).map((t) => t.task_id);
    return finish(result, attention);
  }

  const results = candidates.length && (runs.full.length || runs.scoped.length) ? await io.runChecks(runs) : new Map();
  result.checks.results = [...results].map(([check_id, r]) => ({ check_id, verdict: r.verdict, evidence_id: r.evidence_id ?? null, reused: Boolean(r.reused), concurrent: Boolean(r.concurrent), scoped: Boolean(r.scoped) }));

  for (const task of candidates) {
    const failed = (task.validation || []).map((v) => [v.check_id, results.get(v.check_id)]).filter(([, r]) => !r || r.verdict !== 'PASS');
    if (failed.length) {
      const why = failed.map(([id, r]) => failureReason(id, r));
      const blocking = why.filter((w) => w.blocking);
      if (blocking.length) {
        needs(task, blocking.map((w) => w.text), {
          next: blocking[0].next,
          failed_checks: failed.map(([id, r]) => ({ check_id: id, verdict: r?.verdict ?? 'NOT RUN', evidence_id: r?.evidence_id ?? null, concurrent: Boolean(r?.concurrent) })),
        });
      } else {
        for (const w of why) result.skipped.push({ task_id: task.task_id, reason: w.text });
      }
      continue;
    }
    // Dependencies: an earlier task of this pass that was not settled leaves its dependents waiting.
    const blockedBy = (task.depends_on || []).find((d) => settleable.has(d) && !result.settled.includes(d) && taskState(loadState(root), d) !== 'VERIFIED');
    if (blockedBy) {
      result.skipped.push({ task_id: task.task_id, reason: `waits for ${blockedBy} (not settled in this pass)` });
      continue;
    }
    try {
      const done = io.markDone(task.task_id);
      result.settled.push(task.task_id);
      result.evidence[task.task_id] = done?.evidence ?? [];
      if (requiresReview(task, requiredFor)) result.review_required.push(task.task_id);
    } catch (err) {
      if (!(err instanceof RuleError)) throw err;
      const details = Array.isArray(err.details) && err.details.length ? err.details : [err.message];
      if (details.every((d) => DEPENDENCY_LINE.test(d))) result.skipped.push({ task_id: task.task_id, reason: details[0] });
      else needs(task, details, { next: 'diff review, re-run the stale checks, then task done' });
    }
  }
  return finish(result, attention);
}

function finish(result, attention) {
  result.needs_attention = [...attention.values()].filter((a) => !result.settled.includes(a.task_id));
  result.ok = result.needs_attention.length === 0;
  return result;
}
