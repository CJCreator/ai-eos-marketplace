// Completion and release gates: the only path to COMPLETED.
import { activeBatch } from './settle-batch.mjs';
import { approvalStatus } from './approvals.mjs';
import { buildCatalog, freshness, latestForIntegration, listEvidence } from './checks.mjs';
import { loadConfig, reviewRequired } from './config.mjs';
import { openBlockers, loadFindings } from './findings.mjs';
import { readText } from './io.mjs';
import { workspace } from './paths.mjs';
import { planCheck } from './plan.mjs';
import { reviewStatus } from './review.mjs';
import { unresolved } from './recovery.mjs';
import { loadState, setWorkflowState, taskState } from './state.mjs';

/** Evaluate every completion condition. Returns { ok, unmet[], notes[], state }. */
export function evaluateGate(root, { forRelease = false } = {}) {
  const unmet = [];
  const notes = [];
  const { config, errors: configErrors } = loadConfig(root);
  if (configErrors.length) unmet.push(`ai-eos.config.json invalid: ${configErrors[0]}`);
  const state = loadState(root);

  // 1.12.0: an async settle batch that is still running has not verified its tasks yet.
  const batch = activeBatch(root);
  if (batch) unmet.push(`${batch.id} is ${batch.status} (tasks ${(batch.tasks || []).join(', ')}); wait for it (aieos tasks settle --wait)`);
  const plan = planCheck(root, config);
  if (!plan.ok) unmet.push(`Plan check fails: ${plan.errors.slice(0, 3).join('; ')}`);
  if (config.require_plan_approval) {
    const approval = approvalStatus(root, 'plan');
    if (!approval.valid) unmet.push(`Plan approval: ${approval.reason}`);
  }
  for (const t of plan.plan?.tasks || []) {
    const s = taskState(state, t.task_id);
    if (s !== 'VERIFIED') unmet.push(`${t.task_id} is ${s}, not VERIFIED`);
  }
  // Review-required tasks (P2, critical, or review_required) need a code-review record that matches their current
  // files: a skipped-low-risk record does not count here. `final` lists every verified task still without one.
  const reviewNeeded = (plan.plan?.tasks || []).filter((t) => reviewRequired(t, config, state.tasks?.[t.task_id]));
  if (reviewNeeded.length) {
    const ids = new Set(reviewNeeded.map((t) => t.task_id));
    const pending = reviewStatus(root, { kind: 'code', final: true }).pending.filter((p) => ids.has(p.task_id));
    for (const p of pending) unmet.push(`${p.task_id} needs a code review before the gate passes (${p.reason}); run \`aieos review pending --stage final\``);
  }

  // Integration never accepts scoped (`check run --files`) evidence: the latest full run counts per check.
  const latest = latestForIntegration(listEvidence(root));
  const catalog = buildCatalog(root);
  const ctx = {};
  // Fresh: the full fingerprint matches, or (impact) the check's paths fingerprint does. Records without a
  // fingerprint (recorded verdicts) are not judged on freshness.
  const fresh = (e) => !e.tree_fingerprint || Boolean(freshness(root, catalog.get(e.check_id), e, ctx));
  for (const c of catalog.values()) {
    if (!c.mandatory) continue;
    const e = latest.get(c.check_id);
    if (!e) unmet.push(`${c.check_id} (${c.name}) has never run`);
    else if (e.verdict !== 'PASS') unmet.push(`${c.check_id} latest verdict is ${e.verdict} (${e.evidence_id})`);
    else if (!fresh(e)) unmet.push(`${c.check_id} PASS ${e.evidence_id} is stale: code changed after it ran; re-run it`);
  }
  // Known failures (a baseline accepted them): a note, not an unmet item, as long as the check still PASSES.
  const known = [...latest.values()].filter((e) => e.verdict === 'PASS' && e.baseline === true);
  if (known.length) {
    const count = known.reduce((n, e) => n + (e.known_failures?.length || 0), 0);
    notes.push(`${count} known failure(s) accepted by baseline: ${known.map((e) => `${e.check_id} (${e.evidence_id})`).join(', ')}`);
  }
  for (const category of config.mandatory_categories) {
    const satisfied = [...latest.values()].some(
      (e) => e.category === category && ((e.verdict === 'PASS' && fresh(e)) || e.verdict === 'NOT APPLICABLE'),
    );
    if (!satisfied) {
      unmet.push(`Mandatory category "${category}" has no fresh PASS or recorded NOT APPLICABLE check`);
    }
  }

  for (const item of unresolved(root)) {
    unmet.push(`${item.id} (${item.check_id}) is ${item.status}`);
  }
  for (const f of openBlockers(root)) unmet.push(`Blocker finding ${f.id} is open: ${f.title}`);
  const majors = loadFindings(root).findings.filter((f) => f.severity === 'major' && f.status === 'open');
  if (majors.length) notes.push(`${majors.length} open major finding(s): ${majors.map((f) => f.id).join(', ')}`);

  if (forRelease) {
    if (state.state !== 'COMPLETED') unmet.push(`Workflow is ${state.state}; a release requires COMPLETED`);
    if (readText(workspace(root).md('release-notes.md'), null) === null) unmet.push('engineering/release-notes.md is missing');
  }
  return { ok: unmet.length === 0, unmet, notes, state: state.state };
}

/** Mark the workflow COMPLETED only when the gate passes. */
export function completeIfPassing(root) {
  const result = evaluateGate(root);
  if (result.ok && result.state !== 'COMPLETED') {
    setWorkflowState(root, 'COMPLETED', { actor: 'engine:gate', reason: 'All completion gates passed' });
    result.state = 'COMPLETED';
  }
  return result;
}
