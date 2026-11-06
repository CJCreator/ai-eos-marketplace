// SubagentStop: enforce the agent report contract for AI-EOS agents and capture reports.
// The agent's ad-hoc reservation (adhoc.json, Q3) is released once it really stops, after its report.
// An agent that stops without a valid report is given one retry (the block below). If it stops invalid again, its
// task lock is released: an IN_PROGRESS task goes back to READY flagged `report_invalid` (the loop re-dispatches it
// once). Failing again after that flag BLOCKs the task and opens an `unblock` inbox item for the developer.
import { releaseByAgent } from '../../scripts/lib/adhoc.mjs';
import { appendEvent } from '../../scripts/lib/events.mjs';
import { emit, hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { openItem } from '../../scripts/lib/inbox.mjs';
import { updateJson } from '../../scripts/lib/io.mjs';
import { loadLocks, lockForAgent, removeLock } from '../../scripts/lib/locks.mjs';
import { hasWorkspace, workspace } from '../../scripts/lib/paths.mjs';
import { PLUGIN_PREFIX } from '../../scripts/lib/plan.mjs';
import { extractReport, normalizeReportPaths, storeReport, validateReport } from '../../scripts/lib/reports.mjs';
import { loadState, setTaskState, taskState } from '../../scripts/lib/state.mjs';

const FIELDS = 'task_id, agent, status, requirements_addressed, files_inspected, files_created, files_modified, implementation_summary, tests_executed, evidence, blockers, risks, handoff';
const DECISION_REF = /\bD-[0-9]{3,}\b/;

/**
 * The agent of this stop gave no valid report and is not going to: release its task lock. An IN_PROGRESS task goes back
 * to READY flagged `report_invalid` (one re-dispatch), or to BLOCKED with an `unblock` inbox item when it was flagged
 * already. Returns 'READY', 'BLOCKED' or null (no change: the lock already belongs to another instance).
 */
function abandonAttempt(root, taskId, agentId) {
  const lock = loadLocks(root).locks.find((l) => l.task_id === taskId);
  // A lock already re-dispatched to another agent instance belongs to that instance now.
  if (lock?.agent_id && agentId && lock.agent_id !== agentId) return null;
  const state = loadState(root);
  const flagged = state?.tasks?.[taskId]?.report_invalid === true;
  let outcome = null;
  if (taskState(state, taskId) === 'IN_PROGRESS') {
    outcome = flagged ? 'BLOCKED' : 'READY';
    setTaskState(root, taskId, outcome, {
      actor: 'hook:subagent-stop',
      reason: flagged ? 'no valid report twice; blocked' : 'no valid report; re-dispatch once',
      extra: { report_invalid: true },
    });
  } else {
    updateJson(workspace(root).state, null, (s) => {
      if (s?.tasks?.[taskId]) s.tasks[taskId].report_invalid = true;
    });
  }
  removeLock(root, taskId);
  if (outcome === 'BLOCKED') {
    openItem(root, {
      kind: 'unblock',
      summary: `${taskId}: the agent gave no valid report twice; the task is blocked`,
      detail: 'Check the agent and its task packet, then unblock the task (it is re-dispatched) or leave it blocked.',
      options: ['unblock', 'leave'],
      blocks: [taskId],
    });
  }
  return outcome;
}

runHook('subagent-stop', async (input) => {
  const agentType = input.agent_type || '';
  if (!agentType.startsWith(PLUGIN_PREFIX)) return;
  const root = hookRoot(input);
  const ws = hasWorkspace(root);

  const { report, error } = extractReport(input.last_assistant_message);
  const normalized = report ? normalizeReportPaths(root, report) : null;
  const errors = normalized ? validateReport(normalized, agentType) : [error];
  // Concurrency report observer: the agent really stops on every path except the one-time block
  // below (it keeps running to fix its report), so only those paths log the stop.
  const logStop = () => {
    if (!ws) return;
    try {
      appendEvent(root, 'agent', { action: 'stop', agent_type: agentType, agent_id: input.agent_id || null, task_id: (normalized ?? report)?.task_id ?? null });
    } catch { /* observer only */ }
  };

  // Release the stopping agent's reservation; never changes the hook's result.
  const releaseOwn = () => {
    if (!ws || !input.agent_id) return [];
    try { return releaseByAgent(root, input.agent_id); } catch { return []; }
  };

  // The task this agent holds: the lock bound to it by `aieos claim` is the truth, the report's task_id the fallback.
  const heldTask = () => {
    if (!ws) return null;
    const lock = input.agent_id ? lockForAgent(loadLocks(root), input.agent_id) : null;
    return lock?.task_id ?? report?.task_id ?? null;
  };

  if (errors.length) {
    if (ws) {
      try {
        // Live view observer (the valid case is logged by storeReport). Never changes the result.
        appendEvent(root, 'report', {
          task_id: report?.task_id ?? null,
          agent_id: input.agent_id || null,
          agent_type: agentType,
          status: null,
          valid: false,
          transition: null,
          superseded: false,
          errors: errors.slice(0, 3),
        });
      } catch { /* observer only */ }
    }
    if (!input.stop_hook_active) {
      emit({
        decision: 'block',
        reason: `AI-EOS report contract not met for ${agentType}:\n- ${errors.slice(0, 8).join('\n- ')}\n` +
          `End your final message with ONE fenced \`\`\`json block matching agent-report.schema.json (${FIELDS}). ` +
          'Report only tests you actually ran.',
      });
      return;
    }
    logStop();
    const taskId = heldTask();
    const outcome = taskId ? abandonAttempt(root, taskId, input.agent_id) : null;
    releaseOwn();
    const after = outcome === 'READY'
      ? ' Its lock is released and the task is back to READY (re-dispatched once).'
      : outcome === 'BLOCKED'
        ? ' Its task is BLOCKED; an unblock item is in the decision inbox.'
        : ' Its task stays unverified.';
    emit({ systemMessage: `AI-EOS: ${agentType} stopped without a valid report (${errors[0]}).${after}` });
    return;
  }
  if (!ws) return;
  logStop();
  const result = storeReport(root, normalized, { agentId: input.agent_id, agentType });
  const parts = [`AI-EOS captured ${normalized.task_id} report (${normalized.status})`];
  if (result.transition) parts.push(`task ${result.transition}`);
  if (result.findings_added.length) parts.push(`findings ${result.findings_added.join(', ')}`);
  // A block must name the decision that resolves it (D-NNN in the decision inbox); otherwise it parks the task in
  // an unblock item of its own.
  if (normalized.status === 'blocked' && !result.superseded && !DECISION_REF.test((normalized.blockers || []).join(' '))) {
    const item = openItem(root, {
      kind: 'unblock',
      summary: `${normalized.task_id}: blocked without a decision reference`,
      detail: (normalized.blockers || []).join('; ') || null,
      options: ['unblock', 'leave'],
      blocks: [normalized.task_id],
    });
    parts.push(`unblock item ${item.id} opened`);
  }
  const released = releaseOwn();
  if (released.length) parts.push(`reservation ${released.join(', ')} released`);
  emit({ systemMessage: parts.join(' · ') });
});
