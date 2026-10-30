import { initWorkspace } from '../lib/init.mjs';

export async function run({ root, out }) {
  const result = initWorkspace(root);
  const lines = [
    `AI-EOS workspace ready at ${result.root}/engineering`,
    result.created.length ? `Created: ${result.created.join(', ')}` : 'Created: nothing (all files already existed)',
    result.kept.length ? `Kept existing: ${result.kept.join(', ')}` : '',
  ].filter(Boolean);
  out.print(lines.join('\n'), { ok: true, ...result });
  return 0;
}
