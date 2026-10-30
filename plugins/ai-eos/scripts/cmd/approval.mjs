import { approvalStatus, loadApprovals } from '../lib/approvals.mjs';
import { UsageError } from '../lib/errors.mjs';
import { syncApprovalState } from '../lib/preconditions.mjs';
import { loadState } from '../lib/state.mjs';

export async function run({ root, args, out }) {
  const [sub = 'status', type] = args;
  if (sub !== 'status') throw new UsageError('Usage: aieos approval status [plan|release]');
  syncApprovalState(root);
  const types = type ? [type] : ['plan', 'release'];
  const { last_attempt: last } = loadApprovals(root);
  const state = loadState(root);
  const statuses = types.map((t) => approvalStatus(root, t));
  const lines = [
    `Workflow ${state.state} · release ${state.release.status}`,
    ...statuses.map((s) => `${s.type}: ${s.valid ? 'APPROVED (valid)' : s.approved ? 'APPROVAL INVALID' : 'NOT APPROVED'}: ${s.reason}`),
  ];
  if (last) lines.push(`Last approval attempt (${last.type}, ${last.at}): ${last.ok ? 'recorded' : 'REFUSED'}: ${last.reason}`);
  out.print(lines.join('\n'), { state: state.state, release: state.release, statuses, last_attempt: last });
  return 0;
}
