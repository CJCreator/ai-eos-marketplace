import { completeIfPassing, evaluateGate } from '../lib/gate.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { renderReadiness } from '../lib/release.mjs';
import { loadState } from '../lib/state.mjs';

export async function run({ root, flags, out }) {
  syncApprovalState(root);
  const forRelease = flags.for === 'release';
  let result;
  if (flags.complete && !forRelease) {
    const state = loadState(root);
    if (!['VERIFYING', 'COMPLETED'].includes(state.state)) {
      result = evaluateGate(root);
      result.unmet.unshift(`Workflow is ${state.state}; completion is evaluated from VERIFYING`);
      result.ok = false;
    } else {
      result = completeIfPassing(root);
    }
  } else {
    result = evaluateGate(root, { forRelease });
    if (forRelease) renderReadiness(root, result);
  }
  const lines = [
    `${result.ok ? '✓' : '✗'} ${forRelease ? 'Release' : 'Completion'} gate ${result.ok ? 'PASSES' : 'FAILS'} (workflow ${result.state})`,
    ...result.unmet.map((u) => `  unmet: ${u}`),
    ...result.notes.map((n) => `  note: ${n}`),
  ];
  out.print(lines.join('\n'), result);
  return result.ok ? 0 : 1;
}
