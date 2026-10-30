// Traceability: Requirement -> Task -> Agent -> Implementation -> Test -> Evidence -> Verdict.
import { buildCatalog, latestByCheck, listEvidence } from './checks.mjs';
import { readJson } from './io.mjs';
import { table, writeSection } from './markers.mjs';
import { workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';
import { INACTIVE_STATUSES, loadRequirements } from './requirements.mjs';
import { loadState, taskState } from './state.mjs';

export function loadReport(root, taskId) {
  return readJson(`${workspace(root).reports}/${taskId}.json`, null);
}

export function buildTrace(root) {
  const { requirements } = loadRequirements(root);
  const { plan } = loadPlan(root);
  const state = loadState(root);
  const catalog = buildCatalog(root);
  const latest = latestByCheck(listEvidence(root));
  const rows = [];
  const gaps = [];
  const verdicts = {};

  for (const req of requirements) {
    if (INACTIVE_STATUSES.has(req.status)) {
      verdicts[req.id] = req.status.toUpperCase();
      rows.push({ requirement: req.id, title: req.title, task: null, verdict: verdicts[req.id] });
      continue;
    }
    const tasks = (plan?.tasks || []).filter((t) => t.requirement_ids.includes(req.id));
    const checks = [...catalog.values()].filter((c) => c.requirement_ids.includes(req.id));
    const results = checks.map((c) => latest.get(c.check_id));
    let verdict;
    if (!tasks.length) {
      verdict = 'GAP: no task';
      gaps.push(`${req.id} has no task`);
    } else if (!checks.length) {
      verdict = 'GAP: no test';
      gaps.push(`${req.id} has no linked check`);
    } else if (results.some((e) => e?.verdict === 'FAIL')) {
      verdict = 'FAILING';
    } else if (results.some((e) => e?.verdict === 'BLOCKED')) {
      verdict = 'BLOCKED';
    } else if (
      tasks.every((t) => taskState(state, t.task_id) === 'VERIFIED') &&
      results.every((e) => e && (e.verdict === 'PASS' || e.verdict === 'NOT APPLICABLE'))
    ) {
      verdict = 'VERIFIED';
    } else {
      verdict = 'IN PROGRESS';
    }
    verdicts[req.id] = verdict;
    for (const t of tasks.length ? tasks : [null]) {
      const report = t ? loadReport(root, t.task_id) : null;
      const taskChecks = t ? checks.filter((c) => c.task_ids.includes(t.task_id) || c.sources.includes('config')) : checks;
      rows.push({
        requirement: req.id,
        title: req.title,
        task: t?.task_id || null,
        agent: report?.agent || t?.agent || null,
        task_state: t ? taskState(state, t.task_id) : null,
        files: report ? [...report.files_created, ...report.files_modified] : [],
        checks: taskChecks.map((c) => c.check_id),
        evidence: taskChecks.map((c) => {
          const e = latest.get(c.check_id);
          return e ? `${e.evidence_id}:${e.verdict}` : `${c.check_id}:NOT RUN`;
        }),
        verdict,
      });
    }
  }
  for (const t of plan?.tasks || []) {
    if (!t.validation?.length) gaps.push(`${t.task_id} has no validation checks (waiver: ${t.validation_waiver || 'none'})`);
  }
  return { rows, gaps, verdicts };
}

export function renderTrace(root) {
  const trace = buildTrace(root);
  const body = trace.rows.length
    ? table(
      ['Requirement', 'Task', 'Agent', 'Task state', 'Implementation', 'Tests', 'Evidence', 'Verdict'],
      trace.rows.map((r) => [
        `${r.requirement} — ${r.title}`, r.task, r.agent, r.task_state, (r.files || []).slice(0, 6).join(', '),
        (r.checks || []).join(', '), (r.evidence || []).join(', '), r.verdict,
      ]),
    ) + (trace.gaps.length ? `\n\n**Gaps:**\n${trace.gaps.map((g) => `- ${g}`).join('\n')}` : '')
    : '_No requirements recorded yet._';
  writeSection(workspace(root).md('progress.md'), 'traceability', body);
  return trace;
}
