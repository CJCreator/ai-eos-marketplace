// Append-only event log of a workflow: engineering/.ai-eos/events.jsonl, one JSON object per line.
// Written by the engine and the hooks whenever something happens (state and task transitions,
// dispatches, reports, locks, checks, recovery, prompts, tool activity, progress). Read by the live
// view inside Claude Code, `aieos events`, `aieos report timing` and the archive's run report.
//
// Event shape: { ts: ISO-8601, seq: number, type: string, ...fields }. Types and their fields:
//   state     { from, to, actor, reason }
//   task      { task_id, from, to, actor, reason }
//   dispatch  { task_id, agent, subagent_type, model, wave, rank, critical, scheduling, description, relaunch }  (relaunch: true when the task already held a lock whose agent is gone and `tasks dispatch` hands it out again)
//   report    { task_id, agent_id, agent_type, status, valid, transition, superseded }
//   lock      { task_id, action: 'acquired'|'bound'|'released'|'stale'|'orphaned'|'zombie'|'speculative'|'confirmed', agent_id }  ('orphaned': freed by `aieos resume --apply`; 'zombie': the lock of a REPORTED/VERIFIED/FAILED/BLOCKED task dropped by `lock sweep` or a dispatch; 'speculative'/'confirmed': a speculative start cancelled / confirmed)
//   agent     { action: 'start'|'stop', agent_type, agent_id, task_id, session_id }  (AI-EOS subagent began/ended; SubagentStart/SubagentStop hooks; task_id on stop only, when known; session_id on start only: the parent Claude Code session)
//   reservation { id, action: 'reserved'|'bound'|'released'|'orphaned'|'expired', agent_type, agent_id }  (ad-hoc IDs, lib/adhoc.mjs)
//   stall     { state, locks }  (the Stop hook let a turn end while agents were still running: lock task_ids; lib/actionable.mjs)
//   resume    { session_id, released, reservations, tasks_ready }  (`aieos resume --apply` freed what a dead session left: lock task_ids, reservation ids, tasks set back to READY)
//   check     { check_id, verdict, evidence_id, reused, duration_ms, recovery_id, attempt, concurrent, concurrent_tasks }
//   recovery  { id, check_id, action: 'opened'|'attempt'|'resolved'|'blocked'|'reopened'|'note', attempts, max_attempts }
//   prompt    { tool, summary, agent_type, agent_id }        (a permission prompt the person must answer)
//   tool      { tool, agent_type, agent_id, task_id, summary } (a file written or command run; redacted)
//   progress  { percent, phase }
//   archive   { workflow_id, archive_dir, final_state }
//   review    { task_ids, reviewer, reason }                 (incremental review recorded by `aieos review mark`; reason e.g. 'skipped-low-risk')
//   usage     { scope: 'workflow'|'agent'|'task'|'phase', id, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd, model }
//   held_by_model     { tasks: [{ task_id, model, cap, adhoc? }], scheduling }   (ready work that waited because its model family was at its cap)
//   blocked_by_overlap { tasks: [{ task_id, conflicts_with }], scheduling }      (ready work that waited because its files_owned overlapped a running task)
//   spilled   { tasks: [{ task_id, from, to, cap }], scheduling }                 (work dispatched on a cheaper family because its own was full)
//   partial_work { task_id, reason, note }                                         (a task ended unfinished and left changed files; `note` names them and the `aieos task revert` hint; reason e.g. 'lock released', 'task set BLOCKED', 'report rejected')
//   revert    { task_id, action: 'revert'|'undo', restored, deleted, refused, snapshot_id }  (`aieos task revert`)
//   speculative { task_id, action: 'cancelled'|'confirmed', dep, lost_ms, saved_ms, restored, deleted, refused }  (speculative starts, lib/speculative.mjs)
//   integration { action: 'unattributed-write', task_id, agent_id, files, suspects }  (tree changes no report or hook record explains, lib/integration.mjs)
//   inbox_open { id, kind, summary, blocks }  /  inbox_answer { id, kind, option, by, grant_id }  /  grant_used { grant_id, from_item, category, scope, uses, key }  (decision inbox, lib/inbox.mjs)
//   unblock   { item, tasks }                                                      (an answered inbox item moved its BLOCKED tasks back to READY, lib/inbox.mjs)
//   settle    { settled, needs_attention, skipped, checks, review_required, batch, mode }                       (`aieos tasks settle`: counts and task ids of one batch verification)
//   clock     { action: 'started'|'parked', budget_minutes, attempt, reason }     (`aieos review clock`: the final review and verification window, lib/verifyclock.mjs)
// dispatch and the lock `acquired` event also carry `model` (the family the task actually runs on) and `spilled_from`.
//
// Rotation: a log over 5 MB moves to the next free events.<n>.jsonl (events.1.jsonl is the oldest) and seq restarts in the
// fresh events.jsonl. At most MAX_ROTATED rotated logs are kept. `readEvents(root, { all: true })` reads them all, oldest first.
import fs from 'node:fs';
import { nowIso, withLock } from './io.mjs';
import { workspace } from './paths.mjs';

export const EVENTS_FILE = 'events.jsonl';
const ROTATE_BYTES = 5 * 1024 * 1024;
const MAX_ROTATED = 10;
const SUMMARY_MAX = 160;

/** The rotated logs of this workspace, oldest first (events.1.jsonl, events.2.jsonl, …). */
export function rotatedEventFiles(root) {
  const dot = workspace(root).dot;
  let names;
  try { names = fs.readdirSync(dot); } catch { return []; }
  return names.map((n) => /^events\.(\d+)\.jsonl$/.exec(n)).filter(Boolean)
    .sort((a, b) => Number(a[1]) - Number(b[1])).map((m) => `${dot}/${m[0]}`);
}

/** Move the full log to the next free events.<n>.jsonl and drop the oldest beyond MAX_ROTATED. Never overwrites. */
function rotate(root, file) {
  const dot = workspace(root).dot;
  const existing = rotatedEventFiles(root);
  const last = existing.length ? Number(/events\.(\d+)\.jsonl$/.exec(existing[existing.length - 1])[1]) : 0;
  fs.renameSync(file, `${dot}/events.${last + 1}.jsonl`);
  for (const old of [...existing].slice(0, Math.max(0, existing.length + 1 - MAX_ROTATED))) {
    try { fs.rmSync(old, { force: true }); } catch { /* best effort */ }
  }
}

export function eventsPath(root) {
  return `${workspace(root).dot}/${EVENTS_FILE}`;
}

/** Cut a human summary to one short redacted line. Callers redact secrets before passing text here. */
export function summarize(text, max = SUMMARY_MAX) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * Append one event. Never throws: the log is an observer, and a failure to write it must not stop
 * the engine or a hook. Returns the event written, or null when the workspace does not exist.
 */
export function appendEvent(root, type, fields = {}) {
  const ws = workspace(root);
  if (!fs.existsSync(ws.dot)) return null;
  const file = eventsPath(root);
  try {
    return withLock(`${file}.lock`, () => {
      let seq = 1;
      try {
        const st = fs.statSync(file);
        if (st.size > ROTATE_BYTES) {
          rotate(root, file);
        } else if (st.size > 0) {
          seq = lastSeq(file) + 1;
        }
      } catch { /* no file yet */ }
      const event = { ts: nowIso(), seq, type, ...fields };
      fs.appendFileSync(file, `${JSON.stringify(event)}\n`);
      return event;
    }, { timeoutMs: 2000, staleMs: 5000 });
  } catch {
    return null;
  }
}

function lastSeq(file) {
  // Read the tail only: the last line holds the last sequence number.
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 4096);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const n = JSON.parse(lines[i]).seq;
        if (Number.isFinite(n)) return n;
      } catch { /* partial line */ }
    }
    return 0;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read events. `since` skips sequence numbers up to and including it; `types` filters; `last`
 * keeps the newest N. Corrupt lines are skipped. `all: true` also reads the rotated logs, oldest first
 * (for whole-run analysis such as `aieos report timing`; seq restarts per file, so use `since` without it).
 */
export function readEvents(root, { since = 0, types = null, last = null, all = false } = {}) {
  const current = eventsPath(root);
  const files = [...(all ? rotatedEventFiles(root) : []), ...(fs.existsSync(current) ? [current] : [])];
  const want = types ? new Set(types) : null;
  const out = [];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== 'object' || typeof e.type !== 'string') continue;
      if (since && e.seq <= since) continue;
      if (want && !want.has(e.type)) continue;
      out.push(e);
    }
  }
  return last ? out.slice(-last) : out;
}
