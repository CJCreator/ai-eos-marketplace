// SubagentStart: record that an AI-EOS agent began running, for the concurrency report
// (`aieos report timing`). Observer only: it never blocks, prints nothing and exits 0 fast.
// Input (Claude Code SubagentStart): { cwd, session_id, hook_event_name: 'SubagentStart', agent_id, agent_type, ... }.
// The event carries the parent session_id: `aieos resume` uses it to tell agents of a dead session
// (whose locks are orphaned) from agents of the current one.
import { hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace } from '../../scripts/lib/paths.mjs';
import { PLUGIN_PREFIX } from '../../scripts/lib/plan.mjs';
import { appendEvent } from '../../scripts/lib/events.mjs';

runHook('subagent-start', async (input) => {
  const agentType = typeof input.agent_type === 'string' ? input.agent_type : '';
  if (!agentType.startsWith(PLUGIN_PREFIX)) return;
  try {
    const root = hookRoot(input);
    if (!hasWorkspace(root)) return;
    appendEvent(root, 'agent', { action: 'start', agent_type: agentType, agent_id: input.agent_id || null, session_id: typeof input.session_id === 'string' && input.session_id ? input.session_id : null });
  } catch { /* observer only: never fail the dispatch */ }
});
