import { RuleError, UsageError } from '../lib/errors.mjs';
import { loadLocks } from '../lib/locks.mjs';

// The binding itself is performed by the PreToolUse hook, which sees the calling
// agent's agent_id. This command only confirms it and prints the agent's ownership.
export async function run({ root, args, out }) {
  const [taskId] = args;
  if (!taskId) throw new UsageError('Usage: aieos claim <TASK>');
  const lock = loadLocks(root).locks.find((l) => l.task_id === taskId);
  if (!lock) throw new RuleError(`${taskId} is not locked for execution; ask the orchestrator to run \`aieos lock acquire ${taskId}\``);
  if (!lock.agent_id) {
    throw new RuleError(`${taskId} is not bound to an agent. \`claim\` must be run by the assigned ${lock.agent_type} subagent (the AI-EOS hook binds the calling agent).`);
  }
  out.print(
    `✓ ${taskId} claimed by ${lock.agent_type} (${lock.agent_id}).\nYou may modify only:\n${lock.files_owned.map((g) => `  - ${g}`).join('\n')}`,
    { ok: true, lock },
  );
  return 0;
}
