// UserPromptExpansion: human-only AI-EOS actions, performed when the DEVELOPER types them.
// Verified (Spike S-1) that this event fires only for typed slash commands, never for
// model-initiated Skill tool calls, so the model cannot perform these actions itself.
//   /ai-eos:plan approve                      record plan approval (hash-bound)
//   /ai-eos:release approve                   record release approval (hash-bound)
//   /ai-eos:verify reopen REC-NNN <reason>    give a BLOCKED recovery item a new attempt budget
//   /ai-eos:verify unblock <STATE> <reason>   leave BLOCKED/FAILED (RECOVERING|PLANNING|ANALYZING)
//   /ai-eos:review accept F-NNN <reason>      accept a finding as a known risk
import { gitUserName } from '../../scripts/lib/approvals.mjs';
import { acceptFinding } from '../../scripts/lib/findings.mjs';
import { emit, hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace } from '../../scripts/lib/paths.mjs';
import { approve } from '../../scripts/lib/preconditions.mjs';
import { reopen } from '../../scripts/lib/recovery.mjs';
import { loadState, setTaskState, setWorkflowState } from '../../scripts/lib/state.mjs';

function perform(root, command, verb, rest, sessionId) {
  const reason = rest.slice(1).join(' ').trim();
  const who = gitUserName(root);
  if ((command === 'ai-eos:plan' || command === 'ai-eos:release') && verb === 'approve') {
    const type = command === 'ai-eos:plan' ? 'plan' : 'release';
    const result = approve(root, type, { source: 'UserPromptExpansion', sessionId });
    return result.ok
      ? `✅ AI-EOS ${type} approved: ${result.record.id} by ${result.record.approver} (sha256 ${result.record.artifact_sha256.slice(0, 12)})`
      : `⚠️ AI-EOS ${type} approval refused: ${result.reason}`;
  }
  if (command === 'ai-eos:verify' && verb === 'reopen') {
    if (!/^REC-\d{3,}$/.test(rest[0] || '') || reason.length < 5) return '⚠️ Usage: /ai-eos:verify reopen REC-NNN <reason (at least 5 characters)>';
    const item = reopen(root, rest[0], `${who}: ${reason}`);
    return `✅ ${item.id} reopened by ${who} with an attempt budget of ${item.max_attempts}.`;
  }
  if (command === 'ai-eos:verify' && verb === 'unblock') {
    const to = (rest[0] || '').toUpperCase();
    if (!['RECOVERING', 'PLANNING', 'ANALYZING'].includes(to) || reason.length < 5) {
      return '⚠️ Usage: /ai-eos:verify unblock RECOVERING|PLANNING|ANALYZING <reason (at least 5 characters)>';
    }
    const current = loadState(root).state;
    if (!['BLOCKED', 'FAILED'].includes(current)) return `⚠️ AI-EOS unblock refused: the workflow is ${current}, not BLOCKED or FAILED.`;
    setWorkflowState(root, to, { actor: 'human', reason: `${who}: ${reason}` });
    const state = loadState(root);
    const freed = [];
    for (const [taskId, t] of Object.entries(state.tasks || {})) {
      if (t.state === 'BLOCKED') {
        try { setTaskState(root, taskId, 'READY', { actor: 'human', reason: `unblocked to ${to}` }); freed.push(taskId); } catch { /* ignore */ }
      }
    }
    return `✅ Workflow moved to ${to} by ${who}.${freed.length ? ` Tasks back to READY: ${freed.join(', ')}.` : ''}`;
  }
  if (command === 'ai-eos:review' && verb === 'accept') {
    if (!/^F-\d{3,}$/.test(rest[0] || '') || reason.length < 5) return '⚠️ Usage: /ai-eos:review accept F-NNN <reason (at least 5 characters)>';
    const f = acceptFinding(root, rest[0], reason, who);
    return `✅ ${f.id} accepted as a known risk by ${who}.`;
  }
  return null;
}

runHook('prompt-expansion', async (input) => {
  const command = input.command_name;
  if (!['ai-eos:plan', 'ai-eos:release', 'ai-eos:verify', 'ai-eos:review'].includes(command)) return;
  if (input.expansion_type && input.expansion_type !== 'slash_command') return;
  const [verb, ...rest] = String(input.command_args || '').trim().split(/\s+/);
  if (!['approve', 'reopen', 'unblock', 'accept'].includes(verb)) return;
  const root = hookRoot(input);
  if (!hasWorkspace(root)) {
    emit({ systemMessage: 'AI-EOS: no workspace in this project; nothing to do.' });
    return;
  }
  let message;
  try {
    message = perform(root, command, verb, rest, input.session_id || null);
  } catch (err) {
    message = `⚠️ AI-EOS ${verb} refused: ${err.message}`;
  }
  if (message) emit({ systemMessage: message });
});
