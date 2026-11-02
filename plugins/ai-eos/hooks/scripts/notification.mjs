// Notification(permission_prompt): log each permission prompt the developer had to answer, so
// `aieos report timing` shows how often the workflow stopped for a person. Never blocks.
import fs from 'node:fs';
import { hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace, workspace } from '../../scripts/lib/paths.mjs';
import { redact } from '../../scripts/lib/secrets.mjs';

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
});
