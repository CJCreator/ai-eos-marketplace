// The detached worker of an async settle batch (`tasks settle` without --sync). Started by lib/settle-batch.mjs as
//   node scripts/cmd/settle-worker.mjs SB-NNNN --root <root>
// with its output in engineering/.ai-eos/settle/SB-NNNN.log. It waits for a quiet period (settle.debounce_s after the
// last join, skipped when no lock is held), runs the synchronous settle for the batch's tasks (cmd/settle.mjs) and
// writes the result into the batch file, then appends a `settle` event with `batch` and `mode: 'async'`.
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { loadConfig } from '../lib/config.mjs';
import { nowIso } from '../lib/io.mjs';
import { resolveProjectRoot } from '../lib/paths.mjs';
import { loadPlan } from '../lib/plan.mjs';
import { ACTIVE_STATES, locksHeld, mutateBatch, quietSince, readBatch, sleep } from '../lib/settle-batch.mjs';
import { settleEvent, settleNow } from './settle.mjs';

const DEFAULT_DEBOUNCE_S = 20;
const POLL_MS = 500;

/** Wait for a quiet period: returns at once when no lock is held, else until debounce_s has passed since the last join. */
export async function waitForQuiet(root, id) {
  const debounceMs = (Number(loadConfig(root).config.settle?.debounce_s) || DEFAULT_DEBOUNCE_S) * 1000;
  for (;;) {
    const batch = readBatch(root, id);
    if (!batch || batch.status !== 'queued') return;
    if (!locksHeld(root) || Date.now() - quietSince(batch) >= debounceMs) return;
    await sleep(POLL_MS);
  }
}

/**
 * Run one batch to completion. The batch is frozen (its task list is read) when its checks start; a join after that
 * is reported as late by `tasks settle`. Failures are recorded in the batch file, never thrown.
 */
export async function runWorker(root, id) {
  await waitForQuiet(root, id);
  const frozen = mutateBatch(root, id, (b) => {
    if (b.status !== 'queued') return;
    b.status = 'running';
    b.started_at = nowIso();
    b.pid = process.pid;
  });
  if (!frozen || frozen.status !== 'running') return frozen;
  const taskIds = [...frozen.tasks];
  try {
    const plan = loadPlan(root).plan;
    const batchPlan = { ...plan, tasks: (plan?.tasks || []).filter((t) => taskIds.includes(t.task_id)) };
    const result = await settleNow(root, { plan: batchPlan });
    const done = mutateBatch(root, id, (b) => {
      Object.assign(b, {
        status: 'done',
        ok: result.ok,
        settled: result.settled,
        needs_attention: result.needs_attention,
        skipped: result.skipped,
        checks: result.checks,
        evidence: result.evidence,
        finished_at: nowIso(),
      });
    });
    settleEvent(root, result, { batch: id, mode: 'async' });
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
    process.stderr.write('usage: settle-worker.mjs SB-NNNN --root <root>\n');
    process.exit(2);
  }
  runWorker(root, id).then(() => process.exit(0), (err) => {
    process.stderr.write(`settle worker ${id} failed: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
