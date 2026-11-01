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
      `New workflow ${result.new_workflow_id} is DRAFT. Next: /ai-eos:analyze <request>.`,
    ].join('\n'),
    { ok: true, ...result },
  );
  return 0;
}
