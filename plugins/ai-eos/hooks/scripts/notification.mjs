// Notification(permission_prompt): log each permission prompt the developer had to answer, so
// `aieos report timing` shows how often the workflow stopped for a person. Never blocks.
import fs from 'node:fs';
import { hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace, workspace } from '../../scripts/lib/paths.mjs';
import { redact } from '../../scripts/lib/secrets.mjs';
import { appendEvent, summarize } from '../../scripts/lib/events.mjs';

/** Tool name from "Claude needs your permission to use Bash" style messages, else null. */
function toolOf(message) {
  const m = /permission to use ([A-Za-z0-9_:.-]+)/.exec(message);
  return m ? m[1] : null;
}

runHook('notification', async (input) => {
  const root = hookRoot(input);
  if (!hasWorkspace(root)) return;
  const entry = {
    at: new Date().toISOString(),
    type: input.notification_type || null,
    message: redact(String(input.message || '')).slice(0, 300),
    agent_type: input.agent_type || null,
    session_id: input.session_id || null,
  };
  fs.appendFileSync(`${workspace(root).dot}/prompts.jsonl`, `${JSON.stringify(entry)}\n`);
  try {
    // Live view observer: a failure here never changes the hook's result.
    appendEvent(root, 'prompt', {
      tool: toolOf(entry.message),
      summary: summarize(entry.message, 120),
      agent_type: entry.agent_type,
      agent_id: input.agent_id || null,
    });
  } catch { /* observer only */ }
});
