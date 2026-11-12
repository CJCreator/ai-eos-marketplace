// Failure attribution: why a non-PASS check result is real, concurrent (other agents were still editing),
// environmental (the machine or tooling, not the code) or flaky (same tree, a different failure).
// Pure rules: checks.mjs gathers the facts (running locks, task states, owners, fingerprints) and records the label.
// A label never changes a verdict: a FAIL stays a FAIL whatever it is called, so no label satisfies a gate. It only
// decides whether the failure opens a recovery item and counts as an attempt (real) or not.
import { failureSignature } from './failsig.mjs';
import { anyOverlap, matchAny } from './glob.mjs';

export const ATTRIBUTIONS = Object.freeze(['real', 'concurrent', 'environment', 'flaky']);
// Explicit environment signals only. Each pattern names a missing tool, a spawn failure, a network error or a
// permission error; a bare ENOENT, "No module named" or "out of memory" can be the code under test, so they are not here.
export const ENVIRONMENT_PATTERNS = Object.freeze([
  /command not found/i,
  /is not recognized as an internal or external command/i,
  /\bspawn \S+ ENOENT\b/,
  /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EADDRINUSE)\b/,
  /\bpermission denied\b|\b(?:EACCES|EPERM)\b/i,
]);
const ANCHORED = Object.freeze({ anchored: true });
const SETTLED = new Set(['REPORTED', 'VERIFIED']);
// A source-like path: at least one directory separator and a file extension (src/b/y.js:12:3 yields src/b/y.js).
const FILE_TOKEN = /[\w@.+-]+(?:\/[\w@.+-]+)+\.[A-Za-z0-9]{1,8}/g;
// eslint-disable-next-line no-control-regex -- ESC starts a terminal colour sequence
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Relative file paths named in a failure's output, unique, in order of appearance. */
export function failingFiles(output) {
  const found = [];
  for (const m of String(output ?? '').replace(ANSI, '').matchAll(FILE_TOKEN)) {
    const rel = m[0].replace(/^\.\//, '');
    if (!found.includes(rel)) found.push(rel);
  }
  return found;
}

/**
 * The environment reason for a run that failed for a reason outside the code, or null. A timeout is not one: a hang
 * can be the code. Never an attempt.
 */
export function environmentReason({ spawnFailed = false, output = '' } = {}) {
  if (spawnFailed) return 'the command could not start';
  const text = String(output ?? '').replace(ANSI, '');
  for (const re of ENVIRONMENT_PATTERNS) {
    const m = re.exec(text);
    if (m) return `output matched "${m[0]}"`;
  }
  return null;
}

/** The failure hash of a recorded run: its failure_signature, else computed from the recorded failure text. */
export function signatureOf(evidence) {
  return evidence?.failure_signature?.hash ?? failureSignature(evidence?.failure_details ?? '', { command: evidence?.command }).hash;
}

/**
 * Can the running tasks of `snapshot` ({ tasks, entries: [{ task_id, files_owned }] }) explain a failure of `check`? A
 * check without `paths` can fail because of any file, so any running task can. A check with `paths` reads only the
 * files they match: only a running task whose owned files overlap those paths can have broken it.
 */
export function concurrentCanExplain(check, snapshot) {
  if (!snapshot.tasks.length) return false;
  if (!check?.paths?.length) return true;
  return snapshot.entries.some((l) => anyOverlap(l.files_owned, check.paths, ANCHORED));
}

/**
 * Classify a non-PASS run. `facts`:
 *   check        { paths }                                   the catalog check
 *   exec         { spawnFailed, output }                     the command's outcome
 *   signature    failure hash of this run (failsig)
 *   running      { tasks, entries: [{task_id, files_owned}] } running locks when the run started
 *   owners(file) task ids whose files_owned match the file (plan)
 *   stateOf(id)  the task's state
 *   tree         full tree fingerprint now
 *   scopedFor(excludedGlobs)  tree fingerprint with those ownership globs left out
 *   previous     the latest non-PASS run of this check, or null
 *   rolling      true under rolling verification (wave mode never yields concurrent or flaky)
 *   retry        true for the one free retry of a flaky result: it can never be flaky again, and when it fails on the
 *                tree its predecessor failed on, the failure reproduced and is real
 * Returns { attribution, reason, attributed_tasks } (attributed_tasks omitted when unknown).
 */
export function classifyFailure(facts) {
  const { check, exec, signature, running, owners, stateOf, tree, scopedFor, previous, rolling, retry = false } = facts;
  const env = environmentReason(exec);
  if (env) return { attribution: 'environment', reason: env };

  if (retry && previous?.tree_fingerprint && previous.tree_fingerprint === tree) {
    return { attribution: 'real', reason: `the free retry of ${previous.evidence_id} failed too on the same tree` };
  }
  if (!concurrentCanExplain(check, running)) {
    return { attribution: 'real', reason: running.tasks.length ? 'no running task owns files under the check paths' : 'no task is running' };
  }

  // The failing files belong only to reported or verified tasks, and no running lock covers them: the code under test.
  const files = failingFiles(exec.output);
  const runningOwns = (file) => running.entries.some((l) => matchAny(file, l.files_owned || [], ANCHORED));
  const owned = files.map((file) => ({ file, owners: owners(file) })).filter((f) => f.owners.length);
  if (owned.length && owned.every((f) => f.owners.every((t) => SETTLED.has(stateOf(t))) && !runningOwns(f.file))) {
    const tasks = [...new Set(owned.flatMap((f) => f.owners))].sort();
    return { attribution: 'real', reason: `failing files belong only to REPORTED or VERIFIED tasks (${tasks.join(', ')})`, attributed_tasks: tasks };
  }

  // The same failure as before, a task that was then running has since reported, and the tree outside the
  // then-running ownership is unchanged: the failure was not caused by the tasks that were still editing.
  if (previous?.concurrent_tasks?.length && previous.scoped_fingerprint && signatureOf(previous) === signature) {
    const settled = previous.concurrent_tasks.filter((t) => SETTLED.has(stateOf(t))).sort();
    if (settled.length && scopedFor(previous.excluded_owned || []) === previous.scoped_fingerprint) {
      return {
        attribution: 'real',
        reason: `same failure as ${previous.evidence_id} while ${previous.concurrent_tasks.join(', ')} ran; ${settled.join(', ')} now reported and the tree outside their ownership is unchanged`,
        attributed_tasks: settled,
      };
    }
  }

  // Same tree, different failure: nondeterminism, worth one free retry (never twice: see `retry`).
  if (rolling && !retry && previous?.tree_fingerprint && previous.tree_fingerprint === tree && signatureOf(previous) !== signature) {
    return { attribution: 'flaky', reason: `failure differs from ${previous.evidence_id} with the tree unchanged` };
  }

  // Wave verification (1.5.0) never tolerates a failure taken while tasks run.
  if (!rolling) return { attribution: 'real', reason: 'wave verification: running tasks are not tolerated' };
  const touched = running.entries.filter((l) => files.some((f) => matchAny(f, l.files_owned || [], ANCHORED)));
  const tasks = [...new Set(touched.map((l) => l.task_id).filter(Boolean))].sort();
  return {
    attribution: 'concurrent',
    reason: `running tasks ${running.tasks.join(', ')} own files the check reads`,
    ...(tasks.length ? { attributed_tasks: tasks } : {}),
  };
}

/**
 * The attribution of an evidence record: its recorded `attribution`, else the 1.5.0-2.0.0 mapping (concurrent flag
 * -> concurrent, any other failure -> real). Null for a PASS or a verdict that is not a failure.
 */
export function attributionOf(evidence) {
  if (!evidence || !['FAIL', 'BLOCKED'].includes(evidence.verdict)) return null;
  if (ATTRIBUTIONS.includes(evidence.attribution)) return evidence.attribution;
  return evidence.concurrent ? 'concurrent' : 'real';
}

/**
 * Consecutive concurrent FAILs of one check since its last PASS, from evidence in order (oldest first).
 * Skipped / not-applicable verdicts are ignored; any other result ends the streak.
 * Returns { count, since } where since is the finish time of the oldest counted FAIL.
 */
export function concurrentStreak(evidence, checkId) {
  let count = 0;
  let since = null;
  for (let i = evidence.length - 1; i >= 0; i--) {
    const e = evidence[i];
    if (e.check_id !== checkId) continue;
    if (e.verdict === 'PASS') break;
    if (!['FAIL', 'BLOCKED'].includes(e.verdict)) continue;
    if (attributionOf(e) !== 'concurrent') break;
    count++;
    since = e.finished_at;
  }
  return { count, since };
}
