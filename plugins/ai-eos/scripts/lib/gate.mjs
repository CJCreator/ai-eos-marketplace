// Completion and release gates: the only path to COMPLETED.
import { approvalStatus } from './approvals.mjs';
import { buildCatalog, evidenceProblem, freshness, isHumanWaiver, latestForIntegration, listEvidence } from './checks.mjs';
import { loadConfig } from './config.mjs';
import { openBlockers, loadFindings } from './findings.mjs';
import { evaluateIntegration, integrationUnmet, orchestratorEditsMode } from './integration.mjs';
import { readText } from './io.mjs';
import { workspace } from './paths.mjs';
import { planCheck } from './plan.mjs';
import { unresolved } from './recovery.mjs';
import { loadState, setWorkflowState, taskState } from './state.mjs';

/** Evaluate every completion condition. Returns { ok, unmet[], notes[], state }. */
export function evaluateGate(root, { forRelease = false } = {}) {
  const unmet = [];
  const notes = [];
  const { config, errors: configErrors } = loadConfig(root);
  if (configErrors.length) unmet.push(`ai-eos.config.json invalid: ${configErrors[0]}`);
  const state = loadState(root);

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
      unmet.push(`${c.check_id} latest verdict is ${e.verdict} (${e.evidence_id})`);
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
