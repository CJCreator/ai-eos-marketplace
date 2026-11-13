// `aieos tasks settle [--sync] [--wait [--timeout-s N]] [--dry-run] [--json]`: risk-tiered batch verification of every
// REPORTED task (lib/settle.mjs holds the decisions). Routed from lib/cli.mjs (`tasks settle` is dispatched here, the
// rest of `tasks` stays in cmd/tasks.mjs). Exit code 0 whenever it ran; `needs_attention` is a normal result, not an error.
// Async by default: the REPORTED tasks become a batch (lib/settle-batch.mjs) that a detached worker
// (cmd/settle-worker.mjs) settles with settleNow(); `--wait` blocks until it is done, `--sync` (and `--dry-run`, and
// verification "wave") settles inline.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildCatalog, impactEnabled, listEvidence, normalizeScopeFiles, scopedCommandFor } from '../lib/checks.mjs';
import { loadConfig } from '../lib/config.mjs';
import { RuleError } from '../lib/errors.mjs';
import { appendEvent } from '../lib/events.mjs';
import { explainCommand } from '../lib/guardctx.mjs';
import { aieosScript } from '../lib/paths.mjs';
import { loadPlan } from '../lib/plan.mjs';
import { resolveParallelChecks } from '../lib/parallelism.mjs';
import { actorOf } from '../lib/policy.mjs';
import { loadRecovery } from '../lib/recovery.mjs';
import { changedFiles, taskFiles } from '../lib/review.mjs';
import { planCheckRuns, settleTasks } from '../lib/settle.mjs';
import { activeBatch, submitBatch, waitBatch } from '../lib/settle-batch.mjs';
import { loadState, taskState } from '../lib/state.mjs';
import { reusablePass, run as checkCommand } from './check.mjs';
import { markTaskDone } from './task.mjs';

const main = actorOf(null, null);

/** Would the guard stop the main session from running this command without asking? Returns the reason, or null. */
function guardReason(root, command) {
  const r = explainCommand(root, command, { actor: main });
  return r.decision === 'deny' || r.decision === 'ask' ? `the guard would ${r.decision} its command (${(r.reasons || []).join(' ').slice(0, 200)})` : null;
}

function spawnJson(root, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [aieosScript(), ...args, '--json', '--root', root], { cwd: root, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => resolve({ json: null, stdout, stderr: `${stderr}${err.message}` }));
    child.on('close', () => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* reported as ERROR */ }
      resolve({ json, stdout, stderr });
    });
  });
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

/** Run the planned checks once: one `check run-many --if-stale` for the full commands, scoped runs for the rest. */
async function runChecks(root, { full, scoped }, { config, catalog }) {
  const results = new Map();
  if (full.length) {
    let data = null;
    const capture = { json: true, print(_text, d) { data = d; } };
    try {
      await checkCommand({ root, args: ['run-many', ...full], flags: { 'if-stale': true }, out: capture });
    } catch (err) {
      if (!(err instanceof RuleError)) throw err;
      for (const id of full) results.set(id, { verdict: 'ERROR', error: err.message });
    }
    for (const r of data?.results || []) {
      results.set(r.check_id, { verdict: r.verdict, evidence_id: r.evidence_id, reused: r.reused, concurrent: r.concurrent, attribution: r.attribution, attribution_reason: r.attribution_reason, error: r.error, scoped: false });
    }
  }
  if (scoped.length) {
    const one = async (s) => {
      const r = await spawnJson(root, ['check', 'run', s.check_id, '--files', s.files.join(',')]);
      const e = r.json?.evidence;
      results.set(s.check_id, e
        ? { verdict: e.verdict, evidence_id: e.evidence_id, reused: false, concurrent: Boolean(e.concurrent), attribution: e.attribution, attribution_reason: e.attribution_reason, scoped: true }
        : { verdict: 'ERROR', error: r.json?.error || (r.stderr || r.stdout || '').trim().slice(-300), scoped: true });
    };
    const parallel = scoped.filter((s) => !catalog.get(s.check_id)?.serial);
    await pool(parallel, resolveParallelChecks(config.parallel_checks), one);
    await pool(scoped.filter((s) => catalog.get(s.check_id)?.serial), 1, one);
  }
  return results;
}

/** The text report: one line per group. */
export function renderSettle(r) {
  if (r.dry_run) {
    return [
      `Dry run: would settle ${r.would_settle.length}: ${r.would_settle.join(', ') || '—'}`,
      `Checks it would run: ${[...r.checks.full, ...r.checks.scoped.map((s) => `${s.check_id} (scoped, ${s.files.length} file${s.files.length === 1 ? '' : 's'})`)].join(', ') || 'none'}`,
      ...groups(r),
    ].join('\n');
  }
  const total = r.settled.length + r.needs_attention.length + r.skipped.length;
  if (!total) return 'Nothing to settle: no REPORTED tasks.';
  const lines = [`Settled ${r.settled.length}${r.settled.length ? `: ${r.settled.join(', ')}` : ''}`, ...groups(r)];
  if (r.review_required?.length) lines.push(`Review required before the gate (P2, critical or review_required): ${r.review_required.join(', ')} (aieos review pending)`);
  if (r.checks.results.length) {
    lines.push(`Checks: ${r.checks.results.length} (${r.checks.results.filter((c) => c.reused).length} reused, ${r.checks.results.filter((c) => c.scoped).length} scoped, ${r.checks.results.filter((c) => c.verdict !== 'PASS').length} not PASS)`);
  }
  return lines.join('\n');
}

function groups(r) {
  const lines = [];
  if (r.needs_attention.length) lines.push(`Needs attention ${r.needs_attention.length}: ${r.needs_attention.map((a) => `${a.task_id} (${a.reasons.join(' / ')})`).join('; ')}`);
  if (r.skipped.length) lines.push(`Skipped ${r.skipped.length}: ${r.skipped.map((s) => `${s.task_id} (${s.reason})`).join('; ')}`);
  return lines;
}

/**
 * The synchronous settle, in-process: the decisions of lib/settle.mjs wired to the real checks, plan and task done.
 * `plan` narrows it to a set of tasks (the async worker passes its batch); no `plan` means the workspace plan.
 * `shouldStop()` is asked before each task is marked done: when it is true the pass throws (the worker's workflow ended).
 */
export async function settleNow(root, { dryRun = false, plan = null, shouldStop = null } = {}) {
  const { config } = loadConfig(root);
  const catalog = buildCatalog(root);
  const io = {
    guardCheck: (id) => {
      const check = catalog.get(id);
      return check ? guardReason(root, check.command) : `${id} is not in the check catalog`;
    },
    planRuns: (tasks) => {
      const evidence = listEvidence(root);
      const recovery = loadRecovery(root);
      const state = loadState(root);
      const ctx = {};
      let changed;
      return planCheckRuns({
        root,
        tasks,
        catalog,
        impact: impactEnabled(root),
        reusable: (id) => Boolean(reusablePass(root, id, { catalog, evidence, ctx, recovery, state })),
        filesOf: (task) => taskFiles(root, task, (changed ??= changedFiles(root) || [])),
        exists: (file) => fs.existsSync(path.join(root, file)),
        scopedGuard: (check, files) => guardReason(root, scopedCommandFor(check, files)),
        normalizeFiles: (files) => normalizeScopeFiles(root, files),
      });
    },
    runChecks: (runs) => runChecks(root, runs, { config, catalog }),
    markDone: (taskId) => {
      if (shouldStop?.()) throw new Error('settle stopped: the workflow changed or the batch was stopped');
      return markTaskDone(root, taskId, { reasonPrefix: 'settle: ' });
    },
  };
  return settleTasks(root, io, { dryRun, plan, config });
}

/** The settle event for a finished pass (sync or async); nothing is recorded for an empty pass. */
export function settleEvent(root, result, extra = {}) {
  if (result.dry_run || !(result.settled.length || result.needs_attention.length || result.skipped.length)) return;
  appendEvent(root, 'settle', {
    ...extra,
    settled: result.settled,
    needs_attention: result.needs_attention.map((a) => a.task_id),
    skipped: result.skipped.map((s) => s.task_id),
    ...(result.review_required?.length ? { review_required: result.review_required } : {}),
    checks: result.checks.results.length,
  });
}

/** Whether `tasks settle` runs in the background: async by default; `--sync`, `--dry-run` and verification "wave" keep it inline. */
function asyncMode(root, flags) {
  const { config } = loadConfig(root);
  if (flags.sync || flags['dry-run'] || config.verification === 'wave') return false;
  return config.settle?.async !== false;
}

/** A batch as the command prints it: the worker's token stays in the file. */
const publicBatch = ({ token: _token, ...rest }) => rest;

/**
 * `tasks settle` in async mode: queue (or join) a batch of the REPORTED tasks, optionally wait for it. Returns null when
 * there is nothing to settle and no batch is running: the caller then runs the (empty) synchronous pass.
 */
async function runAsync({ root, flags, out }) {
  const reported = reportedIds(root);
  let handle = null;
  if (reported.length) handle = submitBatch(root, reported);
  else {
    const active = activeBatch(root);
    if (active) handle = { batch: active.id, status: 'running', tasks: [...active.tasks], joined_existing: true, late_tasks: [] };
  }
  if (!handle) return null;
  if (!flags.wait) {
    const names = handle.tasks.join(', ');
    const late = handle.late_tasks.length ? ` ${handle.late_tasks.join(', ')} arrived after its checks started: settle again once it is done.` : '';
    out.print(`Settle batch ${handle.batch} running in the background: ${handle.tasks.length} task${handle.tasks.length === 1 ? '' : 's'} (${names}).${late} Wait for it with \`tasks settle --wait\`; its result is in engineering/.ai-eos/settle/${handle.batch}.json.`, handle);
    return 0;
  }
  const timeoutMs = Math.max(0, Number(flags['timeout-s'] ?? 900)) * 1000;
  const { batch, timed_out: timedOut } = await waitBatch(root, handle.batch, { timeoutMs });
  if (!batch) {
    out.print(`Settle batch ${handle.batch} no longer exists.`, { ...handle, status: 'missing', timed_out: false });
    return 1;
  }
  if (timedOut) {
    out.print(`Settle batch ${handle.batch} is still running after ${timeoutMs / 1000}s.`, { ...handle, status: batch.status, timed_out: true });
    return 0;
  }
  const error = batch.error ? `Batch ${batch.id} ${batch.status}: ${batch.error}\n` : '';
  out.print(`${error}${renderSettle({ ...batch, dry_run: false })}`, { ...publicBatch(batch), timed_out: false });
  return batch.status === 'failed' ? 1 : 0;
}

/** REPORTED task ids of the workspace plan, in plan order. */
function reportedIds(root) {
  const plan = loadPlan(root).plan;
  const state = loadState(root);
  return (plan?.tasks || []).filter((t) => taskState(state, t.task_id) === 'REPORTED').map((t) => t.task_id);
}

export async function run({ root, flags, out }) {
  if (asyncMode(root, flags)) {
    const code = await runAsync({ root, flags, out });
    if (code !== null) return code;
  }
  const result = await settleNow(root, { dryRun: Boolean(flags['dry-run']) });
  settleEvent(root, result);
  out.print(renderSettle(result), result);
  return 0;
}
