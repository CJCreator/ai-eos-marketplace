// Notification(permission_prompt): log each permission prompt the developer had to answer, so
// `aieos report timing` shows how often the workflow stopped for a person. Never blocks.
// A prompt the AI-EOS guard asked for is already in prompts.jsonl (source 'guard', with its command and
// tag); its Notification line is skipped, so one ask is one row (`aieos report prompts` pairs older logs).
import fs from 'node:fs';
import { hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { updateJson } from '../../scripts/lib/io.mjs';
import { hasWorkspace, workspace } from '../../scripts/lib/paths.mjs';
import { redact } from '../../scripts/lib/secrets.mjs';
import { appendEvent, summarize } from '../../scripts/lib/events.mjs';
import { guardPairId, pairsWithGuard } from '../../scripts/lib/timing.mjs';

const TAIL_BYTES = 64 * 1024;
// Claims are kept for a week, not just the pairing window: `report prompts` reads them to know which guard asks were
// paired (their Notification lines were never logged), so an older claim still stops a later prompt from being dropped.
const CLAIM_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const CLAIM_MAX = 5000;

/** Tool name from "Claude needs your permission to use Bash" style messages, else null. */
function toolOf(message) {
  const m = /permission to use ([A-Za-z0-9_:.-]+)/.exec(message);
  return m ? m[1] : null;
}

/** The last lines of prompts.jsonl, parsed (enough for the pairing window). */
function recentLines(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (size > len) lines.shift(); // a partial first line
    return lines.filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* closed */ }
    }
  }
}

/**
 * Is this prompt one the guard already logged? Pairs it with the nearest recent guard ask of the same tool
 * (and actor) that no earlier Notification claimed. Claims are kept in prompts-paired.json, so two asks give
 * two skips and an unrelated prompt right after an ask is still logged.
 */
function claimGuardAsk(dot, entry, tool) {
  const now = Date.parse(entry.at);
  const candidates = recentLines(`${dot}/prompts.jsonl`)
    .filter((g) => pairsWithGuard(g, entry, { tool }) && Date.parse(g.at) <= now + 1000)
    .sort((a, b) => Math.abs(Date.parse(a.at) - now) - Math.abs(Date.parse(b.at) - now));
  if (!candidates.length) return false;
  return updateJson(`${dot}/prompts-paired.json`, { paired: [] }, (data) => {
    const kept = (Array.isArray(data.paired) ? data.paired : []).filter((p) => now - Date.parse(p.claimed_at) <= CLAIM_KEEP_MS);
    const ids = new Set(kept.map((p) => p.id));
    const hit = candidates.find((g) => !ids.has(guardPairId(g)));
    if (hit) kept.push({ id: guardPairId(hit), claimed_at: entry.at });
    data.paired = kept.slice(-CLAIM_MAX);
    return Boolean(hit);
  });
}

runHook('notification', async (input) => {
  const root = hookRoot(input);
  if (!hasWorkspace(root)) return;
  const dot = workspace(root).dot;
  const entry = {
    at: new Date().toISOString(),
    source: 'notification',
    type: input.notification_type || null,
    message: redact(String(input.message || '')).slice(0, 300),
    agent_type: input.agent_type || null,
    session_id: input.session_id || null,
  };
  const tool = toolOf(entry.message);
  let duplicate = false;
  try {
    duplicate = Boolean(tool) && claimGuardAsk(dot, entry, tool);
  } catch { /* pairing is best effort: log the prompt */ }
  if (!duplicate) fs.appendFileSync(`${dot}/prompts.jsonl`, `${JSON.stringify(entry)}\n`);
  try {
    // Live view observer: a failure here never changes the hook's result.
    appendEvent(root, 'prompt', {
      tool,
      summary: summarize(entry.message, 120),
      agent_type: entry.agent_type,
      agent_id: input.agent_id || null,
    });
  } catch { /* observer only */ }
});
