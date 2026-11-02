// Append-only event log of a workflow: engineering/.ai-eos/events.jsonl, one JSON object per line.
// Written by the engine and the hooks whenever something happens (state and task transitions,
// dispatches, reports, locks, checks, recovery, prompts, tool activity, progress). Read by the live
// view inside Claude Code, `aieos events`, `aieos report timing` and the archive's run report.
//
// Event shape: { ts: ISO-8601, seq: number, type: string, ...fields }. Types and their fields:
//   state     { from, to, actor, reason }
//   task      { task_id, from, to, actor, reason }
//   dispatch  { task_id, agent, subagent_type, model, wave, rank, critical, scheduling, description }
//   report    { task_id, agent_id, agent_type, status, valid, transition, superseded }
//   lock      { task_id, action: 'acquired'|'bound'|'released'|'stale'|'orphaned', agent_id }  ('orphaned': freed by `aieos resume --apply`)
//   agent     { action: 'start'|'stop', agent_type, agent_id, task_id, session_id }  (AI-EOS subagent began/ended; SubagentStart/SubagentStop hooks; task_id on stop only, when known; session_id on start only: the parent Claude Code session)
//   reservation { id, action: 'reserved'|'bound'|'released'|'orphaned', agent_type, agent_id }  (ad-hoc IDs, lib/adhoc.mjs)
//   resume    { session_id, released, reservations, tasks_ready }  (`aieos resume --apply` freed what a dead session left: lock task_ids, reservation ids, tasks set back to READY)
//   check     { check_id, verdict, evidence_id, reused, duration_ms, recovery_id, attempt, concurrent, concurrent_tasks }
//   recovery  { id, check_id, action: 'opened'|'attempt'|'resolved'|'blocked'|'reopened'|'note', attempts, max_attempts }
//   prompt    { tool, summary, agent_type, agent_id }        (a permission prompt the person must answer)
//   tool      { tool, agent_type, agent_id, task_id, summary } (a file written or command run; redacted)
//   progress  { percent, phase }
//   archive   { workflow_id, archive_dir, final_state }
//   review    { task_ids, reviewer }                         (incremental review recorded by `aieos review mark`)
//   usage     { scope: 'workflow'|'agent'|'task'|'phase', id, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd, model }
import fs from 'node:fs';
import { nowIso, withLock } from './io.mjs';
import { workspace } from './paths.mjs';

export const EVENTS_FILE = 'events.jsonl';
const ROTATE_BYTES = 5 * 1024 * 1024;
const SUMMARY_MAX = 160;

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
          fs.renameSync(file, `${ws.dot}/events.1.jsonl`);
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
 * keeps the newest N. Corrupt lines are skipped.
 */
export function readEvents(root, { since = 0, types = null, last = null } = {}) {
  const file = eventsPath(root);
  if (!fs.existsSync(file)) return [];
  const want = types ? new Set(types) : null;
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object' || typeof e.type !== 'string') continue;
    if (since && e.seq <= since) continue;
    if (want && !want.has(e.type)) continue;
    out.push(e);
  }
  return last ? out.slice(-last) : out;
}
