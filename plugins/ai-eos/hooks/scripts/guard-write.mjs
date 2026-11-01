// PreToolUse(Write|Edit|NotebookEdit): protected files, plan-approval gate, task file
// ownership, read-only agent confinement, P2 sensitive paths, plan-definition and off-plan rules.
// Paths are canonicalized first. The decision logic is shared with `aieos guard explain --write`.
import { applyConcernPolicy, guardContext } from '../../scripts/lib/guardctx.mjs';
import { absFromInput, emit, hookRoot, preToolDecision, runHook } from '../../scripts/lib/hookio.mjs';
import { relToRoot } from '../../scripts/lib/paths.mjs';
import { actorOf } from '../../scripts/lib/policy.mjs';

runHook('guard-write', async (input) => {
  const ti = input.tool_input || {};
  const file = ti.file_path || ti.notebook_path;
  if (!file) return;
  const root = hookRoot(input);
  const { abs, unc } = absFromInput(input, file, root);
  const rel = unc ? null : relToRoot(abs, root);
  const actor = actorOf(input.agent_type, input.agent_id);
  const context = guardContext(root, { actor, toolName: input.tool_name });
  const d = context.writeCheck(rel, abs, unc);
  if (!d.decision) return;
  const result = applyConcernPolicy({ decision: d.decision, reasons: [d.reason], tags: [d.tag || 'other'] }, { config: context.config, permissionMode: input.permission_mode });
  if (result.deferredToClassifier) {
    emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `AI-EOS guard note (left to the auto-mode classifier): ${d.reason}` } });
    return;
  }
  preToolDecision(d.decision, `AI-EOS guard: ${d.reason}`);
});
