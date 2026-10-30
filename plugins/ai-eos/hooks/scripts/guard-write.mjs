// PreToolUse(Write|Edit|NotebookEdit): protected files, plan-approval gate, task file
// ownership, read-only agent confinement, P2 sensitive paths. Paths are canonicalized first.
import { DEFAULTS, loadConfig } from '../../scripts/lib/config.mjs';
import { absFromInput, hookRoot, preToolDecision, runHook, safeJson } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace, relToRoot, workspace } from '../../scripts/lib/paths.mjs';
import { actorOf, writeDecision } from '../../scripts/lib/policy.mjs';

runHook('guard-write', async (input) => {
  const ti = input.tool_input || {};
  const file = ti.file_path || ti.notebook_path;
  if (!file) return;
  const root = hookRoot(input);
  const { abs, unc } = absFromInput(input, file, root);
  const rel = unc ? null : relToRoot(abs, root);
  const ws = hasWorkspace(root);
  const actor = actorOf(input.agent_type, input.agent_id);

  let config = structuredClone(DEFAULTS);
  let workflowState = null;
  let locks = [];
  let planApprovalValid = false;
  if (ws) {
    const paths = workspace(root);
    config = loadConfig(root).config;
    workflowState = safeJson(paths.state, {}).value?.state ?? null;
    locks = safeJson(paths.locks, { locks: [] }).value?.locks || [];
    if (actor.kind === 'aieos-impl' && rel !== null && !rel.startsWith('engineering/')) {
      // Loaded lazily: hashing the plan is only needed for implementation agents' source edits.
      try {
        const { approvalStatus } = await import('../../scripts/lib/approvals.mjs');
        planApprovalValid = approvalStatus(root, 'plan').valid;
      } catch { planApprovalValid = false; }
    }
  }
  const d = writeDecision({ rel, abs, actor, hasWorkspace: ws, config, workflowState, planApprovalValid, locks, unc });
  if (d.decision) preToolDecision(d.decision, `AI-EOS guard: ${d.reason}`);
});
