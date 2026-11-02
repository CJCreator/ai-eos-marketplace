// Failure recovery: one item per failing check, at most `max_recovery_attempts` (<= 3)
// correction attempts, refusal of unchanged retries, escalation to BLOCKED.
import { buildCatalog, concurrentMessage, latestByCheck, listEvidence, runCheck } from './checks.mjs';
import { loadConfig } from './config.mjs';
import { RuleError } from './errors.mjs';
import { appendEvent } from './events.mjs';
import { treeFingerprint } from './fingerprint.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { appendEntry, table, writeSection } from './markers.mjs';
import { workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';
import { redact } from './secrets.mjs';
import { loadState, setTaskState, setWorkflowState, taskState } from './state.mjs';

export const FAILURE_CATEGORIES = ['build', 'test', 'lint', 'type', 'security', 'integration', 'environment', 'flaky', 'other'];
const EMPTY = { items: [] };

function recoveryEvent(root, item, action) {
  appendEvent(root, 'recovery', { id: item.id, check_id: item.check_id, action, attempts: item.attempts.length, max_attempts: item.max_attempts });
}

export function loadRecovery(root) {
  return readJson(workspace(root).recovery, structuredClone(EMPTY));
}

export function unresolved(root) {
  return loadRecovery(root).items.filter((i) => i.status === 'OPEN' || i.status === 'BLOCKED');
}

function log(root, markdown) {
  appendEntry(workspace(root).md('recovery-log.md'), markdown);
}

export function renderRecovery(root) {
  const items = unresolved(root);
  const rows = items.map((i) => [
    i.id, i.status, i.check_id, i.category, i.task_ids.join(', '), i.agents.join(', '),
    `${i.attempts.length}/${i.max_attempts}`, i.attempts.at(-1)?.evidence_id || i.opened_evidence_id,
  ]);
  writeSection(
    workspace(root).md('recovery-log.md'),
    'open',
    rows.length ? table(['ID', 'Status', 'Check', 'Category', 'Tasks', 'Responsible', 'Attempts', 'Last evidence'], rows) : '_No open recovery items._',
  );
}

export function openRecovery(root, { checkId, category = 'other', note = '' }) {
  if (!FAILURE_CATEGORIES.includes(category)) {
    throw new RuleError(`Unknown failure category "${category}" (use ${FAILURE_CATEGORIES.join(', ')})`);
  }
  const latest = latestByCheck(listEvidence(root)).get(checkId);
  if (!latest || latest.verdict !== 'FAIL') {
    throw new RuleError(`${checkId} has no FAIL evidence as its latest result; recovery opens only for a recorded failure`);
  }
  if (latest.concurrent) {
    throw new RuleError(`${checkId} ${latest.evidence_id}: ${concurrentMessage(latest)}. A concurrent failure opens no recovery item.`);
  }
  const check = buildCatalog(root).get(checkId);
  const { plan } = loadPlan(root);
  const taskIds = check?.task_ids || latest.task_ids || [];
  const agents = [...new Set(taskIds.map((id) => plan?.tasks?.find((t) => t.task_id === id)?.agent).filter(Boolean))];
  const { config } = loadConfig(root);
  const fingerprint = treeFingerprint(root);

  const { item, created } = updateJson(workspace(root).recovery, EMPTY, (data) => {
    const blocked = data.items.find((i) => i.check_id === checkId && i.status === 'BLOCKED');
    if (blocked) {
      throw new RuleError(`${blocked.id} for ${checkId} is BLOCKED after ${blocked.attempts.length} attempts; only a developer can reopen it (aieos human reopen ${blocked.id} --reason ...)`);
    }
    const open = data.items.find((i) => i.check_id === checkId && i.status === 'OPEN');
    if (open) return { item: open, created: false };
    const fresh = {
      id: `REC-${String(data.items.length + 1).padStart(3, '0')}`,
      check_id: checkId,
      status: 'OPEN',
      category,
      opened_at: nowIso(),
      opened_evidence_id: latest.evidence_id,
      task_ids: taskIds,
      requirement_ids: latest.requirement_ids,
      agents,
      max_attempts: config.max_recovery_attempts,
      base_fingerprint: fingerprint,
      failure_excerpt: redact(String(latest.failure_details || '')).slice(-1500),
      notes: note ? [{ at: nowIso(), text: note }] : [],
      attempts: [],
      resolved_at: null,
      escalated_at: null,
    };
    data.items.push(fresh);
    return { item: fresh, created: true };
  });

  if (created) {
    recoveryEvent(root, item, 'opened');
    log(root, [
      `### ${item.id} · opened · ${item.opened_at}`,
      `- Check: ${checkId} (${latest.category}) · Category: ${category}`,
      `- Tasks: ${item.task_ids.join(', ') || '—'} · Requirements: ${item.requirement_ids.join(', ') || '—'} · Responsible: ${agents.join(', ') || 'orchestrator'}`,
      `- Failing evidence: ${latest.evidence_id} (${latest.actual_result})`,
      `- Attempt budget: ${item.max_attempts}`,
      '- Failure excerpt:',
      '',
      '```text',
      item.failure_excerpt || '(empty)',
      '```',
    ].join('\n'));
    const state = loadState(root);
    if (state.state === 'VERIFYING') {
      setWorkflowState(root, 'RECOVERING', { actor: 'engine:recovery', reason: `${item.id} opened for ${checkId}` });
    }
    renderRecovery(root);
  }
  return { item, created };
}

export function addNote(root, recId, { rootCause, correction }) {
  if (!rootCause && !correction) throw new RuleError('Provide --root-cause and/or --correction');
  const item = updateJson(workspace(root).recovery, EMPTY, (data) => {
    const it = data.items.find((i) => i.id === recId);
    if (!it) throw new RuleError(`Unknown recovery item ${recId}`);
    it.notes.push({ at: nowIso(), root_cause: rootCause || null, correction: correction || null });
    return it;
  });
  recoveryEvent(root, item, 'note');
  log(root, [
    `#### ${recId} · analysis · ${nowIso()}`,
    rootCause ? `- Root cause: ${rootCause}` : '',
    correction ? `- Correction: ${correction}` : '',
  ].filter(Boolean).join('\n'));
  return item;
}

/**
 * Run a check. When the check has an OPEN recovery item this run is a counted
 * attempt: it must follow a code change, and the last allowed failure escalates.
 * In rolling verification a failure taken while other tasks were running (evidence.concurrent) is never an
 * attempt: the item and its attempt history are left untouched, so the unchanged-retry rule keeps comparing
 * against the last counted attempt.
 */
export function runCheckWithRecovery(root, checkId) {
  const open = loadRecovery(root).items.find((i) => i.check_id === checkId && i.status === 'OPEN');
  if (!open) {
    const evidence = runCheck(root, checkId);
    return { evidence, recovery: null, concurrent: Boolean(evidence.concurrent) };
  }

  const fingerprint = treeFingerprint(root);
  const previous = open.attempts.length ? open.attempts.at(-1).fingerprint : open.base_fingerprint;
  if (fingerprint === previous) {
    throw new RuleError(
      `${open.id}: no code change since the ${open.attempts.length ? `last attempt (${open.attempts.at(-1).evidence_id})` : 'failure was recorded'}. ` +
      'Analyze the failure and apply a correction before re-running; unchanged retries are refused.',
    );
  }
  const n = open.attempts.length + 1;
  const evidence = runCheck(root, checkId, { recoveryId: open.id, attempt: n, fingerprint });
  if (evidence.concurrent) {
    log(root, `#### ${open.id} · concurrent run (not an attempt) · ${evidence.verdict} · ${evidence.evidence_id} · ${evidence.finished_at}\n- ${concurrentMessage(evidence)}`);
    return { evidence, recovery: loadRecovery(root).items.find((i) => i.id === open.id) || open, concurrent: true };
  }
  const item = updateJson(workspace(root).recovery, EMPTY, (data) => {
    const it = data.items.find((i) => i.id === open.id);
    it.attempts.push({ n, at: evidence.finished_at, evidence_id: evidence.evidence_id, verdict: evidence.verdict, fingerprint });
    if (evidence.verdict === 'PASS') {
      it.status = 'RESOLVED';
      it.resolved_at = evidence.finished_at;
    } else if (it.attempts.length >= it.max_attempts) {
      it.status = 'BLOCKED';
      it.escalated_at = evidence.finished_at;
    }
    return structuredClone(it);
  });

  recoveryEvent(root, item, 'attempt');
  if (item.status === 'RESOLVED') recoveryEvent(root, item, 'resolved');
  else if (item.status === 'BLOCKED') recoveryEvent(root, item, 'blocked');
  log(root, `#### ${item.id} · attempt ${n}/${item.max_attempts} · ${evidence.verdict} · ${evidence.evidence_id} · ${evidence.finished_at}\n- Result: ${evidence.actual_result}`);

  if (item.status === 'RESOLVED') {
    log(root, `#### ${item.id} · RESOLVED · ${item.resolved_at}\n- Re-run related regression checks before completing (aieos gate lists them).`);
    const remaining = unresolved(root);
    const state = loadState(root);
    if (!remaining.length && state.state === 'RECOVERING') {
      setWorkflowState(root, 'VERIFYING', { actor: 'engine:recovery', reason: `${item.id} resolved` });
    }
  } else if (item.status === 'BLOCKED') {
    const states = loadState(root);
    for (const taskId of item.task_ids) {
      // Tasks that have not reported yet are not to blame for a shared check's failure; they keep running.
      if (['PENDING', 'READY', 'IN_PROGRESS'].includes(taskState(states, taskId))) continue;
      try {
        setTaskState(root, taskId, 'BLOCKED', { actor: 'engine:recovery', reason: `${item.id} exhausted ${item.max_attempts} attempts` });
      } catch { /* task already in a terminal state */ }
    }
    setWorkflowState(root, 'BLOCKED', { actor: 'engine:recovery', reason: `${item.id} (${checkId}) failed ${item.max_attempts} correction attempts` });
    log(root, [
      `#### ${item.id} · BLOCKED — escalated to developer · ${item.escalated_at}`,
      `- ${checkId} still fails after ${item.max_attempts} attempts. Tasks ${item.task_ids.join(', ') || '—'} and the workflow are BLOCKED.`,
      `- Diagnostic evidence preserved: ${item.attempts.map((a) => a.evidence_id).join(', ')}`,
      '- Developer action: investigate, then `aieos human reopen ' + item.id + ' --reason "..."` or re-plan.',
    ].join('\n'));
  }
  renderRecovery(root);
  return { evidence, recovery: item, concurrent: false };
}

/** Human-only: give a BLOCKED item a fresh attempt budget. */
export function reopen(root, recId, reason) {
  const { config } = loadConfig(root);
  const item = updateJson(workspace(root).recovery, EMPTY, (data) => {
    const it = data.items.find((i) => i.id === recId);
    if (!it) throw new RuleError(`Unknown recovery item ${recId}`);
    if (it.status !== 'BLOCKED') throw new RuleError(`${recId} is ${it.status}, not BLOCKED`);
    it.status = 'OPEN';
    it.max_attempts = it.attempts.length + config.max_recovery_attempts;
    it.notes.push({ at: nowIso(), reopened_by_human: reason });
    return structuredClone(it);
  });
  recoveryEvent(root, item, 'reopened');
  log(root, `#### ${recId} · reopened by developer · ${nowIso()}\n- Reason: ${reason}\n- New attempt budget: ${item.max_attempts}`);
  // The tasks the item blocked become dispatchable again for the correction.
  const states = loadState(root);
  for (const taskId of item.task_ids) {
    if (taskState(states, taskId) === 'BLOCKED') {
      try { setTaskState(root, taskId, 'READY', { actor: 'human', reason: `${recId} reopened` }); } catch { /* ignore */ }
    }
  }
  renderRecovery(root);
  return item;
}
