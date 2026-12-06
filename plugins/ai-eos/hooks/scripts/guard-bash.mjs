// PreToolUse(Bash|PowerShell): destructive/secret/deploy/P2 command guard, read-only agent
// enforcement, shell-write ownership checks, and agent->task binding for `aieos claim` (a task lock for
// implementation agents, or an ad-hoc reservation in adhoc.json for analysts, planners and reviewers).
// The evaluation itself lives in scripts/lib/guardctx.mjs, shared with `aieos guard explain`.
import { adhocAgentFor, bindReservation, loadReservations } from '../../scripts/lib/adhoc.mjs';
import { applyAutopilot, applyConcernPolicy, applyConfigGate, explainCommand, logGuardPrompt } from '../../scripts/lib/guardctx.mjs';
import { emit, hookRoot, preToolDecision, runGuard } from '../../scripts/lib/hookio.mjs';
import { bindAgent } from '../../scripts/lib/locks.mjs';
import { actorOf } from '../../scripts/lib/policy.mjs';

runGuard('guard-bash', async (input) => {
  const command = input.tool_input.command;
  if (!command.trim()) return;
  const root = hookRoot(input);
  const actor = actorOf(input.agent_type, input.agent_id);
  const evaluated = explainCommand(root, command, { actor, toolName: input.tool_name });
  const { context } = evaluated;

  if (evaluated.claim && evaluated.decision !== 'deny' && (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly')) {
    if (!context.ws) return preToolDecision('deny', 'AI-EOS guard: no AI-EOS workspace in this project; nothing to claim.');
    // A reserved ad-hoc ID binds the reservation; otherwise an implementation agent binds its task lock.
    const reserved = loadReservations(root).some((r) => r.id === evaluated.claim);
    let bound;
    if (reserved || (actor.kind === 'aieos-readonly') || (adhocAgentFor(evaluated.claim) && !context.locks.some((l) => l.task_id === evaluated.claim))) {
      bound = bindReservation(root, evaluated.claim, actor.agentId, actor.agentType);
    } else {
      bound = bindAgent(root, evaluated.claim, actor.agentId, actor.agentType);
    }
    if (!bound.ok) return preToolDecision('deny', `AI-EOS guard: claim refused: ${bound.reason}`);
  }
  // Autopilot (valid approved policy only): asks inside the envelope are allowed, never-list asks stay,
  // any other ask is parked in the inbox and denied. Without a policy this returns `evaluated` unchanged.
  const routed = applyAutopilot(root, evaluated, { context, actor, toolName: input.tool_name || 'Bash', key: `command:${command.trim()}`, subject: `\`${command.trim().slice(0, 160)}\`` });
  // An invalid ai-eos.config.json: nothing but the engine's own commands passes without asking.
  const gated = applyConfigGate(routed, context);
  const result = applyConcernPolicy(gated, { config: context.config, permissionMode: input.permission_mode });
  if (result.deferredToClassifier) {
    // guards.concerns = "classifier" in auto mode: no decision, so Claude Code's classifier reviews
    // the call; the guard's reason reaches the model as context.
    emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `AI-EOS guard note (left to the auto-mode classifier): ${result.reasons.join(' ')}` } });
    return;
  }
  logGuardPrompt(root, { result, tool: input.tool_name || 'Bash', command, actor });
  if (result.decision === 'deny' || result.decision === 'ask') {
    return preToolDecision(result.decision, `AI-EOS guard: ${result.reasons.join(' ')}`);
  }
  if (result.decision === 'allow') return preToolDecision('allow', `AI-EOS guard: ${result.reasons.join(' ')}`);
  return undefined; // no opinion: Claude Code's own permission rules decide
}, (ti) => {
  // A command that is not a string (or a cwd with a NUL byte) is nothing the guard can parse.
  if (typeof ti.command !== 'string') return 'tool_input.command is not a string';
  // A NUL byte: the shell and the guard would read the command differently, so it is UNKNOWN.
  if (ti.command.includes('\0')) return 'tool_input.command contains a NUL byte';
  return null;
});
