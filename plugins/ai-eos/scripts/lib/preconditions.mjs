// Approval preconditions and the approval action itself, plus automatic invalidation
// when an approved artifact changes.
import { addApproval, approvalStatus, recordAttempt } from './approvals.mjs';
import { loadConfig } from './config.mjs';
import { evaluateGate } from './gate.mjs';
import { writeSection } from './markers.mjs';
import { workspace } from './paths.mjs';
import { planCheck } from './plan.mjs';
import { loadState, setReleaseStatus, setWorkflowState } from './state.mjs';

const EXECUTING = ['READY', 'IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING', 'COMPLETED'];

export function planApprovalPrecondition(root) {
  const state = loadState(root);
  if (state.state !== 'AWAITING_APPROVAL') {
    return { ok: false, reason: `Workflow is ${state.state}; a plan can be approved only in AWAITING_APPROVAL (run /ai-eos:plan first)` };
  }
  const { config } = loadConfig(root);
  const check = planCheck(root, config);
  if (!check.ok) return { ok: false, reason: `Plan check fails: ${check.errors.slice(0, 3).join('; ')}` };
  return { ok: true, reason: 'Plan is valid and awaiting approval' };
}

export function releaseApprovalPrecondition(root) {
  const state = loadState(root);
  if (!['AWAITING_APPROVAL', 'PREPARED'].includes(state.release.status)) {
    return { ok: false, reason: `Release is ${state.release.status}; run /ai-eos:release (prepare) first` };
  }
  const gate = evaluateGate(root, { forRelease: true });
  if (!gate.ok) return { ok: false, reason: `Release gate fails: ${gate.unmet.slice(0, 3).join('; ')}` };
  return { ok: true, reason: 'Release is prepared and all gates pass' };
}

export function renderApprovalSection(root, type) {
  const s = approvalStatus(root, type);
  const file = workspace(root).md(type === 'plan' ? 'plan.md' : 'release-notes.md');
  const lines = s.approval
    ? [
      `- Status: **${s.valid ? 'APPROVED' : 'APPROVAL INVALID'}**`,
      `- Record: ${s.approval.id} by ${s.approval.approver} at ${s.approval.approved_at} (${s.approval.source})`,
      `- Approved artifact SHA-256: \`${s.approval.artifact_sha256}\``,
      s.valid ? '' : `- Reason: ${s.reason}. Type \`/ai-eos:${type} approve\` again after reviewing the changes.`,
    ]
    : [`- Status: **NOT APPROVED**. Review it, then type \`/ai-eos:${type} approve\` yourself.`];
  writeSection(file, 'approval', lines.filter(Boolean).join('\n'));
}

/** Perform an approval after checking preconditions. Called only by the UserPromptExpansion hook. */
export function approve(root, type, { source, sessionId = null }) {
  const pre = type === 'plan' ? planApprovalPrecondition(root) : releaseApprovalPrecondition(root);
  if (!pre.ok) {
    recordAttempt(root, type, false, pre.reason);
    return { ok: false, reason: pre.reason };
  }
  const state = loadState(root);
  const record = addApproval(root, type, { source, sessionId, version: type === 'release' ? state.release.version : null });
  const actor = 'hook:approval';
  if (type === 'plan') {
    setWorkflowState(root, 'READY', { actor, reason: `Plan approved (${record.id})` });
  } else {
    setReleaseStatus(root, 'APPROVED');
  }
  renderApprovalSection(root, type);
  return { ok: true, reason: `Approved (${record.id})`, record };
}

/**
 * Autopilot: record a plan approval with source "autopilot" for a plan inside the approved envelope and
 * move to READY. Hash-bound to the plan exactly like a human approval (an edit voids it), and it names the
 * policy approval it relied on. Callers (`plan check --submit`) must have checked autopilotStatus().valid
 * and evaluatePlan().inside; this re-checks the plan preconditions.
 */
export function autoApprovePlan(root, policyApproval, { reasons = [] } = {}) {
  if (!policyApproval?.id) return { ok: false, reason: 'No valid autopilot policy approval' };
  const pre = planApprovalPrecondition(root);
  if (!pre.ok) {
    recordAttempt(root, 'plan', false, pre.reason);
    return { ok: false, reason: pre.reason };
  }
  const record = addApproval(root, 'plan', {
    source: 'autopilot', approver: 'autopilot', policyId: policyApproval.id,
    note: `Inside the autopilot envelope approved by ${policyApproval.approver} (${policyApproval.id})${reasons.length ? `; ${reasons.join('; ')}` : ''}`,
  });
  // AWAITING_APPROVAL->READY is reserved to recorded approvals: a human one (hook:approval) or this autopilot one.
  setWorkflowState(root, 'READY', { actor: 'autopilot', reason: `Plan auto-approved by autopilot (${record.id} under policy ${policyApproval.id})` });
  renderApprovalSection(root, 'plan');
  return { ok: true, reason: `Auto-approved (${record.id})`, record };
}

/**
 * If an approved plan/release changed, move back to awaiting approval. Returns a list of
 * human-readable changes made (empty when nothing changed).
 */
export function syncApprovalState(root) {
  const changes = [];
  const state = loadState(root);
  if (!state) return changes;
  const { config } = loadConfig(root);
  if (config.require_plan_approval && EXECUTING.includes(state.state)) {
    const s = approvalStatus(root, 'plan');
    if (!s.valid) {
      setWorkflowState(root, 'AWAITING_APPROVAL', { actor: 'engine:approval', reason: s.reason });
      renderApprovalSection(root, 'plan');
      changes.push(`Plan approval invalid (${s.reason}); workflow moved to AWAITING_APPROVAL`);
    }
  }
  if (['APPROVED'].includes(state.release.status)) {
    const r = approvalStatus(root, 'release');
    if (!r.valid) {
      setReleaseStatus(root, 'AWAITING_APPROVAL');
      renderApprovalSection(root, 'release');
      changes.push(`Release approval invalid (${r.reason}); release moved to AWAITING_APPROVAL`);
    }
  }
  return changes;
}
