// The detached worker of an async settle batch (`tasks settle` without --sync). Started only by lib/settle-batch.mjs:
//   node scripts/cmd/settle-worker.mjs SB-NNNN --root <root>
// with the batch token in AIEOS_SETTLE_TOKEN and its output in engineering/.ai-eos/settle/SB-NNNN.log. Without the
// matching token (run by hand, or by a subagent) it does nothing. It waits for a quiet period (settle.debounce_s after
// the last join, skipped when no task lock is held), runs the synchronous settle for the batch's tasks (cmd/settle.mjs)
// and writes the result into the batch file, then appends a `settle` event with `batch` and `mode: 'async'`.
// It stops, marking the batch failed, as soon as the workflow that queued the batch is no longer the live one.
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { nowIso } from '../lib/io.mjs';
import { resolveProjectRoot } from '../lib/paths.mjs';
import { loadPlan } from '../lib/plan.mjs';
import { ACTIVE_STATES, locksHeld, mutateBatch, quietSince, readBatch, sleep, TOKEN_ENV, workflowChanged } from '../lib/settle-batch.mjs';
import { settleEvent, settleNow } from './settle.mjs';

const DEFAULT_DEBOUNCE_S = 20;
const POLL_MS = 500;

/** Wait for a quiet period: returns at once when no lock is held, else until debounce_s has passed since the last join. */
export async function waitForQuiet(root, id) {
  const raw = Number(loadConfig(root).config.settle?.debounce_s);
  const debounceMs = (Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_DEBOUNCE_S) * 1000;
  for (;;) {
    const batch = readBatch(root, id);
    if (!batch || batch.status !== 'queued' || workflowChanged(root, batch)) return;
    if (!locksHeld(root) || Date.now() - quietSince(batch) >= debounceMs) return;
    await sleep(POLL_MS);
  }
}

/** Mark the batch failed because its workflow ended (a no-op when the batch file is already gone). */
function stopForWorkflow(root, id) {
  return mutateBatch(root, id, (b) => {
    if (!ACTIVE_STATES.includes(b.status)) return;
    Object.assign(b, { status: 'failed', ok: false, error: 'workflow changed', finished_at: nowIso() });
  });
}

/**
 * Run one batch to completion. The batch is frozen (its task list is read) when its checks start; a join after that
 * is reported as late by `tasks settle`. Failures are recorded in the batch file, never thrown.
 * `token`: the batch token the worker was started with; a mismatch (or none) runs nothing.
 */
export async function runWorker(root, id, token) {
  const first = readBatch(root, id);
  if (!first || !token || first.token !== token) return null;
  await waitForQuiet(root, id);
  const current = readBatch(root, id);
  if (current && workflowChanged(root, current)) return stopForWorkflow(root, id);
  const frozen = mutateBatch(root, id, (b) => {
    if (b.status !== 'queued') return;
    b.status = 'running';
    b.started_at = nowIso();
    b.pid = process.pid;
  });
  if (!frozen || frozen.status !== 'running') return frozen;
  const taskIds = [...frozen.tasks];
  const shouldStop = () => {
    const b = readBatch(root, id);
    return !b || b.status !== 'running' || workflowChanged(root, b);
  };
  try {
    const plan = loadPlan(root).plan;
    const batchPlan = { ...plan, tasks: (plan?.tasks || []).filter((t) => taskIds.includes(t.task_id)) };
    const result = await settleNow(root, { plan: batchPlan, shouldStop });
    const done = mutateBatch(root, id, (b) => {
      if (b.status !== 'running') return;
      Object.assign(b, {
        status: 'done',
        ok: result.ok,
        settled: result.settled,
        needs_attention: result.needs_attention,
        skipped: result.skipped,
        review_required: result.review_required,
        checks: result.checks,
        evidence: result.evidence,
        finished_at: nowIso(),
      });
    });
    if (done?.status === 'done') settleEvent(root, result, { batch: id, mode: 'async' });
    return done;
  } catch (err) {
    return mutateBatch(root, id, (b) => {
      if (!ACTIVE_STATES.includes(b.status)) return;
      Object.assign(b, { status: 'failed', ok: false, error: err.message || String(err), finished_at: nowIso() });
    });
  }
}

const invokedDirectly = Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const id = args.find((a) => /^SB-\d{4,}$/.test(a));
  const rootIdx = args.indexOf('--root');
  const root = resolveProjectRoot({ explicit: rootIdx === -1 ? undefined : args[rootIdx + 1] });
  if (!id) {
    process.stderr.write('usage: settle-worker.mjs SB-NNNN --root <root> (started by `aieos tasks settle`)\n');
    process.exit(2);
  }
  runWorker(root, id, process.env[TOKEN_ENV]).then((batch) => {
    if (batch === null) process.stderr.write(`settle worker ${id}: no such batch or wrong token; nothing to do\n`);
    process.exit(batch === null ? 2 : 0);
  }, (err) => {
    process.stderr.write(`settle worker ${id} failed: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
