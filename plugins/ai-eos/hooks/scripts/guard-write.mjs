// PreToolUse(Write|Edit|NotebookEdit): protected files, plan-approval gate, task file
// ownership, read-only agent confinement, P2 sensitive paths, plan-definition and off-plan rules.
// Paths are canonicalized first. The decision logic is shared with `aieos guard explain --write`.
import fs from 'node:fs';
import { autopilotStatus } from '../../scripts/lib/autopilot.mjs';
import { applyAutopilot, applyConfigGate, guardContext, logGuardPrompt } from '../../scripts/lib/guardctx.mjs';
import { absFromInput, hookRoot, preToolDecision, runGuard } from '../../scripts/lib/hookio.mjs';
import { relToRoot } from '../../scripts/lib/paths.mjs';
import { actorOf, writeDecision } from '../../scripts/lib/policy.mjs';
import { manifestChangeTouchesDependencies } from '../../scripts/lib/policy/paths.mjs';

/** For a package.json Edit/Write: does the change touch a dependency section? null when unknown (not a manifest change). */
function manifestTouchesDependencies(input, ti, abs, rel) {
  if (!rel || !/(^|\/)package\.json$/.test(rel)) return null;
  try {
    const before = fs.readFileSync(abs, 'utf8');
    let after;
    if (input.tool_name === 'Edit' && typeof ti.old_string === 'string' && typeof ti.new_string === 'string') {
      if (!before.includes(ti.old_string)) return null;
      after = ti.replace_all ? before.split(ti.old_string).join(ti.new_string) : before.replace(ti.old_string, () => ti.new_string);
    } else if (input.tool_name === 'Write' && typeof ti.content === 'string') after = ti.content;
    else return null;
    return manifestChangeTouchesDependencies(before, after);
  } catch {
    return null;
  }
}

runGuard('guard-write', async (input) => {
  const ti = input.tool_input;
  const file = ti.file_path || ti.notebook_path;
  if (!file) return;
  const root = hookRoot(input);
  const { abs, unc } = absFromInput(input, file, root);
  const rel = unc ? null : relToRoot(abs, root);
  const actor = actorOf(input.agent_type, input.agent_id);
  const context = guardContext(root, { actor, toolName: input.tool_name });
  let checked = context.writeCheck(rel, abs, unc);
  // A package.json change that leaves the dependency sections alone is no P2 dependency change: decide again with that fact.
  if (checked?.decision === 'ask' && checked.tag === 'p2' && !unc && manifestTouchesDependencies(input, ti, abs, rel) === false) {
    const planFiles = context.planActive ? (context.tasks || []).flatMap((x) => x.files_owned || []) : [];
    checked = writeDecision({
      rel, abs, actor, hasWorkspace: context.ws, config: context.config, workflowState: context.workflowState,
      planApprovalValid: context.planCovered, locks: context.locks, reservations: context.reservations, planFiles, ownedFiles: (context.tasks || []).flatMap((x) => x.files_owned || []),
      autoAllow: context.autoAllow, allowMode: context.allowMode, unc, edit: { touchesDependencies: false },
    });
  }
  // Plan first: under a valid autopilot policy a source edit before any plan is a plain deny, never parked.
  if (checked?.decision === 'ask' && checked.plan_first) {
    let valid = false;
    try { valid = Boolean(autopilotStatus(root)?.valid); } catch { /* policy unreadable: keep the ask */ }
    if (valid) checked = { decision: 'deny', reason: `${rel ?? abs}: plan first. The workflow has no approved plan yet, so source edits are paused; finish analysis and planning (tasks own the files), then implement.`, autopilot: 'plan_first' };
  }
  // Autopilot (valid approved policy only): allow inside the envelope, keep never-list asks, park the rest.
  const target = rel ?? abs;
  const routed = applyAutopilot(root, checked, { context, actor, toolName: input.tool_name || 'Write', key: `write:${target}`, subject: target, rel });
  // An invalid ai-eos.config.json: a write that would pass (allow or no opinion) asks instead.
  const d = applyConfigGate(routed ? { ...routed, reason: routed.reason ?? '' } : { decision: null, reason: '' }, context);
  if (!d.decision) return;
  logGuardPrompt(root, { result: d, tool: input.tool_name || 'Write', command: target, actor });
  // guards.concerns = "classifier" applies to shell commands only: auto mode approves in-directory
  // edits without classifier review, so an edit decision is always given as is.
  preToolDecision(d.decision, `AI-EOS guard: ${d.reason}`);
}, (ti) => {
  // A path that is not a string, or holds a NUL byte, names no file the guard can check.
  for (const key of ['file_path', 'notebook_path']) {
    const v = ti[key];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.includes('\0'))) return `tool_input.${key} is not a plain path`;
  }
  return null;
});
