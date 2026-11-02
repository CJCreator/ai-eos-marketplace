// `aieos archive`: close out the current workflow and prepare the workspace for the next feature.
import { archiveWorkflow } from '../lib/archive.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { loadLocks } from '../lib/locks.mjs';
import { loadState } from '../lib/state.mjs';

export async function run({ root, args, flags, out }) {
  if (args.length && args[0] !== 'now') throw new UsageError('Usage: aieos archive [--force] [--reason <text>]');
  const state = loadState(root);
  const locks = loadLocks(root).locks;
  if (locks.length) throw new RuleError(`Cannot archive while tasks are locked (${locks.map((l) => l.task_id).join(', ')}); wait for their reports or release the locks first`);
  if (['PREPARED', 'AWAITING_APPROVAL', 'APPROVED'].includes(state.release?.status) && !flags.force) {
    throw new RuleError(`A release is in flight (${state.release.status}${state.release.version ? ` ${state.release.version}` : ''}). Deploy and validate it, or archive with --force --reason "<why>"`);
  }
  if (state.state !== 'COMPLETED' && !flags.force) {
    throw new RuleError(`The workflow is ${state.state}, not COMPLETED. Archiving an unfinished workflow is the developer's decision: re-run with --force --reason "<why>"`);
  }
  if (flags.force && (!flags.reason || flags.reason === true)) throw new UsageError('--force requires --reason <text>');
  const result = archiveWorkflow(root, { reason: flags.reason && flags.reason !== true ? String(flags.reason) : '' });
  out.print(
    [
      `Archived workflow ${result.workflow_id} (${result.final_state}) to ${result.archive_dir}/`,
      `Requirements marked implemented: ${result.implemented.join(', ') || 'none'}`,
      `Kept for the next feature: ${result.kept.join(', ')} and ai-eos.config.json (checks included)`,
      `Reset: ${result.reset.join(', ')}`,
      result.worktree
        ? `Worktree ${result.worktree.name}: live workspace restored to base ${String(result.worktree.base).slice(0, 12)}. Commit, merge ${result.worktree.branch}, then \`aieos worktree remove ${result.worktree.name}\` from the main checkout.`
        : `New workflow ${result.new_workflow_id} is DRAFT. Next: /ai-eos:analyze <request>.`,
    ].join('\n'),
    { ok: true, ...result },
  );
  return 0;
}
