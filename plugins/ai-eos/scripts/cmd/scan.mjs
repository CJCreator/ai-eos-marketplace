import { loadConfig } from '../lib/config.mjs';
import { UsageError } from '../lib/errors.mjs';
import { applySecretsBaseline, loadSecretsBaseline, scanTree, secretsBaselinePath, writeSecretsBaseline } from '../lib/secrets.mjs';

export async function run({ root, args, flags, out }) {
  const [sub] = args;
  if (sub !== 'secrets') throw new UsageError('Usage: aieos scan secrets [--baseline] [--fail-on-findings]');
  const { config } = loadConfig(root);
  const { scanned, findings } = scanTree(root, { config });

  // `--baseline` accepts the current findings: later scans report and fail only on findings not in the baseline.
  if (flags.baseline !== undefined && flags.baseline !== false) {
    const recorded = writeSecretsBaseline(root, findings);
    out.print(
      `Recorded ${recorded} accepted finding(s) from ${scanned} text file(s) in ${secretsBaselinePath(root)}. Values are never printed.`,
      { scanned, recorded, baseline: secretsBaselinePath(root), findings },
    );
    return 0;
  }

  const { fresh, known } = applySecretsBaseline(findings, loadSecretsBaseline(root));
  const high = fresh.filter((f) => f.severity === 'high');
  const lines = [
    `Scanned ${scanned} text file(s): ${fresh.length} potential secret(s) (${high.length} high), ${known.length} accepted in the baseline. Values are never printed.`,
    ...fresh.map((f) => `  [${f.severity}] ${f.rule} ${f.file}${f.line ? `:${f.line}` : ''} ${f.preview}`),
  ];
  out.print(lines.join('\n'), { scanned, findings: fresh, known: known.length });
  return flags['fail-on-findings'] && high.length ? 1 : 0;
}
