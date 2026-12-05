// SubagentStop: enforce the agent report contract for AI-EOS agents and capture reports.
// The agent's ad-hoc reservation (adhoc.json, Q3) is released once it really stops, after its report.
import { releaseByAgent } from '../../scripts/lib/adhoc.mjs';
import { emit, hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace } from '../../scripts/lib/paths.mjs';
import { PLUGIN_PREFIX } from '../../scripts/lib/plan.mjs';
import { extractReport, normalizeReportPaths, rejectReport, storeReport, validateReport } from '../../scripts/lib/reports.mjs';
import { appendEvent } from '../../scripts/lib/events.mjs';

const FIELDS = 'task_id, agent, status, requirements_addressed, files_inspected, files_created, files_modified, implementation_summary, tests_executed, evidence, blockers, risks, handoff';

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
    let rejected = null;
    if (ws) {
      try {
        rejected = rejectReport(root, { message: input.last_assistant_message, errors, agentId: input.agent_id || null, agentType });
      } catch { /* the stop itself must still go through */ }
    }
    releaseOwn();
    emit({ systemMessage: `AI-EOS: ${agentType} stopped without a valid report (${errors[0]}).${rejected?.task_id ? ` ${rejected.task_id}${rejected.transition ? ' is FAILED and its lock released' : ' stays unverified'}; its final message is in ${rejected.file}.` : ' Its task stays unverified.'}` });
    return;
  }
  if (!ws) return;
  logStop();
  const result = storeReport(root, normalized, { agentId: input.agent_id, agentType });
  // A superseded report is kept in history only (the running agent owns the task): say so, do not claim a capture.
  const parts = [result.superseded
    ? `AI-EOS kept ${normalized.task_id} report (${normalized.status}) in history only: the task is held by another agent`
    : `AI-EOS captured ${normalized.task_id} report (${normalized.status})`];
  if (result.transition) parts.push(`task ${result.transition}${normalized.status === 'partial' ? ' (partial: it resumes with what this report covered)' : ''}`);
  if (result.findings_added.length) parts.push(`findings ${result.findings_added.join(', ')}`);
  const released = releaseOwn();
  if (released.length) parts.push(`reservation ${released.join(', ')} released`);
  emit({ systemMessage: parts.join(' · ') });
});
