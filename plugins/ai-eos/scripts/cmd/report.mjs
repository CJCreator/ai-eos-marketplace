import fs from 'node:fs';
import { UsageError } from '../lib/errors.mjs';
import { extractReport, validateReport } from '../lib/reports.mjs';
import { buildPromptsReport, buildTiming, renderPromptsReport, renderTiming, renderWaits, waitsTiming } from '../lib/timing.mjs';

export async function run({ root, args, flags, out }) {
  const [sub, file] = args;
  if (sub === 'timing') {
    const t = buildTiming(root, undefined, { tokens: Boolean(flags.tokens) });
    if (flags.waits) {
      // `--waits` adds the wait buckets and the five longest waits after the usual report (1.11.0).
      const waits = waitsTiming(root);
      out.print(`${renderTiming(t)}\n\n${renderWaits(waits)}`, { ...t, waits });
      return 0;
    }
    out.print(renderTiming(t), t);
    return 0;
  }
  if (sub === 'prompts') {
    const r = buildPromptsReport(root);
    out.print(renderPromptsReport(r), r);
    return 0;
  }
  if (sub !== 'validate' || !file) throw new UsageError('Usage: aieos report validate <file.json|file.md|-> [--agent-type ai-eos:<agent>] · aieos report timing [--tokens] [--waits] · aieos report prompts');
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
