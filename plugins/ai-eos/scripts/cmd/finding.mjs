import { UsageError } from '../lib/errors.mjs';
import { addFinding, loadFindings, renderFindings, resolveFinding } from '../lib/findings.mjs';

const list = (v) => (v && v !== true ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : []);

export async function run({ root, args, flags, out }) {
  const [sub = 'list', id] = args;
  if (sub === 'list') {
    const { findings } = loadFindings(root);
    renderFindings(root);
    out.print(findings.map((f) => `${f.id} [${f.severity}/${f.status}] ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}`).join('\n') || 'No findings.', { findings });
    return 0;
  }
  if (sub === 'add') {
    const f = addFinding(root, {
      severity: flags.severity, title: flags.title === true ? '' : flags.title, source: flags.source, file: flags.file,
      line: flags.line, requirement_ids: list(flags.req), task_ids: list(flags.task), recommendation: flags.recommendation,
    });
    out.print(`Added ${f.id} [${f.severity}] ${f.title}`, { finding: f });
    return 0;
  }
  if (sub === 'resolve') {
    if (!id) throw new UsageError('Usage: aieos finding resolve <F-NNN> --note <text> [--evidence EV-NNNN]');
    const f = resolveFinding(root, id, { note: flags.note === true ? '' : flags.note, evidence: flags.evidence });
    out.print(`Resolved ${f.id}`, { finding: f });
    return 0;
  }
  throw new UsageError('Usage: aieos finding list | add --severity <s> --title <t> [--file --line --req --task --recommendation] | resolve <F> --note <n> [--evidence EV-NNNN]');
}
