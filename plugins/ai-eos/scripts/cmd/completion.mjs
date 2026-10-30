import { evaluateGate } from '../lib/gate.mjs';
import { writeSection } from '../lib/markers.mjs';
import { workspace } from '../lib/paths.mjs';
import { buildStatus, renderStatus } from '../lib/status.mjs';
import { renderTrace } from '../lib/trace.mjs';

export async function run({ root, out }) {
  const status = buildStatus(root);
  const trace = renderTrace(root);
  const gate = evaluateGate(root);
  const complete = status.state === 'COMPLETED' && gate.ok;
  const body = [
    `Generated ${new Date().toISOString()}`,
    '',
    `**Overall: ${complete ? 'COMPLETED: all gates pass with fresh evidence' : 'NOT COMPLETE'}**`,
    '',
    '```text',
    renderStatus(status),
    '```',
    '',
    '**Requirement verdicts:**',
    ...Object.entries(trace.verdicts).map(([id, v]) => `- ${id}: ${v}`),
    ...(gate.unmet.length ? ['', '**Unresolved (blocking completion):**', ...gate.unmet.map((u) => `- ${u}`)] : []),
    ...(trace.gaps.length ? ['', '**Traceability gaps:**', ...trace.gaps.map((g) => `- ${g}`)] : []),
    ...(gate.notes.length ? ['', '**Notes:**', ...gate.notes.map((n) => `- ${n}`)] : []),
  ].join('\n');
  writeSection(workspace(root).md('progress.md'), 'completion', body);
  out.print(body, { complete, status, gate, trace: { verdicts: trace.verdicts, gaps: trace.gaps } });
  return complete ? 0 : 1;
}
