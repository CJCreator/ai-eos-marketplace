import { renderTrace } from '../lib/trace.mjs';

export async function run({ root, out }) {
  const trace = renderTrace(root);
  const lines = [
    ...Object.entries(trace.verdicts).map(([id, v]) => `${id}: ${v}`),
    ...(trace.gaps.length ? ['Gaps:', ...trace.gaps.map((g) => `  - ${g}`)] : []),
  ];
  out.print(lines.join('\n') || 'No requirements recorded.', trace);
  return 0;
}
