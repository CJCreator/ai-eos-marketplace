import { RuleError, UsageError } from '../lib/errors.mjs';
import { loadState, setWorkflowState, WORKFLOW_STATES } from '../lib/state.mjs';
import { buildStatus, renderStatus, writeStatusSection } from '../lib/status.mjs';

export async function run({ root, args, flags, out }) {
  const [sub = 'get', target] = args;
  if (sub === 'get') {
    const status = buildStatus(root);
    writeStatusSection(root, status);
    out.print(renderStatus(status), status);
    return 0;
  }
  if (sub === 'set') {
    if (!target || !WORKFLOW_STATES.includes(target)) {
      throw new UsageError(`Usage: aieos state set <${WORKFLOW_STATES.join('|')}> --reason <text>`);
    }
    if (!flags.reason || flags.reason === true) throw new UsageError('--reason <text> is required');
    const before = loadState(root).state;
    try {
      setWorkflowState(root, target, { actor: 'orchestrator', reason: String(flags.reason) });
    } catch (err) {
      throw new RuleError(err.message);
    }
    out.print(`Workflow state: ${before} -> ${target}`, { ok: true, from: before, to: target });
    return 0;
  }
  throw new UsageError('Usage: aieos state get | aieos state set <STATE> --reason <text>');
}
