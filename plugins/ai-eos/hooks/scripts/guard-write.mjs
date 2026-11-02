// PreToolUse(Write|Edit|NotebookEdit): protected files, plan-approval gate, task file
// ownership, read-only agent confinement, P2 sensitive paths, plan-definition and off-plan rules.
// Paths are canonicalized first. The decision logic is shared with `aieos guard explain --write`.
import { applyAutopilot, guardContext, logGuardPrompt } from '../../scripts/lib/guardctx.mjs';
import { absFromInput, hookRoot, preToolDecision, runHook } from '../../scripts/lib/hookio.mjs';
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
  const checked = context.writeCheck(rel, abs, unc);
  // Autopilot (valid approved policy only): allow inside the envelope, keep never-list asks, park the rest.
  const target = rel ?? abs;
  const d = applyAutopilot(root, checked, { context, actor, toolName: input.tool_name || 'Write', key: `write:${target}`, subject: target, rel });
  if (!d.decision) return;
  logGuardPrompt(root, { result: d, tool: input.tool_name || 'Write', command: target, actor });
  // guards.concerns = "classifier" applies to shell commands only: auto mode approves in-directory
  // edits without classifier review, so an edit decision is always given as is.
  preToolDecision(d.decision, `AI-EOS guard: ${d.reason}`);
});
