// UserPromptExpansion: human-only AI-EOS actions, performed when the DEVELOPER types them.
// Verified (Spike S-1) that this event fires only for typed slash commands, never for
// model-initiated Skill tool calls, so the model cannot perform these actions itself.
//   /ai-eos:decide D-NNN <option> [CODE] [D-NNN <option> [CODE] …]   answer inbox items (releases parked work);
//        D-NNN allow-similar records a feature-scoped grant (same kind of call, this workflow only).
//        CODE is the optional reply code of the item's notification (lib/notify.mjs): when typed it must match
//        and not have expired. A budget item is answered `raise <usd>` or `stop`.
//   /ai-eos:decide recommended [permission] [question] [recovery]   answer every OPEN item of those kinds (default all
//        three) with its `recommended` option; plan, budget, unblock and items without a recommendation are skipped
//        and listed with the exact line to type.
//   /ai-eos:decide approve-all [CODE]      with the one-time code of a stuck-approvals notification, answer exactly its
//        items with their recommended option (lib/bulkapprove.mjs); without a code, the same as `recommended`. Plan, budget,
//        unblock and waiver items are never answered by it.
//   /ai-eos:setup --approve-envelope        record an approval INTENT (autopilot-intent.json); `aieos autopilot propose` then
//        stores the hash of the envelope it printed, and the developer's NEXT typed /ai-eos:go (or the explicit /ai-eos:decide approve autopilot) approves
//        exactly that envelope when it is unchanged and safe (maybeApproveByIntent, approveShownEnvelope).
//   /ai-eos:decide approve autopilot|plan|release       record the approval (hash-bound)
//   /ai-eos:decide accept F-NNN <reason>                accept a finding as a known risk
//   /ai-eos:decide reopen REC-NNN <reason>              give a BLOCKED recovery item a new attempt budget
//   /ai-eos:decide unblock <STATE> <reason>             leave BLOCKED/FAILED (RECOVERING|PLANNING|ANALYZING)
//   /ai-eos:decide waive <category> <reason>            waive a mandatory check category (human waiver evidence)
// Retired in 1.9.0 (they record NOTHING and print the /ai-eos:decide line to type instead): /ai-eos:plan approve ·
//   /ai-eos:release approve · /ai-eos:verify reopen|unblock … · /ai-eos:review accept …
import fs from 'node:fs';
import { gitUserName } from '../../scripts/lib/approvals.mjs';
import { approveAutopilot, approveShownEnvelope, recordApprovalIntent } from '../../scripts/lib/autopilot.mjs';
import { acceptFinding } from '../../scripts/lib/findings.mjs';
import { emit, hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { findCodeElsewhere } from '../../scripts/lib/features.mjs';
import { answerItem, checkReplyCode, describeSimilar, getItem, INBOX_KINDS, ITEM_ID, openItems, SIMILAR_OPTION } from '../../scripts/lib/inbox.mjs';
import { nowIso } from '../../scripts/lib/io.mjs';
import { looksLikeCode } from '../../scripts/lib/notify.mjs';
import { takeBulkCode } from '../../scripts/lib/bulkapprove.mjs';
import { budgetLimit } from '../../scripts/lib/budget.mjs';
import { CATEGORIES, loadConfig } from '../../scripts/lib/config.mjs';
import { recordHumanWaiver } from '../../scripts/lib/checks.mjs';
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

function doWaive(root, categoryRaw, reason, who, sessionId, usage) {
  const category = String(categoryRaw || '').toLowerCase();
  if (!CATEGORIES.includes(category) || reason.length < 5) return `⚠️ Usage: ${usage} waive ${CATEGORIES.join('|')} <reason (at least 5 characters)>`;
  recordHumanWaiver(root, category, reason, { approver: who, sessionId });
  return `✅ ${category} waived by ${who}: ${reason}.`;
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

/** Where a reply code that is not this checkout's belongs, as a hint (answers are recorded per worktree). */
function elsewhere(root, code) {
  const hit = findCodeElsewhere(root, code);
  return hit ? ` Code ${String(code).toUpperCase()} belongs to ${hit.item.id} in ${hit.feature === 'main' ? 'the main checkout' : `worktree ${hit.feature}`} (${hit.path}): answer it in a Claude Code session there.` : '';
}

/** Answer one inbox item and release what it held back. */
function answerOne(root, id, rawWords, who, sessionId) {
  // A trailing reply code (4 characters, a digit and a letter) binds the answer to the notification.
  const code = rawWords.length > 1 && looksLikeCode(rawWords.at(-1)) ? rawWords.at(-1).toUpperCase() : null;
  const words = code ? rawWords.slice(0, -1) : rawWords;
  const item = getItem(root, id);
  if (!item) return `⚠️ ${id}: no such inbox item (see \`aieos inbox\`).${code ? elsewhere(root, code) : ''}`;
  if (item.status !== 'open') return `⚠️ ${id} is already ${item.status}${item.answer ? ` (${item.answer.option})` : ''}.`;
  if (code) {
    const check = checkReplyCode(item, code);
    if (!check.ok) return `⚠️ ${id} refused: ${check.reason}. Nothing was recorded.${elsewhere(root, code)}`;
  }
  const option = item.kind === 'question'
    ? (item.options || []).find((o) => o.toLowerCase() === words.join(' ').toLowerCase()) || words.join(' ')
    : words[0];
  const note = item.kind === 'question' ? null : words.slice(1).join(' ') || null;
  if (!option) return `⚠️ Usage: /ai-eos:decide ${id} ${(item.options || []).join('|') || '<answer>'}`;
  const chosen = (item.options || []).find((o) => o.toLowerCase() === String(option).toLowerCase());
  if (!chosen && item.kind !== 'question') return `⚠️ ${id} options are ${(item.options || []).join(' | ')} (got "${option}").`;
  const opt = (chosen || option).toLowerCase();
  let released = '';
  let raiseUsd = null;
  if (item.kind === 'budget' && opt === 'raise') {
    // The raised cap lives in this answer (typed by the developer), never in ai-eos.config.json.
    const amount = Number(String(note || '').replace(/^\$/, '').split(/\s+/)[0]);
    const current = budgetLimit(root, loadConfig(root).config).limit ?? item.detail?.limit ?? 0;
    if (!Number.isFinite(amount) || amount <= current) {
      return `⚠️ Usage: /ai-eos:decide ${id} raise <usd>, an amount above the current cap $${Number(current).toFixed(2)} (e.g. /ai-eos:decide ${id} raise ${item.detail?.suggested ?? Math.ceil(current * 1.5)}).`;
    }
    raiseUsd = amount;
    released = ` Budget raised to $${amount.toFixed(2)} for this workflow; dispatch resumes.`;
  } else if (item.kind === 'budget' && opt === 'stop') {
    released = ' Dispatch stays stopped at the budget; running agents finish.';
  } else if (item.kind === 'plan' && opt === 'approve') {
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
  const answered = answerItem(root, id, chosen || option, { by: who, text: note, workflowId, raiseUsd });
  if (item.kind === 'question') released = ` Answer recorded in ${recordQuestionAnswer(root, answered, answered.answer.option, who)}.`;
  if (item.kind === 'permission' && item.detail?.task_id) {
    // A task-level permission (plan submit): allow lets the task run, deny keeps it held.
    released = opt === 'allow' ? ` ${item.detail.task_id} may run.` : ` ${item.detail.task_id} stays blocked.`;
  } else if (item.kind === 'permission') {
    released = answered.feature_grant
      ? ` ${answered.feature_grant.id}: calls of the same kind (${describeSimilar(answered.feature_grant)}) are allowed for this feature, until the workflow is archived; each use is logged. Ask the session to retry it.`
      : answered.grant ? ` The exact ${item.detail?.tool || 'call'} is allowed once; ask the session to retry it.` : ' It stays refused.';
  }
  // The tasks the answer freed (BLOCKED to READY) or held (refused), as applied by lib/inbox.mjs freeBlockedTasks.
  const freed = answered.freed_tasks?.length ? ` Tasks back to READY: ${answered.freed_tasks.join(', ')}.` : '';
  const held = answered.held_tasks?.length ? ` Still blocked: ${answered.held_tasks.join(', ')}.` : '';
  return `✅ ${id} answered "${answered.answer.option}" by ${who}${code ? ` (reply code ${code})` : ''}.${released}${freed}${held}`;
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

const DECIDE_USAGE = '⚠️ Usage: /ai-eos:decide D-NNN <option> [code] [D-NNN <option> …] · recommended [permission] [question] [recovery] · approve-all [CODE] · approve autopilot|plan|release · accept F-NNN <reason> · reopen REC-NNN <reason> · unblock <STATE> <reason> · waive <category> <reason>';

const RECOMMENDED_KINDS = ['permission', 'question', 'recovery'];
// Kinds that are never answered with a recommendation: they always need the developer's own choice.
const RECOMMENDED_NEVER = ['plan', 'budget', 'unblock'];

/** The exact line to type for an item that `recommended` skipped. */
function typeLine(it) {
  const opts = (it.options || []).map((o) => (it.kind === 'budget' && o === 'raise' ? 'raise <usd>' : o));
  return `/ai-eos:decide ${it.id} ${opts.join('|') || '<answer>'}`;
}

/** `/ai-eos:decide recommended [kinds…]`: answer open items with their recommended option via the D-NNN path. */
function answerRecommended(root, kindWords, who, sessionId, { ids = null } = {}) {
  const kinds = kindWords.map((w) => w.toLowerCase());
  const bad = kinds.filter((k) => !INBOX_KINDS.includes(k));
  if (bad.length) return `⚠️ Usage: /ai-eos:decide recommended [${RECOMMENDED_KINDS.join('] [')}] (unknown kind: ${bad.join(', ')})`;
  const wanted = kinds.length ? kinds : RECOMMENDED_KINDS;
  // `ids` (a bulk code) limits the answer to exactly those items; otherwise every open item is considered.
  const open = ids ? ids.map((id) => getItem(root, id)).filter((it) => it && it.status === 'open') : openItems(root);
  if (!open.length) return 'AI-EOS: no open inbox items; nothing to answer.';
  const lines = [];
  for (const it of open) {
    const skip = (why) => lines.push(`⏭️ ${it.id} [${it.kind}] skipped: ${why}. Type ${typeLine(it)}`);
    const rec = it.recommended ? String(it.recommended) : '';
    if (RECOMMENDED_NEVER.includes(it.kind)) { skip(`a ${it.kind} item always needs your own answer`); continue; }
    if (it.category === 'waiver') { skip('a waiver of a mandatory check category always needs your own typed /ai-eos:decide waive <category> <reason>'); continue; }
    if (String(it.key || '').startsWith('plan-task:')) { skip(`${it.detail?.task_id || 'a task'} is a piece of a plan outside the autopilot envelope; a plan item is never answered in bulk`); continue; }
    if (!wanted.includes(it.kind)) { skip(`kind ${it.kind} was not requested`); continue; }
    if (!rec) { skip('it has no recommended option'); continue; }
    if (rec.toLowerCase() === SIMILAR_OPTION) { skip(`its recommendation (${SIMILAR_OPTION}) grants more than one call`); continue; }
    let msg;
    try {
      msg = answerOne(root, it.id, rec.split(/\s+/), who, sessionId);
    } catch (err) {
      msg = `⚠️ ${it.id} refused: ${err.message}`;
    }
    if (msg.startsWith('⚠️')) skip(`the recommended answer was refused (${msg.replace(/^⚠️\s*/, '').replace(/\s+/g, ' ')})`);
    else lines.push(`${msg.replace(/\s+/g, ' ')} [${it.kind}, recommended: ${rec}]`);
  }
  return lines.join('\n');
}

/**
 * `/ai-eos:decide approve-all [CODE]`. With the one-time code of a stuck-approvals notification, answers exactly the
 * items that code was issued for, each with its recommended option (through the same path as `recommended`, which skips
 * plan, budget, unblock and waiver items). Without a code it is `recommended`: every open permission, question and
 * recovery item.
 */
function approveAll(root, rest, who, sessionId) {
  const [first] = rest;
  if (!first) return answerRecommended(root, [], who, sessionId);
  if (!looksLikeCode(first)) return '⚠️ Usage: /ai-eos:decide approve-all [CODE] (the code of a stuck-approvals notification; without it, every open item with its recommendation)';
  const taken = takeBulkCode(root, first);
  if (!taken.ok) return `⚠️ approve-all refused: ${taken.reason}. Nothing was recorded.`;
  const out = answerRecommended(root, [], who, sessionId, { ids: taken.items });
  return out === 'AI-EOS: no open inbox items; nothing to answer.'
    ? `AI-EOS: nothing left to answer under ${String(first).toUpperCase()}; every item it named is already answered.`
    : out;
}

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
  if (verb === 'recommended') return answerRecommended(root, rest, who, sessionId);
  if (verb === 'approve-all') return approveAll(root, rest, who, sessionId);
  if (verb === 'accept') return doAccept(root, rest[0], reason, who, '/ai-eos:decide');
  if (verb === 'reopen') return doReopen(root, rest[0], reason, who, '/ai-eos:decide');
  if (verb === 'unblock') return doUnblock(root, rest[0], reason, who, '/ai-eos:decide');
  if (verb === 'waive') return doWaive(root, rest[0], reason, who, sessionId, '/ai-eos:decide');
  return DECIDE_USAGE;
}

/** After a direct `approve plan`, mark open plan items answered so the inbox does not show stale decisions. */
function settleOpen(root, kind, option, who) {
  for (const it of openItems(root).filter((i) => i.kind === kind && (i.options || []).includes(option))) {
    try { answerItem(root, it.id, option, { by: who }); } catch { /* raced */ }
  }
}

/**
 * The 1.7.0 typed verbs, retired in 1.9.0: they record nothing and answer with the exact /ai-eos:decide line to type.
 * Returns null for anything that is not one of them.
 */
function retiredReplacement(command, verb, rest) {
  const args = rest.join(' ').trim();
  const line = (tail) => `/ai-eos:decide ${tail}`.trim();
  let replacement = null;
  if ((command === 'ai-eos:plan' || command === 'ai-eos:release') && verb === 'approve') replacement = line(`approve ${command === 'ai-eos:plan' ? 'plan' : 'release'}`);
  else if (command === 'ai-eos:verify' && (verb === 'reopen' || verb === 'unblock')) replacement = line(`${verb} ${args || (verb === 'reopen' ? 'REC-NNN <reason>' : '<STATE> <reason>')}`);
  else if (command === 'ai-eos:review' && verb === 'accept') replacement = line(`accept ${args || 'F-NNN <reason>'}`);
  if (!replacement) return null;
  return `⚠️ /${command} ${verb} was retired in AI-EOS 1.9.0 and recorded nothing. Type instead:\n${replacement}`;
}

/** The developer's typed /ai-eos:go confirms the envelope that `autopilot propose` showed (if one is pending). Never throws. */
function confirmShownEnvelope(input) {
  try {
    const root = hookRoot(input);
    if (!hasWorkspace(root)) return null;
    const r = approveShownEnvelope(root, input.session_id || null);
    if (r.status === 'approved') {
      const rec = r.approval || {};
      return `✅ AI-EOS autopilot envelope approved${rec.id ? `: ${rec.id}` : ''} (the one \`aieos autopilot propose\` showed, hash ${String(r.hash).slice(0, 12)}), confirmed by your typed ${input.command_name ? `/${input.command_name}` : 'command'}.${r.summary.length ? `\n${r.summary.map((l) => `  - ${l}`).join('\n')}` : ''}`;
    }
    if (r.status === 'refused') return `⚠️ AI-EOS: the autopilot envelope was NOT approved (${r.reason}). Nothing was recorded; type /ai-eos:decide approve autopilot after reviewing it.`;
  } catch (err) {
    return `⚠️ AI-EOS: the pending autopilot approval could not be checked (${err.message}); type /ai-eos:decide approve autopilot.`;
  }
  return null;
}

runHook('prompt-expansion', async (input) => {
  const command = input.command_name;
  if (!['ai-eos:decide', 'ai-eos:go', 'ai-eos:setup', 'ai-eos:plan', 'ai-eos:release', 'ai-eos:verify', 'ai-eos:review'].includes(command)) return;
  if (input.expansion_type && input.expansion_type !== 'slash_command') return;
  const tokens = String(input.command_args || '').trim().split(/\s+/).filter(Boolean);
  const [verb, ...rest] = tokens;
  if (command === 'ai-eos:go') {
    const note = confirmShownEnvelope(input);
    if (note) emit({ systemMessage: note });
    return;
  }
  if (command === 'ai-eos:setup') {
    // Only the typed flag records anything; a plain /ai-eos:setup does nothing. Never blocks.
    if (!tokens.includes('--approve-envelope')) return;
    try {
      const intent = recordApprovalIntent(hookRoot(input), { sessionId: input.session_id || null });
      emit({ systemMessage: `✅ AI-EOS: autopilot envelope approval requested for this setup (valid until ${intent.expires_at}); \`aieos autopilot propose\` approves it when it is within the derived defaults.` });
    } catch (err) {
      emit({ systemMessage: `⚠️ AI-EOS: could not record the --approve-envelope request (${err.message}); type /ai-eos:decide approve autopilot after setup.` });
    }
    return;
  }
  if (command !== 'ai-eos:decide' && !['approve', 'reopen', 'unblock', 'accept'].includes(verb)) return;
  if (command === 'ai-eos:decide' && !tokens.length) return;
  const root = hookRoot(input);
  if (command !== 'ai-eos:decide') {
    // Retired verbs: nothing is recorded, workspace or not; the developer is told what to type.
    const replacement = retiredReplacement(command, verb, rest);
    if (replacement) emit({ systemMessage: replacement });
    return;
  }
  if (!hasWorkspace(root)) {
    emit({ systemMessage: 'AI-EOS: no workspace in this project; nothing to do.' });
    return;
  }
  let message;
  try {
    message = decide(root, tokens, input.session_id || null);
  } catch (err) {
    message = `⚠️ AI-EOS ${verb} refused: ${err.message}`;
  }
  if (message) emit({ systemMessage: message });
});
