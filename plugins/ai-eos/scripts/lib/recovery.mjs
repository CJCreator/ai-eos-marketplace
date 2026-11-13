// Failure recovery: one item per failing check, at most `max_recovery_attempts` (<= 3)
// correction attempts, refusal of unchanged retries, escalation to BLOCKED.
// Under a valid autopilot policy (lib/autopilot.mjs) an item at its limit first gets `auto_reopen` fresh
// budgets (actor autopilot, strongest model), then its tasks may be re-planned `auto_replan` times
// (recordAutoReplan); only then is it BLOCKED and parked in the inbox. Without a policy: 1.7.0 behaviour.
import { autoReplanAllowed, park, recoveryBudget } from './autopilot.mjs';
import { attributionOf } from './attribution.mjs';
import { buildCatalog, concurrentMessage, latestByCheck, listEvidence, onlyKnownFailures, runCheck } from './checks.mjs';
import { loadConfig } from './config.mjs';
import { RuleError } from './errors.mjs';
import { appendEvent } from './events.mjs';
import { treeFingerprint } from './fingerprint.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { loadLocks } from './locks.mjs';
import { appendEntry, table, writeSection } from './markers.mjs';
import { workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';
import { redact } from './secrets.mjs';
import { noteAndLogPartial } from './snapshot.mjs';
import { cancelSpeculative } from './speculative.mjs';
import { loadState, setTaskState, setWorkflowState, taskState } from './state.mjs';

export const FAILURE_CATEGORIES = ['build', 'test', 'lint', 'type', 'security', 'integration', 'environment', 'flaky', 'other'];
const EMPTY = { items: [] };
// REPLANNED: the item's tasks were re-planned by autopilot; the item no longer blocks a new one for its check.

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

/**
 * Which of a check's users a failure belongs to (per task, not per check). The tasks REPORTED since the check's last
 * PASS (their report was captured after that PASS evidence finished) are the failure's tasks, method
 * `reported_since_pass`. With none, every task that uses the check is named, method `all_users`.
 * @param {string} root
 * @param {string} checkId
 * @param {string[]} userIds every task that uses the check
 * @returns {{ taskIds: string[], method: 'reported_since_pass' | 'all_users' }}
 */
export function attributeFailure(root, checkId, userIds) {
  const passes = listEvidence(root).filter((e) => e.check_id === checkId && e.verdict === 'PASS');
  const lastPass = passes.length ? Math.max(...passes.map((e) => Date.parse(e.finished_at) || Number.NEGATIVE_INFINITY)) : Number.NEGATIVE_INFINITY;
  const states = loadState(root);
  const since = userIds.filter((id) => {
    const t = states?.tasks?.[id];
    if (!t || t.state !== 'REPORTED') return false;
    const at = Date.parse(t.report_captured_at || '');
    return !Number.isNaN(at) && at > lastPass;
  });
  return since.length ? { taskIds: since, method: 'reported_since_pass' } : { taskIds: [...userIds], method: 'all_users' };
}

/** Workflow RECOVERING when a failure is first recorded during verification (no other workflow state moves). */
function ensureRecovering(root, reason) {
  if (loadState(root)?.state === 'VERIFYING') setWorkflowState(root, 'RECOVERING', { actor: 'engine:recovery', reason });
}

export function openRecovery(root, { checkId, category = 'other', note = '' }) {
  if (!FAILURE_CATEGORIES.includes(category)) {
    throw new RuleError(`Unknown failure category "${category}" (use ${FAILURE_CATEGORIES.join(', ')})`);
  }
  const latest = latestByCheck(listEvidence(root)).get(checkId);
  if (!latest || latest.verdict !== 'FAIL') {
    throw new RuleError(`${checkId} has no FAIL evidence as its latest result; recovery opens only for a recorded failure`);
  }
  const attribution = attributionOf(latest);
  if (attribution !== 'real') {
    const why = attribution === 'concurrent'
      ? `${concurrentMessage(latest)}. A concurrent failure opens no recovery item.`
      : `${attribution} (${latest.attribution_reason || 'not the code'}). Only a real failure opens a recovery item.`;
    throw new RuleError(`${checkId} ${latest.evidence_id}: ${why}`);
  }
  if (onlyKnownFailures(latest)) {
    throw new RuleError(`${checkId} ${latest.evidence_id}: every failing test is a known failure from the baseline (${latest.baseline.evidence_id}), so it predates this workflow and opens no recovery item. The check still FAILS: a mandatory check does not pass the gate until it passes or the developer waives its category.`);
  }
  const check = buildCatalog(root).get(checkId);
  const { plan } = loadPlan(root);
  // A failure attributed to tasks (failing files owned by reported tasks) names them; otherwise the wave-A rule.
  const { taskIds, method: attributionMethod } = latest.attributed_tasks?.length
    ? { taskIds: latest.attributed_tasks, method: 'attributed' }
    : attributeFailure(root, checkId, check?.task_ids || latest.task_ids || []);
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
      attribution: { method: attributionMethod },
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

  // Idempotent side effects. They run for an already-open item too, so a crash between the record write above and
  // the lines below converges when `recovery open` is run again (the item is then `created: false`).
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
  }
  const state = loadState(root);
  if (state.state === 'VERIFYING') {
    setWorkflowState(root, 'RECOVERING', { actor: 'engine:recovery', reason: `${item.id} opened for ${checkId}` });
  }
  renderRecovery(root);
  // A failing task cannot stay the base of speculative starts: cancel and revert its dependents (1.9).
  for (const t of item.task_ids) cancelSpeculative(root, t);
  return { item, created };
}

/** Log the partial-work note of a task that just went BLOCKED (its lock is already gone); never throws. */
function partialNote(root, taskId) {
  try { noteAndLogPartial(root, taskId, 'task BLOCKED by recovery'); } catch { /* observer only */ }
}

/**
 * Bring the workflow state in line with the recovery items after a crash between the two writes (the item is
 * updated first, the workflow and the tasks after). Idempotent; returns the actions taken.
 *   - an item BLOCKED (not waiting for an autopilot re-plan) while the workflow is still running -> its tasks that
 *     have reported go BLOCKED and the workflow goes BLOCKED (actor engine:recovery);
 *   - no unresolved item left while the workflow is RECOVERING -> VERIFYING.
 */
export function reconcileRecovery(root) {
  const actions = [];
  let state;
  try { state = loadState(root); } catch { return actions; }
  if (!state) return actions;
  const items = loadRecovery(root).items;
  const stuck = items.filter((i) => i.status === 'BLOCKED' && !i.awaiting_replan);
  if (stuck.length && ['IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING'].includes(state.state)) {
    const item = stuck[0];
    for (const taskId of stuck.flatMap((i) => i.task_ids || [])) {
      // Only a task that reported is blocked: a VERIFIED sibling keeps its state, a running task keeps running.
      if (taskState(state, taskId) !== 'REPORTED') continue;
      try {
        setTaskState(root, taskId, 'BLOCKED', { actor: 'engine:recovery', reason: `${item.id} exhausted ${item.max_attempts} attempts (reconciled)` });
        actions.push({ action: 'task_blocked', task_id: taskId });
        partialNote(root, taskId);
      } catch { /* a concurrent or illegal transition is left as it is */ }
    }
    const after = settleWorkflowAfterBlock(root, { reason: `${item.id} (${item.check_id}) is BLOCKED after ${item.attempts.length} attempts (reconciled)` });
    if (after.state === 'BLOCKED') actions.push({ action: 'workflow_blocked', recovery_id: item.id });
  } else if (state.state === 'RECOVERING' && !items.some((i) => i.status === 'OPEN' || i.status === 'BLOCKED')) {
    setWorkflowState(root, 'VERIFYING', { actor: 'engine:recovery', reason: 'no unresolved recovery item (reconciled)' });
    actions.push({ action: 'workflow_verifying' });
  }
  return actions;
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
    return { evidence, recovery: null, concurrent: Boolean(evidence.concurrent), attribution: attributionOf(evidence) };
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
  // Only a real FAIL is an attempt: concurrent, environment and flaky results leave the item untouched.
  const attribution = attributionOf(evidence);
  const budget = attribution === 'real' ? recoveryBudget(root) : null;
  const { config } = loadConfig(root);
  let autoReopened = false;
  if (evidence.verdict !== 'PASS' && attribution !== 'real') {
    const note = attribution === 'concurrent' ? concurrentMessage(evidence) : `${attribution}: ${evidence.attribution_reason || 'not the code'}`;
    log(root, `#### ${open.id} · ${attribution} run (not an attempt) · ${evidence.verdict} · ${evidence.evidence_id} · ${evidence.finished_at}\n- ${note}`);
    return { evidence, recovery: loadRecovery(root).items.find((i) => i.id === open.id) || open, concurrent: Boolean(evidence.concurrent), attribution };
  }
  const item = updateJson(workspace(root).recovery, EMPTY, (data) => {
    const it = data.items.find((i) => i.id === open.id);
    it.attempts.push({ n, at: evidence.finished_at, evidence_id: evidence.evidence_id, verdict: evidence.verdict, fingerprint });
    if (evidence.verdict === 'PASS') {
      it.status = 'RESOLVED';
      it.resolved_at = evidence.finished_at;
    } else if (it.attempts.length >= it.max_attempts) {
      if (budget && (it.auto_reopens || 0) < budget.auto_reopen) {
        // Autopilot reopen: a fresh budget on the strongest model (models.recoveryLevel is already at the
        // top of the ladder after max_attempts failures; model_floor records the intent).
        it.auto_reopens = (it.auto_reopens || 0) + 1;
        it.max_attempts = it.attempts.length + config.max_recovery_attempts;
        it.model_floor = 'opus';
        it.notes.push({ at: evidence.finished_at, reopened_by: 'autopilot', auto_reopen: `${it.auto_reopens}/${budget.auto_reopen}` });
        autoReopened = true;
      } else {
        it.status = 'BLOCKED';
        it.escalated_at = evidence.finished_at;
      }
    }
    return structuredClone(it);
  });

  recoveryEvent(root, item, 'attempt');
  if (autoReopened) {
    recoveryEvent(root, item, 'auto_reopened');
    log(root, `#### ${item.id} · reopened by autopilot (${item.auto_reopens}/${budget.auto_reopen}) · ${evidence.finished_at}\n- New attempt budget: ${item.max_attempts}, strongest model (${item.model_floor}).`);
  }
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
  } else if (item.status === 'BLOCKED' && budget && item.task_ids.some((t) => autoReplanAllowed(root, t).allowed)) {
    // Autopilot re-plan: the tasks stop, the workflow keeps RECOVERING, and the orchestrator re-plans them
    // (`aieos autopilot replan <TASK> --reason ...`, then `plan check --submit` through the envelope).
    const replannable = item.task_ids.filter((t) => autoReplanAllowed(root, t).allowed);
    const states = loadState(root);
    for (const taskId of item.task_ids) {
      // Only a task that reported is blocked: a VERIFIED sibling keeps its state, a running task keeps running.
      if (taskState(states, taskId) !== 'REPORTED') continue;
      try {
        setTaskState(root, taskId, 'BLOCKED', { actor: 'engine:recovery', reason: `${item.id} exhausted its attempts; awaiting autopilot re-plan` });
        partialNote(root, taskId);
      } catch { /* terminal */ }
    }
    updateJson(workspace(root).recovery, EMPTY, (data) => {
      const it = data.items.find((i) => i.id === item.id);
      if (it) it.awaiting_replan = replannable;
    });
    item.awaiting_replan = replannable;
    recoveryEvent(root, item, 'awaiting_replan');
    // The re-plan keeps the workflow in recovery: it is never sent to AWAITING_APPROVAL here.
    ensureRecovering(root, `${item.id} awaiting autopilot re-plan`);
    log(root, [
      `#### ${item.id} · attempts exhausted — autopilot re-plan · ${item.escalated_at}`,
      `- ${checkId} still fails after ${item.attempts.length} attempts (${item.auto_reopens || 0} automatic reopen(s)).`,
      `- Re-plan ${replannable.join(', ')} (split or narrow it): \`aieos autopilot replan <TASK> --reason "..."\`, then \`aieos plan check --submit\`.`,
    ].join('\n'));
  } else if (item.status === 'BLOCKED') {
    const states = loadState(root);
    const blocked = item.task_ids.filter((taskId) => taskState(states, taskId) === 'REPORTED');
    for (const taskId of blocked) {
      try {
        setTaskState(root, taskId, 'BLOCKED', { actor: 'engine:recovery', reason: `${item.id} exhausted ${item.max_attempts} attempts` });
        partialNote(root, taskId);
      } catch { /* task already in a terminal state */ }
    }
    const { state: workflow } = settleWorkflowAfterBlock(root, { reason: `${item.id} (${checkId}) failed ${item.max_attempts} correction attempts` });
    log(root, [
      `#### ${item.id} · BLOCKED — escalated to developer · ${item.escalated_at}`,
      `- ${checkId} still fails after ${item.max_attempts} attempts. Reported tasks ${blocked.join(', ') || '—'} are BLOCKED; workflow ${workflow}.`,
      `- Diagnostic evidence preserved: ${item.attempts.map((a) => a.evidence_id).join(', ')}`,
      '- Developer action: investigate, then `aieos human reopen ' + item.id + ' --reason "..."` or re-plan.',
    ].join('\n'));
    if (budget) {
      // Autopilot budgets are spent: park the decision for the developer.
      const parked = park(root, {
        kind: 'recovery',
        summary: `${item.id}: ${checkId} still fails after ${item.attempts.length} attempts, ${item.auto_reopens || 0} automatic reopen(s) and the re-plan budget`,
        detail: { recovery_id: item.id, check_id: checkId, evidence: item.attempts.map((a) => a.evidence_id), excerpt: item.failure_excerpt },
        options: ['reopen', 'leave'],
        recommended: 'reopen',
        blocks: item.task_ids,
        key: `recovery:${item.id}`,
      });
      updateJson(workspace(root).recovery, EMPTY, (data) => {
        const it = data.items.find((i) => i.id === item.id);
        if (it) it.parked = parked.id;
      });
      item.parked = parked.id;
    }
  }
  renderRecovery(root);
  return { evidence, recovery: item, concurrent: false, attribution };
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

/**
 * Autopilot re-plan of one task (the orchestrator calls `aieos autopilot replan <TASK> --reason ...`).
 * Allowed only under a valid policy with auto_replan budget left for the task. Records the use, marks the
 * task's BLOCKED recovery items REPLANNED, puts the task back to READY, and keeps the workflow
 * RECOVERING (VERIFYING moves to it; IN_PROGRESS/INTEGRATING/READY go to AWAITING_APPROVAL) so the changed plan is
 * re-submitted through the envelope (`plan check --submit`) within the limits of lib/replanscope.mjs.
 * Over budget: the items stay BLOCKED, the workflow goes BLOCKED, and an inbox item is parked.
 */
export function recordAutoReplan(root, taskId, reason) {
  if (!reason || String(reason).trim().length < 5) throw new RuleError('A re-plan needs --reason (at least 5 characters)');
  const allowed = autoReplanAllowed(root, taskId);
  if (!allowed.allowed) {
    const blocked = loadRecovery(root).items.filter((i) => i.status === 'BLOCKED' && i.task_ids.includes(taskId));
    let parked = null;
    if (recoveryBudget(root) && blocked.length) {
      parked = park(root, {
        kind: 'recovery',
        summary: `${taskId}: re-plan budget spent (${allowed.used}/${allowed.budget}); ${blocked.map((i) => `${i.id} ${i.check_id}`).join(', ')} still failing`,
        detail: { task_id: taskId, recovery_ids: blocked.map((i) => i.id), reason },
        options: ['reopen', 'leave'],
        recommended: 'reopen',
        blocks: [taskId],
        key: `recovery:${blocked[0].id}`,
      });
      const state = loadState(root);
      if (!['BLOCKED', 'FAILED', 'COMPLETED'].includes(state.state)) {
        setWorkflowState(root, 'BLOCKED', { actor: 'engine:recovery', reason: `${taskId}: autopilot re-plan budget spent (${parked.id})` });
      }
    }
    return { ok: false, reason: allowed.reason, parked: parked?.id || null };
  }
  const at = nowIso();
  const items = updateJson(workspace(root).recovery, EMPTY, (data) => {
    data.replans = data.replans || [];
    const touched = data.items.filter((i) => i.status === 'BLOCKED' && i.task_ids.includes(taskId));
    data.replans.push({ task_id: taskId, at, reason: String(reason), recovery_ids: touched.map((i) => i.id), actor: 'autopilot' });
    for (const it of touched) {
      it.status = 'REPLANNED';
      it.notes.push({ at, replanned_by: 'autopilot', task_id: taskId, reason: String(reason) });
      delete it.awaiting_replan;
    }
    return touched.map((i) => i.id);
  });
  for (const id of items) appendEvent(root, 'recovery', { id, action: 'replanned', task_id: taskId });
  const states = loadState(root);
  if (['BLOCKED', 'FAILED'].includes(taskState(states, taskId))) {
    try { setTaskState(root, taskId, 'READY', { actor: 'autopilot', reason: `re-planned: ${reason}` }); } catch { /* ignore */ }
  }
  // Within the limits (lib/replanscope.mjs, checked at plan check --submit) the workflow stays RECOVERING and the
  // re-submitted plan goes through the envelope; from any other state it needs the developer's approval again.
  if (['RECOVERING', 'VERIFYING'].includes(states.state)) {
    if (states.state === 'VERIFYING') setWorkflowState(root, 'RECOVERING', { actor: 'autopilot', reason: `re-plan of ${taskId}: ${reason}` });
  } else if (['IN_PROGRESS', 'INTEGRATING', 'READY'].includes(states.state)) {
    setWorkflowState(root, 'AWAITING_APPROVAL', { actor: 'autopilot', reason: `re-plan of ${taskId}: ${reason}` });
  }
  log(root, `#### autopilot re-plan of ${taskId} (${allowed.used + 1}/${allowed.budget}) · ${at}\n- Reason: ${reason}\n- Items: ${items.join(', ') || '—'}. Re-submit with \`aieos plan check --submit\`.`);
  renderRecovery(root);
  return { ok: true, reason: `${taskId} re-planned (${allowed.used + 1}/${allowed.budget})`, recovery_ids: items, used: allowed.used + 1, budget: allowed.budget };
}

/**
 * Workflow state after recovery blocked tasks. The workflow stays RECOVERING while work outside the tasks of the BLOCKED
 * items can still run: a task outside that set that is PENDING, READY, IN_PROGRESS or REPORTED. It becomes BLOCKED only
 * when no lock is held, no task is READY or REPORTED, and nothing outside the blocked set can run. A VERIFYING workflow
 * moves to RECOVERING first. Terminal states (BLOCKED, FAILED, COMPLETED) are returned unchanged.
 * @param {string} root
 * @param {{ reason?: string }} [opts] reason recorded on the workflow transition
 * @returns {{ state: string | null }} the workflow state after the call (null without a workspace)
 */
export function settleWorkflowAfterBlock(root, { reason = '' } = {}) {
  const before = loadState(root);
  if (!before) return { state: null };
  if (['BLOCKED', 'FAILED', 'COMPLETED'].includes(before.state)) return { state: before.state };
  const blocked = new Set(loadRecovery(root).items.filter((i) => i.status === 'BLOCKED').flatMap((i) => i.task_ids || []));
  const { plan } = loadPlan(root);
  const ids = new Set([...(plan?.tasks || []).map((t) => t.task_id), ...Object.keys(before.tasks || {})]);
  const stateOf = (id) => taskState(before, id);
  const outsideRunnable = [...ids].some((id) => !blocked.has(id) && ['PENDING', 'READY', 'IN_PROGRESS', 'REPORTED'].includes(stateOf(id)));
  const readyOrReported = [...ids].some((id) => ['READY', 'REPORTED'].includes(stateOf(id)));
  const locked = loadLocks(root).locks.length > 0;
  if (before.state === 'VERIFYING') setWorkflowState(root, 'RECOVERING', { actor: 'engine:recovery', reason: reason || 'recovery blocked tasks' });
  if (outsideRunnable || readyOrReported || locked) return { state: loadState(root).state };
  setWorkflowState(root, 'BLOCKED', { actor: 'engine:recovery', reason: reason || 'nothing else can run' });
  return { state: 'BLOCKED' };
}
