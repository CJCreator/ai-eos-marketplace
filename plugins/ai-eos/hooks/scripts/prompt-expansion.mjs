// UserPromptExpansion: human-only AI-EOS actions, performed when the DEVELOPER types them.
// Verified (Spike S-1) that this event fires only for typed slash commands, never for
// model-initiated Skill tool calls, so the model cannot perform these actions itself.
//   /ai-eos:decide D-NNN <option> [D-NNN <option> …]   answer inbox items (releases parked work);
//        D-NNN allow-similar records a feature-scoped grant (same kind of call, this workflow only)
//   /ai-eos:decide approve autopilot|plan|release       record the approval (hash-bound)
//   /ai-eos:decide accept F-NNN <reason>                accept a finding as a known risk
//   /ai-eos:decide reopen REC-NNN <reason>              give a BLOCKED recovery item a new attempt budget
//   /ai-eos:decide unblock <STATE> <reason>             leave BLOCKED/FAILED (RECOVERING|PLANNING|ANALYZING)
// Deprecated aliases (1.7.0, recorded the same way): /ai-eos:plan approve · /ai-eos:release approve ·
//   /ai-eos:verify reopen REC-NNN <reason> · /ai-eos:verify unblock <STATE> <reason> · /ai-eos:review accept F-NNN <reason>
import fs from 'node:fs';
import { gitUserName } from '../../scripts/lib/approvals.mjs';
import { approveAutopilot } from '../../scripts/lib/autopilot.mjs';
import { acceptFinding } from '../../scripts/lib/findings.mjs';
import { emit, hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { answerItem, describeSimilar, getItem, ITEM_ID, openItems, SIMILAR_OPTION } from '../../scripts/lib/inbox.mjs';
import { nowIso } from '../../scripts/lib/io.mjs';
import { hasWorkspace, workspace } from '../../scripts/lib/paths.mjs';
import { approve } from '../../scripts/lib/preconditions.mjs';
import { reopen } from '../../scripts/lib/recovery.mjs';
import { loadState, setTaskState, setWorkflowState } from '../../scripts/lib/state.mjs';

const SOURCE = 'UserPromptExpansion';
const UNBLOCK_TO = ['RECOVERING', 'PLANNING', 'ANALYZING'];

function doApprove(root, type, sessionId) {
  if (type === 'autopilot') {
    const result = approveAutopilot(root, { source: SOURCE, sessionId });
    if (!result?.ok) return `⚠️ AI-EOS autopilot approval refused: ${result?.reason || 'unknown reason'}`;
    const rec = result.record || {};
    const sha = rec.artifact_sha256 || rec.sha256 || rec.policy_sha256 || '';
    return `✅ AI-EOS autopilot policy approved${rec.id ? `: ${rec.id}` : ''}${rec.approver ? ` by ${rec.approver}` : ''}${sha ? ` (sha256 ${String(sha).slice(0, 12)})` : ''}`;
  }
  const result = approve(root, type, { source: SOURCE, sessionId });
  return result.ok
    ? `✅ AI-EOS ${type} approved: ${result.record.id} by ${result.record.approver} (sha256 ${result.record.artifact_sha256.slice(0, 12)})`
    : `⚠️ AI-EOS ${type} approval refused: ${result.reason}`;
}

function doReopen(root, recId, reason, who, usage) {
  if (!/^REC-\d{3,}$/.test(recId || '') || reason.length < 5) return `⚠️ Usage: ${usage} reopen REC-NNN <reason (at least 5 characters)>`;
  const item = reopen(root, recId, `${who}: ${reason}`);
  return `✅ ${item.id} reopened by ${who} with an attempt budget of ${item.max_attempts}.`;
}

function doUnblock(root, toRaw, reason, who, usage) {
  const to = String(toRaw || '').toUpperCase();
  if (!UNBLOCK_TO.includes(to) || reason.length < 5) return `⚠️ Usage: ${usage} unblock RECOVERING|PLANNING|ANALYZING <reason (at least 5 characters)>`;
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

function doAccept(root, findingId, reason, who, usage) {
  if (!/^F-\d{3,}$/.test(findingId || '') || reason.length < 5) return `⚠️ Usage: ${usage} accept F-NNN <reason (at least 5 characters)>`;
  const f = acceptFinding(root, findingId, reason, who);
  return `✅ ${f.id} accepted as a known risk by ${who}.`;
}

const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** Record a question's answer in engineering/requirements.md: its Open questions row, else a "## Decisions" entry. */
function recordQuestionAnswer(root, item, answer, who) {
  const file = workspace(root).md('requirements.md');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* created below */ }
  const qid = item.detail?.question_id || item.detail?.id || null;
  if (qid) {
    const lines = text.split('\n');
    const idx = lines.findIndex((l) => new RegExp(`^\\|\\s*${qid.replace(/[-]/g, '\\-')}\\s*\\|`).test(l));
    if (idx !== -1) {
      const cells = lines[idx].split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
      if (cells.length >= 6) {
        cells[4] = cell(`${answer} (${who}, ${item.id})`);
        cells[5] = 'answered';
        lines[idx] = `| ${cells.join(' | ')} |`;
        fs.writeFileSync(file, lines.join('\n'));
        return `requirements.md ${qid}`;
      }
    }
  }
  const question = item.detail?.question || item.summary;
  const entry = `- ${item.id}${qid ? ` (${qid})` : ''} · ${nowIso().slice(0, 10)} · ${who}: ${cell(question)} → **${cell(answer)}**`;
  if (/^## Decisions\s*$/m.test(text)) {
    text = text.replace(/^## Decisions\s*$/m, (h) => `${h}\n\n${entry}`).replace(/\n{3,}(- D-)/g, '\n\n$1');
  } else {
    text = `${text.replace(/\s*$/, '')}${text ? '\n\n' : ''}## Decisions\n\n${entry}\n`;
  }
  fs.mkdirSync(workspace(root).eng, { recursive: true });
  fs.writeFileSync(file, text);
  return 'requirements.md ## Decisions';
}

/** Answer one inbox item and release what it held back. */
function answerOne(root, id, words, who, sessionId) {
  const item = getItem(root, id);
  if (!item) return `⚠️ ${id}: no such inbox item (see \`aieos inbox\`).`;
  if (item.status !== 'open') return `⚠️ ${id} is already ${item.status}${item.answer ? ` (${item.answer.option})` : ''}.`;
  const option = item.kind === 'question'
    ? (item.options || []).find((o) => o.toLowerCase() === words.join(' ').toLowerCase()) || words.join(' ')
    : words[0];
  const note = item.kind === 'question' ? null : words.slice(1).join(' ') || null;
  if (!option) return `⚠️ Usage: /ai-eos:decide ${id} ${(item.options || []).join('|') || '<answer>'}`;
  const chosen = (item.options || []).find((o) => o.toLowerCase() === String(option).toLowerCase());
  if (!chosen && item.kind !== 'question') return `⚠️ ${id} options are ${(item.options || []).join(' | ')} (got "${option}").`;
  const opt = (chosen || option).toLowerCase();
  let released = '';
  if (item.kind === 'plan' && opt === 'approve') {
    const msg = doApprove(root, 'plan', sessionId);
    if (msg.startsWith('⚠️')) return msg;
    released = ` ${msg}`;
  } else if (item.kind === 'recovery' && opt === 'reopen') {
    const recId = item.detail?.rec_id || item.detail?.recovery_id || /REC-\d{3,}/.exec(`${item.key || ''} ${item.summary}`)?.[0];
    const msg = doReopen(root, recId, note || `answered ${id}`, who, '/ai-eos:decide');
    if (msg.startsWith('⚠️')) return msg;
    released = ` ${msg}`;
  } else if (item.kind === 'unblock' && opt === 'unblock') {
    const msg = doUnblock(root, item.detail?.state || item.detail?.to || 'RECOVERING', note || `answered ${id}`, who, '/ai-eos:decide');
    if (msg.startsWith('⚠️')) return msg;
    released = ` ${msg}`;
  }
  const workflowId = opt === SIMILAR_OPTION ? loadState(root)?.workflow_id || null : null;
  const answered = answerItem(root, id, chosen || option, { by: who, text: note, workflowId });
  if (item.kind === 'question') released = ` Answer recorded in ${recordQuestionAnswer(root, answered, answered.answer.option, who)}.`;
  if (item.kind === 'permission') {
    released = answered.feature_grant
      ? ` ${answered.feature_grant.id}: calls of the same kind (${describeSimilar(answered.feature_grant)}) are allowed for this feature, until the workflow is archived; each use is logged. Ask the session to retry it.`
      : answered.grant ? ` The exact ${item.detail?.tool || 'call'} is allowed once; ask the session to retry it.` : ' It stays refused.';
  }
  const freed = item.blocks?.length ? ` Unblocked: ${item.blocks.join(', ')}.` : '';
  return `✅ ${id} answered "${answered.answer.option}" by ${who}.${released}${freed}`;
}

/** `/ai-eos:decide D-001 allow D-002 approve …`: every D-NNN token starts a new answer. */
function answerMany(root, tokens, who, sessionId) {
  const groups = [];
  for (const t of tokens) {
    if (ITEM_ID.test(t.toUpperCase())) groups.push({ id: t.toUpperCase(), words: [] });
    else if (groups.length) groups.at(-1).words.push(t);
  }
  const messages = [];
  for (const g of groups) {
    try {
      messages.push(answerOne(root, g.id, g.words, who, sessionId));
    } catch (err) {
      messages.push(`⚠️ ${g.id} refused: ${err.message}`);
    }
  }
  return messages.join('\n');
}

const DECIDE_USAGE = '⚠️ Usage: /ai-eos:decide D-NNN <option> [D-NNN <option> …] · approve autopilot|plan|release · accept F-NNN <reason> · reopen REC-NNN <reason> · unblock <STATE> <reason>';

function decide(root, tokens, sessionId) {
  const [verbRaw, ...rest] = tokens;
  const verb = String(verbRaw || '').toLowerCase();
  const who = gitUserName(root);
  const reason = rest.slice(1).join(' ').trim();
  if (ITEM_ID.test(String(verbRaw || '').toUpperCase())) return answerMany(root, tokens, who, sessionId);
  if (verb === 'approve') {
    const type = String(rest[0] || '').toLowerCase();
    if (!['autopilot', 'plan', 'release'].includes(type)) return '⚠️ Usage: /ai-eos:decide approve autopilot|plan|release';
    const msg = doApprove(root, type, sessionId);
    // Approving a plan also settles a parked plan item.
    if (type === 'plan' && msg.startsWith('✅')) settleOpen(root, 'plan', 'approve', who);
    return msg;
  }
  if (verb === 'accept') return doAccept(root, rest[0], reason, who, '/ai-eos:decide');
  if (verb === 'reopen') return doReopen(root, rest[0], reason, who, '/ai-eos:decide');
  if (verb === 'unblock') return doUnblock(root, rest[0], reason, who, '/ai-eos:decide');
  return DECIDE_USAGE;
}

/** After a direct `approve plan`, mark open plan items answered so the inbox does not show stale decisions. */
function settleOpen(root, kind, option, who) {
  for (const it of openItems(root).filter((i) => i.kind === kind && (i.options || []).includes(option))) {
    try { answerItem(root, it.id, option, { by: who }); } catch { /* raced */ }
  }
}

/** The deprecated 1.7.0 typed verbs, performed exactly as before. */
function legacy(root, command, verb, rest, sessionId) {
  const reason = rest.slice(1).join(' ').trim();
  const who = gitUserName(root);
  if ((command === 'ai-eos:plan' || command === 'ai-eos:release') && verb === 'approve') {
    const type = command === 'ai-eos:plan' ? 'plan' : 'release';
    const msg = doApprove(root, type, sessionId);
    if (type === 'plan' && msg.startsWith('✅')) settleOpen(root, 'plan', 'approve', who);
    return msg;
  }
  if (command === 'ai-eos:verify' && verb === 'reopen') return doReopen(root, rest[0], reason, who, '/ai-eos:verify');
  if (command === 'ai-eos:verify' && verb === 'unblock') return doUnblock(root, rest[0], reason, who, '/ai-eos:verify');
  if (command === 'ai-eos:review' && verb === 'accept') return doAccept(root, rest[0], reason, who, '/ai-eos:review');
  return null;
}

runHook('prompt-expansion', async (input) => {
  const command = input.command_name;
  if (!['ai-eos:decide', 'ai-eos:plan', 'ai-eos:release', 'ai-eos:verify', 'ai-eos:review'].includes(command)) return;
  if (input.expansion_type && input.expansion_type !== 'slash_command') return;
  const tokens = String(input.command_args || '').trim().split(/\s+/).filter(Boolean);
  const [verb, ...rest] = tokens;
  if (command !== 'ai-eos:decide' && !['approve', 'reopen', 'unblock', 'accept'].includes(verb)) return;
  if (command === 'ai-eos:decide' && !tokens.length) return;
  const root = hookRoot(input);
  if (!hasWorkspace(root)) {
    emit({ systemMessage: 'AI-EOS: no workspace in this project; nothing to do.' });
    return;
  }
  let message;
  try {
    message = command === 'ai-eos:decide' ? decide(root, tokens, input.session_id || null) : legacy(root, command, verb, rest, input.session_id || null);
  } catch (err) {
    message = `⚠️ AI-EOS ${verb} refused: ${err.message}`;
  }
  if (message) emit({ systemMessage: message });
});
