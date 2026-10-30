import fs from 'node:fs';
import { UsageError } from '../lib/errors.mjs';
import { extractReport, validateReport } from '../lib/reports.mjs';

export async function run({ args, flags, out }) {
  const [sub, file] = args;
  if (sub !== 'validate' || !file) throw new UsageError('Usage: aieos report validate <file.json|file.md|-> [--agent-type ai-eos:<agent>]');
  const text = file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8');
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    const extracted = extractReport(text);
    if (!extracted.report) {
      out.print(`✗ ${extracted.error}`, { ok: false, errors: [extracted.error] });
      return 1;
    }
    report = extracted.report;
  }
  delete report._captured;
  const errors = validateReport(report, flags['agent-type']);
  out.print(errors.length ? `✗ Invalid report:\n- ${errors.join('\n- ')}` : `✓ Valid report for ${report.task_id}`, { ok: !errors.length, errors });
  return errors.length ? 1 : 0;
}
