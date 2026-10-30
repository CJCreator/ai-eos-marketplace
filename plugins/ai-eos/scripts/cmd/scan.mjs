import { UsageError } from '../lib/errors.mjs';
import { scanTree } from '../lib/secrets.mjs';

export async function run({ root, args, flags, out }) {
  const [sub] = args;
  if (sub !== 'secrets') throw new UsageError('Usage: aieos scan secrets [--fail-on-findings]');
  const { scanned, findings } = scanTree(root);
  const high = findings.filter((f) => f.severity === 'high');
  const lines = [
    `Scanned ${scanned} text file(s): ${findings.length} potential secret(s) (${high.length} high). Values are never printed.`,
    ...findings.map((f) => `  [${f.severity}] ${f.rule} ${f.file}${f.line ? `:${f.line}` : ''} ${f.preview}`),
  ];
  out.print(lines.join('\n'), { scanned, findings });
  return flags['fail-on-findings'] && high.length ? 1 : 0;
}
