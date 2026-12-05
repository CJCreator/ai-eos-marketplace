// Completion and release gates: the only path to COMPLETED.
import { approvalStatus } from './approvals.mjs';
import { buildCatalog, evidenceProblem, freshness, isHumanWaiver, latestForIntegration, listEvidence, onlyKnownFailures } from './checks.mjs';
import { loadConfig, reviewRequired } from './config.mjs';
import { openBlockers, loadFindings } from './findings.mjs';
import { openItems } from './inbox.mjs';
import { evaluateIntegration, integrationUnmet, orchestratorEditsMode } from './integration.mjs';
import { readText } from './io.mjs';
import { workspace } from './paths.mjs';
import { planCheck } from './plan.mjs';
import { unresolved } from './recovery.mjs';
import { reviewStatus } from './review.mjs';
import { activeBatch } from './settle-batch.mjs';
import { loadState, setWorkflowState, taskState } from './state.mjs';

/**
 * Mandatory categories that no registered check covers and that carry no developer waiver. The gate can never pass
 * while one is left, and only the developer's typed `/ai-eos:decide waive <category> <reason>` clears it, so setup
 * and /ai-eos:go name them before any work starts instead of the run discovering them at the gate.
 */
export function uncoveredMandatory(root) {
  const { config } = loadConfig(root);
  const covered = new Set([...buildCatalog(root).values()].filter((c) => c.mandatory).map((c) => c.category));
  const waived = new Set(listEvidence(root).filter((e) => isHumanWaiver(e)).map((e) => e.category));
  return (config.mandatory_categories || []).filter((c) => !covered.has(c) && !waived.has(c))
    .map((category) => ({ category, decide: `/ai-eos:decide waive ${category} <reason>` }));
}

/** Evaluate every completion condition. Returns { ok, unmet[], notes[], state }. */
export function evaluateGate(root, { forRelease = false } = {}) {
  const unmet = [];
  const notes = [];
  const { config, errors: configErrors } = loadConfig(root);
  if (configErrors.length) unmet.push(`ai-eos.config.json invalid: ${configErrors[0]}`);
  const state = loadState(root);

  // An async settle batch that is still queued or running has not verified its tasks yet.
  const batch = activeBatch(root);
  if (batch) unmet.push(`Settle batch ${batch.id} is ${batch.status} (tasks ${(batch.tasks || []).join(', ')}); wait for it (aieos tasks settle --wait)`);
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
  // files: a skipped-low-risk record does not count. `final` lists every VERIFIED task still without a current one.
  const reviewNeeded = (plan.plan?.tasks || []).filter((t) => reviewRequired(t, config, state.tasks?.[t.task_id]));
  if (reviewNeeded.length) {
    const ids = new Set(reviewNeeded.map((t) => t.task_id));
    for (const p of reviewStatus(root, { kind: 'code', final: true }).pending.filter((x) => ids.has(x.task_id))) {
      unmet.push(`${p.task_id} needs a code review before the gate passes (${p.reason}); run \`aieos review pending --stage final\``);
    }
  }

  // Integration never accepts scoped (`check run --files`) evidence: the latest full run counts per check.
  const latest = latestForIntegration(listEvidence(root));
  const catalog = buildCatalog(root);
  // The gate accepts only full-tree freshness: a check's own `paths` (valid for `task done` and `--if-stale`) can
  // never vouch for the rest of the tree here.
  const ctx = { fullOnly: true };
  const fresh = (e) => Boolean(freshness(root, catalog.get(e.check_id), e, ctx));
  // A PASS counts only as genuine evidence (written by `check run`, fingerprinted, log untouched) and fresh.
  const passCounts = (e) => e.verdict === 'PASS' && !evidenceProblem(root, e) && fresh(e);
  for (const c of catalog.values()) {
    if (!c.mandatory) continue;
    const e = latest.get(c.check_id);
    if (!e) {
      unmet.push(`${c.check_id} (${c.name}) has never run`);
    } else if (e.verdict !== 'PASS') {
      // A FAIL that only repeats the failures recorded in the check's baseline is still a FAIL: the developer decides.
      const known = onlyKnownFailures(e) ? `; known failures only (baseline ${e.baseline.evidence_id}): fix them or have the developer waive the category` : '';
      unmet.push(`${c.check_id} latest verdict is ${e.verdict} (${e.evidence_id})${known}`);
    } else {
      const problem = evidenceProblem(root, e);
      if (problem) unmet.push(`${c.check_id} PASS ${e.evidence_id} is not accepted: ${problem}; re-run it`);
      else if (!fresh(e)) unmet.push(`${c.check_id} PASS ${e.evidence_id} is stale: code changed after it ran (the gate needs a whole-tree match, not just the check's paths); re-run it`);
    }
  }
  for (const category of config.mandatory_categories) {
    // NOT APPLICABLE counts only as a developer's waiver (/ai-eos:decide waive); the model's `check record` cannot make one.
    const satisfied = [...latest.values()].some((e) => e.category === category && (passCounts(e) || isHumanWaiver(e)));
    if (!satisfied) {
      unmet.push(`Mandatory category "${category}" has no fresh valid PASS and no developer waiver (\`/ai-eos:decide waive ${category} <reason>\`)`);
    }
  }

  // Integration: every file changed since the workflow began is accounted for (report, hook/check record, generated
  // file or the developer's acceptance), with no ownership violation or conflicting edit.
  const integration = evaluateIntegration(root);
  unmet.push(...integrationUnmet(integration, { orchestratorEdits: orchestratorEditsMode(root) }));
  if (!integration.applicable) notes.push(`Integration not checked: ${integration.reason}`);
  else if (integration.orchestrator_edits.length) notes.push(`${integration.orchestrator_edits.length} file(s) edited only by the orchestrator (review): ${integration.orchestrator_edits.slice(0, 5).join(', ')}`);

  for (const item of unresolved(root)) {
    unmet.push(`${item.id} (${item.check_id}) is ${item.status}`);
  }
  for (const f of openBlockers(root)) unmet.push(`Blocker finding ${f.id} is open: ${f.title}`);
  // Open inbox items: one that holds back a planned task, or a waiver question (it holds the whole plan), is a decision
  // the developer has not made yet, even when the task it names is already VERIFIED. Items that block nothing are notes.
  const planIds = new Set((plan.plan?.tasks || []).map((t) => t.task_id));
  const idle = [];
  for (const it of openItems(root)) {
    const held = (it.blocks || []).filter((t) => planIds.has(t));
    const wholePlan = it.kind === 'question' && it.category === 'waiver';
    if (!held.length && !wholePlan) {
      idle.push(it.id);
      continue;
    }
    const kind = it.category ? `${it.kind}, ${it.category}` : it.kind;
    const answer = (it.options || []).length ? it.options.join('|') : '<answer>';
    unmet.push(`Inbox item ${it.id} (${kind}) is open and holds ${held.length ? held.join(', ') : 'the plan'}: ${it.summary}; the developer answers \`/ai-eos:decide ${it.id} ${answer}\``);
  }
  if (idle.length) notes.push(`${idle.length} open inbox item(s) that block no task: ${idle.join(', ')}`);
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
