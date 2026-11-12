// PreToolUse(mcp__.*): MCP tools are outside the Bash/Write/Read guards. Inside a workspace a call that
// references the engine records is denied, a tool that looks mutating is an ask (parked under a valid
// autopilot policy, never allowed by the envelope); read-only tools and projects without a workspace are left alone.
import { createHash } from 'node:crypto';
import * as guardctx from '../../scripts/lib/guardctx.mjs';
import { hookRoot, preToolDecision, runHook } from '../../scripts/lib/hookio.mjs';
import { relToRoot } from '../../scripts/lib/paths.mjs';
import { actorOf, mcpDecision } from '../../scripts/lib/policy.mjs';

const { applyAutopilot, guardContext, logGuardPrompt } = guardctx;

runHook('guard-mcp', async (input) => {
  const toolName = typeof input.tool_name === 'string' ? input.tool_name : '';
  if (!toolName.startsWith('mcp__')) return;
  const root = hookRoot(input);
  const actor = actorOf(input.agent_type, input.agent_id);
  const context = guardContext(root, { actor, toolName });
  if (!context.ws) return;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  let result = mcpDecision({ toolName, toolInput, actor, hasWorkspace: true, config: context.config, relToRoot: (p) => relToRoot(p, root) });
  if (!result) return;
  // Invalid ai-eos.config.json (guardctx.applyConfigGate, when this version has it): a call with no concern still asks.
  if (typeof guardctx.applyConfigGate === 'function') result = guardctx.applyConfigGate(result, context) || result;
  const digest = createHash('sha256').update(JSON.stringify(toolInput) || '').digest('hex');
  const key = `mcp:${toolName}:${digest}`;
  const d = applyAutopilot(root, result, { context, actor, toolName, key, subject: toolName });
  if (!d?.decision) return;
  logGuardPrompt(root, { result: d, tool: toolName, command: toolName, actor });
  preToolDecision(d.decision, `AI-EOS guard: ${(d.reasons || []).join(' ')}`);
});
