// Agent report extraction, validation and persistence (driven by the SubagentStop hook).
import { appendEvent } from './events.mjs';
import { addFinding, loadFindings } from './findings.mjs';
import { atomicWriteJson, nowIso } from './io.mjs';
import { loadLocks, removeLock } from './locks.mjs';
import { relToRoot, workspace } from './paths.mjs';
import { loadPlan, PLUGIN_PREFIX, taskById } from './plan.mjs';
import { validateWith } from './schema.mjs';
import { loadState, setTaskState, taskState } from './state.mjs';

const FENCE = /```[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)```/g;

/** Return the last fenced JSON block that parses to an object with task_id and agent. */
export function extractReport(message) {
  const blocks = [...String(message ?? '').matchAll(FENCE)].map((m) => m[1]);
  if (!blocks.length) return { report: null, error: 'No fenced ```json block found in the final message' };
  let parseError = null;
  for (let i = blocks.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(blocks[i]);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && 'task_id' in obj && 'agent' in obj) {
        return { report: obj, error: null };
      }
    } catch (err) {
      parseError = err.message;
    }
  }
  return {
    report: null,
    error: parseError ? `The final fenced json block is not valid JSON: ${parseError}` : 'No fenced json block contains "task_id" and "agent"',
  };
}

/** Normalize paths to project-relative POSIX form so traces are comparable. */
export function normalizeReportPaths(root, report) {
  const fix = (list) => (list || []).map((p) => relToRoot(p, root) ?? String(p).replace(/\\/g, '/'));
  return {
    ...report,
    files_inspected: fix(report.files_inspected),
    files_created: fix(report.files_created),
    files_modified: fix(report.files_modified),
  };
}

export function validateReport(report, agentType) {
  const errors = validateWith('agent-report', report);
  if (agentType && agentType.startsWith(PLUGIN_PREFIX) && report.agent !== agentType.slice(PLUGIN_PREFIX.length)) {
    errors.push(`/agent: report says "${report.agent}" but was produced by ${agentType}`);
  }
  return errors;
}

// A partial report means "not finished, try again": the task goes back to READY and the next attempt is told what
// this one covered (state extra `previous_report`, rendered into the packet by lib/packet.mjs). The report stays in history.
const STATUS_TO_TASK = { completed: 'REPORTED', partial: 'READY', blocked: 'BLOCKED', failed: 'FAILED' };

/**
 * Persist a validated report, move the task to REPORTED/BLOCKED/FAILED and release its
 * lock. Returns a summary of what changed.
 */
export function storeReport(root, report, { agentId = null, agentType = null } = {}) {
  const ws = workspace(root);
  const capturedAt = nowIso();
  const record = { ...report, _captured: { at: capturedAt, agent_id: agentId, agent_type: agentType } };
  atomicWriteJson(`${ws.reports}/${report.task_id}.json`, record);
  atomicWriteJson(`${ws.reports}/history/${report.task_id}-${capturedAt.replace(/[:.]/g, '-')}.json`, record);

  const result = { task_id: report.task_id, transition: null, findings_added: [] };
  const { plan } = loadPlan(root);
  const task = taskById(plan, report.task_id);
  // A report from an agent whose lock was released (stale) and re-dispatched to another instance is
  // kept in history only: the running agent owns the task now.
  const current = task ? loadLocks(root).locks.find((l) => l.task_id === task.task_id) : null;
  if (task && current?.agent_id && agentId && current.agent_id !== agentId) {
    reportEvent(root, report, { agentId, agentType }, { transition: null, superseded: true });
    return { task_id: report.task_id, transition: null, findings_added: [], superseded: true };
  }
  if (task) {
    const state = loadState(root);
    const from = taskState(state, task.task_id);
    const to = STATUS_TO_TASK[report.status];
    if (from === 'IN_PROGRESS' && to) {
      const extra = { report_captured_at: capturedAt, report_invalid: false };
      if (report.status === 'partial') extra.previous_report = { status: 'partial', covered: String(report.implementation_summary ?? '').slice(0, 800) };
      setTaskState(root, task.task_id, to, {
        actor: `hook:subagent-stop`,
        reason: `report status ${report.status}`,
        extra,
      });
      result.transition = `${from} -> ${to}`;
    }
    removeLock(root, task.task_id);
  }

  if (report.findings?.length) {
    const existing = loadFindings(root).findings;
    for (const f of report.findings) {
      const dup = existing.some((e) => e.title === f.title && e.file === (f.file || null) && e.line === (f.line || null));
      if (dup) continue;
      const added = addFinding(root, {
        severity: f.severity, title: f.title, source: `${report.agent}:${report.task_id}`, file: f.file,
        line: f.line, requirement_ids: f.requirement_ids || [], recommendation: f.recommendation,
      });
      result.findings_added.push(added.id);
    }
  }
  reportEvent(root, report, { agentId, agentType }, { transition: result.transition, superseded: false });
  return result;
}

function reportEvent(root, report, { agentId, agentType }, { transition, superseded }) {
  appendEvent(root, 'report', {
    task_id: report.task_id, agent_id: agentId, agent_type: agentType || `${PLUGIN_PREFIX}${report.agent}`,
    status: report.status, valid: true, transition, superseded,
  });
}
