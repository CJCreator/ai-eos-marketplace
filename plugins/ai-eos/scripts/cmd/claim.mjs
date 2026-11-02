import { adhocAgentFor, loadReservations } from '../lib/adhoc.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { loadLocks } from '../lib/locks.mjs';

const OWN_DOCUMENT = {
  'repository-analyst': 'engineering/repo-analysis.md',
  'requirement-analyst': 'engineering/requirements.md',
  'architecture-analyst': 'engineering/architecture.md',
};

// What a bound ad-hoc agent may write (Q3). Reviewers write no files: their binding is attribution only.
function adhocWrites(r) {
  if (r.agent === 'task-planner') return [`engineering/.ai-eos/drafts/${r.id}.json`, 'engineering/notes/**'];
  if (['repository-analyst', 'requirement-analyst', 'architecture-analyst'].includes(r.agent) && !r.id.startsWith('ARCHREV-')) {
    // The analyst's own document stays writable (no binding needed for it); the fragment is the bound part.
    // Listing only the fragment made a whole-document analyst believe it could not write its document.
    return [OWN_DOCUMENT[r.agent], `engineering/.ai-eos/analysis/${r.id}.md`, 'engineering/notes/**'];
  }
  return [];
}

// The binding itself is performed by the PreToolUse hook, which sees the calling
// agent's agent_id. This command only confirms it and prints the agent's ownership.
export async function run({ root, args, out }) {
  const [taskId] = args;
  if (!taskId) throw new UsageError('Usage: aieos claim <TASK|ID>');
  const reservation = loadReservations(root).find((r) => r.id === taskId);
  if (reservation) {
    if (!reservation.agent_id) {
      throw new RuleError(`${taskId} is not bound to an agent. \`claim\` must be run by the assigned ${reservation.agent_type} subagent (the AI-EOS hook binds the calling agent).`);
    }
    const writes = adhocWrites(reservation);
    out.print(
      `✓ ${taskId} claimed by ${reservation.agent_type} (${reservation.agent_id}).\n${writes.length
        ? `You may write only:\n${writes.map((g) => `  - ${g}`).join('\n')}`
        : 'You write no files: report your findings in your final message.'}`,
      { ok: true, reservation, writes },
    );
    return 0;
  }
  const lock = loadLocks(root).locks.find((l) => l.task_id === taskId);
  if (!lock) {
    const adhoc = adhocAgentFor(taskId);
    if (adhoc) throw new RuleError(`${taskId} is not reserved; ask the orchestrator to run \`aieos lock reserve ${taskId} --agent ${adhoc}\``);
    throw new RuleError(`${taskId} is not locked for execution; ask the orchestrator to run \`aieos lock acquire ${taskId}\``);
  }
  if (!lock.agent_id) {
    throw new RuleError(`${taskId} is not bound to an agent. \`claim\` must be run by the assigned ${lock.agent_type} subagent (the AI-EOS hook binds the calling agent).`);
  }
  out.print(
    `✓ ${taskId} claimed by ${lock.agent_type} (${lock.agent_id}).\nYou may modify only:\n${lock.files_owned.map((g) => `  - ${g}`).join('\n')}`,
    { ok: true, lock },
  );
  return 0;
}
