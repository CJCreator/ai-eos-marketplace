import { RuleError, UsageError } from '../lib/errors.mjs';
import { concurrentMessage } from '../lib/checks.mjs';
import { addNote, loadRecovery, openRecovery, reconcileRecovery, renderRecovery, runCheckWithRecovery } from '../lib/recovery.mjs';

export async function run({ root, args, flags, out }) {
  const [sub = 'list', recId] = args;
  if (sub === 'list') {
    try { reconcileRecovery(root); } catch { /* listing never fails on a state mismatch */ }
    const { items } = loadRecovery(root);
    renderRecovery(root);
    out.print(
      items.map((i) => `${i.id} ${i.status} ${i.check_id} [${i.category}] attempts ${i.attempts.length}/${i.max_attempts} tasks ${i.task_ids.join(',') || '—'}`).join('\n') || 'No recovery items.',
      { items },
    );
    return 0;
  }
  if (sub === 'open') {
    if (!flags.check || flags.check === true) throw new UsageError('Usage: aieos recovery open --check <CHK> [--category build|test|lint|type|security|integration|environment|flaky|other] [--note <text>]');
    const { item, created } = openRecovery(root, { checkId: flags.check, category: flags.category || 'other', note: flags.note === true ? '' : flags.note });
    out.print(`${created ? 'Opened' : 'Already open:'} ${item.id} for ${item.check_id} (attempts ${item.attempts.length}/${item.max_attempts}). Responsible: ${item.agents.join(', ') || 'orchestrator'}`, { item, created });
    return 0;
  }
  if (sub === 'note') {
    if (!recId) throw new UsageError('Usage: aieos recovery note <REC> --root-cause <text> --correction <text>');
    const item = addNote(root, recId, { rootCause: flags['root-cause'], correction: flags.correction });
    out.print(`Noted analysis on ${item.id}`, { item });
    return 0;
  }
  if (sub === 'attempt') {
    if (!recId) throw new UsageError('Usage: aieos recovery attempt <REC>');
    const item = loadRecovery(root).items.find((i) => i.id === recId);
    if (!item) throw new RuleError(`Unknown recovery item ${recId}`);
    if (item.status !== 'OPEN') {
      // A BLOCKED item whose workflow never reached BLOCKED (a crash between the two writes): finish the escalation.
      if (item.status === 'BLOCKED') { try { reconcileRecovery(root); } catch { /* reported below */ } }
      throw new RuleError(`${recId} is ${item.status}`);
    }
    const { evidence, recovery } = runCheckWithRecovery(root, item.check_id);
    const note = evidence.concurrent ? ` — ${concurrentMessage(evidence)}` : '';
    out.print(`${recovery.id} attempt ${recovery.attempts.length}/${recovery.max_attempts}: ${evidence.verdict}${evidence.concurrent ? ' (concurrent)' : ''} (${evidence.evidence_id}) → ${recovery.status}${note}`, { evidence, recovery, concurrent: Boolean(evidence.concurrent) });
    return evidence.verdict === 'PASS' ? 0 : 1;
  }
  throw new UsageError('Usage: aieos recovery list | open --check <CHK> | note <REC> | attempt <REC>');
}
