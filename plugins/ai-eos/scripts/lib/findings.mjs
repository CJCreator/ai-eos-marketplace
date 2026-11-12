// Review and security findings. Open blockers fail the completion gate.
import { RuleError } from './errors.mjs';
import { exists, nowIso, readJson, updateJson } from './io.mjs';
import { table, writeSection } from './markers.mjs';
import { workspace } from './paths.mjs';
import { redact } from './secrets.mjs';

export const SEVERITIES = ['blocker', 'major', 'minor', 'info'];
const EMPTY = { findings: [] };

export function loadFindings(root) {
  return readJson(workspace(root).findings, structuredClone(EMPTY));
}

export function openBlockers(root) {
  return loadFindings(root).findings.filter((f) => f.severity === 'blocker' && f.status === 'open');
}

export function addFinding(root, input) {
  // Titles and recommendations come from agents and the CLI: never persist a token they quote.
  const f = { ...input, title: input.title == null ? input.title : redact(String(input.title)), recommendation: input.recommendation ? redact(String(input.recommendation)) : input.recommendation, file: input.file ? redact(String(input.file)) : input.file };
  if (!SEVERITIES.includes(f.severity)) throw new RuleError(`--severity must be one of ${SEVERITIES.join(', ')}`);
  if (!f.title || f.title.length < 3) throw new RuleError('--title is required');
  const finding = updateJson(workspace(root).findings, EMPTY, (data) => {
    const record = {
      id: `F-${String(data.findings.length + 1).padStart(3, '0')}`,
      severity: f.severity,
      title: f.title,
      source: f.source || 'review',
      file: f.file || null,
      line: f.line ? Number(f.line) : null,
      requirement_ids: f.requirement_ids || [],
      task_ids: f.task_ids || [],
      recommendation: f.recommendation || null,
      status: 'open',
      created_at: nowIso(),
      resolution: null,
    };
    data.findings.push(record);
    return record;
  });
  renderFindings(root);
  return finding;
}

export function resolveFinding(root, id, { note, evidence }) {
  if (!note || note.length < 5) throw new RuleError('--note <how it was resolved> is required');
  const ws = workspace(root);
  const finding = updateJson(ws.findings, EMPTY, (data) => {
    const f = data.findings.find((x) => x.id === id);
    if (!f) throw new RuleError(`Unknown finding ${id}`);
    if (f.status !== 'open') throw new RuleError(`${id} is already ${f.status}`);
    if (f.severity === 'blocker') {
      if (!evidence) throw new RuleError(`${id} is a blocker: --evidence EV-NNNN with a PASS verdict is required`);
      const ev = readJson(`${ws.evidence}/${evidence}.json`, null);
      if (!ev) throw new RuleError(`Evidence ${evidence} does not exist`);
      if (ev.verdict !== 'PASS') throw new RuleError(`Evidence ${evidence} is ${ev.verdict}, not PASS`);
    } else if (evidence && !exists(`${ws.evidence}/${evidence}.json`)) {
      throw new RuleError(`Evidence ${evidence} does not exist`);
    }
    f.status = 'resolved';
    f.resolution = { at: nowIso(), note, evidence: evidence || null, by: 'orchestrator' };
    return f;
  });
  renderFindings(root);
  return finding;
}

/** Human-only risk acceptance (needed to close a blocker without a fix). */
export function acceptFinding(root, id, reason, approver) {
  const finding = updateJson(workspace(root).findings, EMPTY, (data) => {
    const f = data.findings.find((x) => x.id === id);
    if (!f) throw new RuleError(`Unknown finding ${id}`);
    f.status = 'accepted';
    f.resolution = { at: nowIso(), note: reason, evidence: null, by: `human:${approver}` };
    return f;
  });
  renderFindings(root);
  return finding;
}

export function renderFindings(root) {
  const { findings } = loadFindings(root);
  const rows = findings.map((f) => [
    f.id, f.severity, f.status, f.title, f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '—',
    f.requirement_ids.join(', '), f.source, f.resolution?.note,
  ]);
  writeSection(
    workspace(root).md('review-report.md'),
    'findings',
    rows.length ? table(['ID', 'Severity', 'Status', 'Title', 'Location', 'Requirements', 'Source', 'Resolution'], rows) : '_No findings recorded yet._',
  );
}
