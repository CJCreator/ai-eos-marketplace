import { writeCheckpoint } from '../lib/checkpoint.mjs';

export async function run({ root, out }) {
  const { file } = writeCheckpoint(root, { trigger: 'manual' });
  out.print(`Checkpoint written: ${file}`, { ok: true, file });
  return 0;
}
