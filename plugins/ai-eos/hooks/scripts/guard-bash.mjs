// PreToolUse(Bash|PowerShell): destructive/secret/deploy/P2 command guard, read-only agent
// enforcement, shell-write ownership checks, and agent->task binding for `aieos claim`.
// The evaluation itself lives in scripts/lib/guardctx.mjs, shared with `aieos guard explain`.
import { applyConcernPolicy, explainCommand } from '../../scripts/lib/guardctx.mjs';
import { emit, hookRoot, preToolDecision, runHook } from '../../scripts/lib/hookio.mjs';
import { bindAgent } from '../../scripts/lib/locks.mjs';
import { actorOf } from '../../scripts/lib/policy.mjs';

runHook('guard-bash', async (input) => {
  const command = input.tool_input?.command;
  if (typeof command !== 'string' || !command.trim()) return;
  const root = hookRoot(input);
  const actor = actorOf(input.agent_type, input.agent_id);
  const evaluated = explainCommand(root, command, { actor, toolName: input.tool_name });
  const { context } = evaluated;

  if (evaluated.claim && evaluated.decision !== 'deny' && actor.kind === 'aieos-impl') {
    if (!context.ws) return preToolDecision('deny', 'AI-EOS guard: no AI-EOS workspace in this project; nothing to claim.');
    const bound = bindAgent(root, evaluated.claim, actor.agentId, actor.agentType);
    if (!bound.ok) return preToolDecision('deny', `AI-EOS guard: claim refused: ${bound.reason}`);
  }
  const result = applyConcernPolicy(evaluated, { config: context.config, permissionMode: input.permission_mode });
  if (result.deferredToClassifier) {
    // guards.concerns = "classifier" in auto mode: no decision, so Claude Code's classifier reviews
    // the call; the guard's reason reaches the model as context.
    emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `AI-EOS guard note (left to the auto-mode classifier): ${result.reasons.join(' ')}` } });
    return;
  }
  if (result.decision === 'deny' || result.decision === 'ask') {
    return preToolDecision(result.decision, `AI-EOS guard: ${result.reasons.join(' ')}`);
  }
  if (result.decision === 'allow') return preToolDecision('allow', `AI-EOS guard: ${result.reasons.join(' ')}`);
  return undefined;
});
