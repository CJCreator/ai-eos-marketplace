// SubagentStart: record that an AI-EOS agent began running, for the concurrency report
// (`aieos report timing`). Observer only: it never blocks, prints nothing and exits 0 fast.
// Input (Claude Code SubagentStart): { cwd, hook_event_name: 'SubagentStart', agent_id, agent_type, ... }.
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
    appendEvent(root, 'agent', { action: 'start', agent_type: agentType, agent_id: input.agent_id || null });
  } catch { /* observer only: never fail the dispatch */ }
});
