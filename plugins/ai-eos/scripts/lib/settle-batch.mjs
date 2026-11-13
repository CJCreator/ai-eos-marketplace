// Asynchronous settle batches. `tasks settle` in async mode writes a batch file
// (engineering/.ai-eos/settle/SB-NNNN.json), starts a detached worker (cmd/settle-worker.mjs) and returns at once.
// The worker waits for a quiet period, runs the synchronous settle (lib/settle.mjs) for the batch's tasks and writes
// the result back into the batch file. One batch runs per workspace: a settle while one is queued or running joins it.
//
// Safety rules of the runtime files (engineering/.ai-eos/settle/, git-ignored, never archived):
//   - every write goes through io.mjs (withLock + atomicWriteJson);
//   - a batch belongs to one workflow (`workflow_id`): when the workflow changes (archive, reset) its worker stops and
//     the batch is marked failed ("workflow changed"), never settling into the new workflow;
//   - a batch whose worker pid is gone is marked failed ("worker died") by whoever looks next (the gate, `tasks settle`,
//     `aieos doctor`); doctor reports it;
//   - the worker only runs for a batch of this plugin: it must present the batch's token (passed in its environment by
//     the spawner), so running the script by hand, or from a subagent, does nothing.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, ensureDir, nowIso, pidAlive as ioPidAlive, readJson, withLock } from './io.mjs';
import { loadLocks } from './locks.mjs';
import { pluginRoot, workspace } from './paths.mjs';
import { loadState } from './state.mjs';

export const ACTIVE_STATES = ['queued', 'running'];
/** A batch with no pid for this long never got its worker started (the parent died between the write and the spawn). */
const SPAWN_GRACE_MS = 60000;
const ID_RE = /^SB-\d{4,}\.json$/;
/** Environment variable that carries the batch token to the worker. */
export const TOKEN_ENV = 'AIEOS_SETTLE_TOKEN';

export const batchDir = (root) => `${workspace(root).dot}/settle`;
export const batchFile = (root, id) => `${batchDir(root)}/${id}.json`;
export const batchLog = (root, id) => `${batchDir(root)}/${id}.log`;

export function readBatch(root, id) {
  try {
    return readJson(batchFile(root, id), null);
  } catch {
    return null;
  }
}

/** Batch ids in the workspace, oldest first. */
export function listBatchIds(root) {
  let names;
  try {
    names = fs.readdirSync(batchDir(root));
  } catch {
    return [];
  }
  return names.filter((n) => ID_RE.test(n)).map((n) => n.slice(0, -5)).sort();
}

/** Is a worker process alive? An invalid or missing pid is not. EPERM (someone else's process) counts as alive. */
export function pidAlive(pid) {
  return Number.isInteger(pid) && pid > 0 && ioPidAlive(pid);
}

/** Read-modify-write one batch file under its own lock. Returns the batch after mutate, or null when it is missing. */
export function mutateBatch(root, id, mutate) {
  const file = batchFile(root, id);
  if (!fs.existsSync(file)) return null;
  return withLock(`${file}.lock`, () => {
    const batch = readJson(file, null);
    if (!batch) return null;
    mutate(batch);
    atomicWriteJson(file, batch);
    return batch;
  });
}

const currentWorkflow = (root) => {
  try {
    return loadState(root).workflow_id || null;
  } catch {
    return null;
  }
};

/** True when the workflow that queued the batch is no longer the live one. */
export function workflowChanged(root, batch) {
  return Boolean(batch?.workflow_id) && currentWorkflow(root) !== batch.workflow_id;
}

/** Why an active batch is dead (worker gone, never started, or its workflow ended), or null. */
export function deadReason(root, batch) {
  if (!batch || !ACTIVE_STATES.includes(batch.status)) return null;
  if (workflowChanged(root, batch)) return 'workflow changed';
  if (batch.pid == null) return Date.now() - Date.parse(batch.created_at) > SPAWN_GRACE_MS ? 'worker did not start' : null;
  return pidAlive(batch.pid) ? null : 'worker died';
}

function fail(root, id, error) {
  return mutateBatch(root, id, (b) => {
    if (!ACTIVE_STATES.includes(b.status)) return;
    Object.assign(b, { status: 'failed', ok: false, error, finished_at: nowIso() });
  });
}

/** Mark an active batch whose worker is gone as failed. Returns the (possibly updated) batch. */
function reapIfDead(root, batch) {
  const reason = deadReason(root, batch);
  return reason ? fail(root, batch.id, reason) : batch;
}

/** The running (queued or running) async settle batch of this workspace, or null. Dead workers are marked failed. */
export function activeBatch(root) {
  for (const id of listBatchIds(root).reverse()) {
    const batch = reapIfDead(root, readBatch(root, id));
    if (batch && ACTIVE_STATES.includes(batch.status)) return batch;
  }
  return null;
}

/** Active batches whose worker is gone, without changing them (for `aieos doctor`): [{ id, status, pid, reason }]. */
export function deadBatches(root) {
  const dead = [];
  for (const id of listBatchIds(root)) {
    const batch = readBatch(root, id);
    const reason = deadReason(root, batch);
    if (reason) dead.push({ id, status: batch.status, pid: batch.pid ?? null, reason });
  }
  return dead;
}

/** Mark every dead batch failed (`aieos doctor --repair`). Returns the ids repaired. */
export function repairDeadBatches(root) {
  return deadBatches(root).filter((d) => fail(root, d.id, d.reason)).map((d) => d.id);
}

/**
 * Stop every active batch and mark it failed (used before the workspace is archived or reset). The worker also
 * stops by itself when it sees the workflow change; this only makes it prompt. Returns the ids stopped.
 */
export function stopActiveBatches(root, reason = 'stopped') {
  const stopped = [];
  for (const id of listBatchIds(root)) {
    const batch = readBatch(root, id);
    if (!batch || !ACTIVE_STATES.includes(batch.status)) continue;
    fail(root, id, reason);
    if (pidAlive(batch.pid) && batch.pid !== process.pid) {
      try { process.kill(batch.pid); } catch { /* already gone */ }
    }
    stopped.push(id);
  }
  return stopped;
}

function nextBatchId(root) {
  const nums = listBatchIds(root).map((id) => Number(id.slice(3)));
  return `SB-${String(Math.max(0, ...nums) + 1).padStart(4, '0')}`;
}

/**
 * Start the detached worker for a batch. Returns its pid, or null when it did not start. It is a plain Node process
 * (the same executable as this one) in its own process group (POSIX) or detached console (Windows, hidden window),
 * with no stdin and its output in the batch log, so it outlives the command that started it.
 */
export function spawnWorker(root, id, token) {
  const script = path.join(pluginRoot(), 'scripts', 'cmd', 'settle-worker.mjs');
  const logFd = fs.openSync(batchLog(root, id), 'a');
  try {
    const child = spawn(process.execPath, [script, id, '--root', root], {
      cwd: root,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      env: { ...process.env, [TOKEN_ENV]: token },
    });
    child.on('error', () => {});
    child.unref();
    return child.pid ?? null;
  } catch {
    return null;
  } finally {
    fs.closeSync(logFd);
  }
}

/** The response of `tasks settle` in async mode. */
const started = (batch, { joined = false, late = [] } = {}) => ({
  batch: batch.id,
  status: 'running',
  tasks: [...batch.tasks],
  joined_existing: joined,
  late_tasks: late,
});

/**
 * Queue the given REPORTED task ids as one batch. If a batch is already queued or running, its task list grows
 * with the new ids (`late_tasks` lists the ids that arrived after its checks started, which need another settle).
 */
export function submitBatch(root, taskIds) {
  ensureDir(batchDir(root));
  return withLock(`${batchDir(root)}/batches.lock`, () => {
    const active = activeBatch(root);
    if (active) {
      let late = [];
      const after = mutateBatch(root, active.id, (b) => {
        const fresh = taskIds.filter((t) => !b.tasks.includes(t));
        if (b.status === 'queued') {
          b.tasks.push(...fresh);
          b.last_join_at = nowIso();
        } else {
          b.late_tasks = [...new Set([...(b.late_tasks || []), ...fresh])];
          late = fresh;
        }
      });
      return started(after, { joined: true, late });
    }
    const id = nextBatchId(root);
    const token = crypto.randomBytes(16).toString('hex');
    const batch = {
      id,
      workflow_id: currentWorkflow(root),
      status: 'queued',
      token,
      created_at: nowIso(),
      last_join_at: null,
      started_at: null,
      finished_at: null,
      tasks: [...new Set(taskIds)],
      pid: null,
      error: null,
      ok: null,
      settled: [],
      needs_attention: [],
      skipped: [],
      review_required: [],
      checks: { full: [], scoped: [], results: [] },
    };
    atomicWriteJson(batchFile(root, id), batch);
    const pid = spawnWorker(root, id, token);
    const after = mutateBatch(root, id, (b) => {
      if (pid) {
        b.pid = pid;
        return;
      }
      b.status = 'failed';
      b.error = 'worker did not start';
      b.ok = false;
      b.finished_at = nowIso();
    });
    return started(after);
  });
}

/** The time the worker's debounce runs from: the last join, or the creation of the batch. */
export function quietSince(batch) {
  return Date.parse(batch.last_join_at || batch.created_at);
}

/** Whether any task lock is held right now (the worker waits for a quiet period only while one is). */
export function locksHeld(root) {
  return (loadLocks(root).locks || []).length > 0;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait until the batch is done or failed (or the timeout passes). Returns { batch, timed_out }; a batch whose worker
 * died is marked failed on the way.
 */
export async function waitBatch(root, id, { timeoutMs = 900000, pollMs = 500 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const batch = reapIfDead(root, readBatch(root, id));
    if (!batch) return { batch: null, timed_out: false };
    if (!ACTIVE_STATES.includes(batch.status)) return { batch, timed_out: false };
    if (Date.now() >= end) return { batch, timed_out: true };
    await sleep(pollMs);
  }
}
