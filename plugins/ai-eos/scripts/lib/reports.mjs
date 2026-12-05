// Agent report extraction, validation and persistence (driven by the SubagentStop hook).
import { appendEvent } from './events.mjs';
import { addFinding, loadFindings } from './findings.mjs';
import { atomicWrite, atomicWriteJson, nowIso } from './io.mjs';
import { recordUnattributedWrites } from './integration.mjs';
import { loadLocks, removeLock } from './locks.mjs';
import { relToRoot, workspace } from './paths.mjs';
import { loadPlan, PLUGIN_PREFIX, taskById } from './plan.mjs';
import { redact } from './secrets.mjs';
import { validateWith } from './schema.mjs';
import { noteAndLogPartial } from './snapshot.mjs';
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

/** A copy of `value` with every string passed through redact (agent prose may quote tokens it saw). */
export function redactDeep(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  return value;
}

/**
 * Persist a validated report, move the task to REPORTED/BLOCKED/FAILED (READY again for a partial report) and release its
 * lock. Returns a summary of what changed.
 *
 * Order matters for crash safety (a re-run of the same capture converges): the history copy first (always), then
 * the supersede check, then the live `<TASK>.json`, then the findings (idempotent), and only then the state
 * transition and the lock release. A crash before the transition leaves an IN_PROGRESS task with its lock, which
 * resume and the stale rule recover; it never leaves a REPORTED task holding a lock or findings lost.
 * Every string of the stored report and of its findings is redacted.
 */
export function storeReport(root, input, { agentId = null, agentType = null } = {}) {
  const ws = workspace(root);
  const report = redactDeep(input);
  const capturedAt = nowIso();
  const record = { ...report, _captured: { at: capturedAt, agent_id: agentId, agent_type: agentType } };
  atomicWriteJson(`${ws.reports}/history/${report.task_id}-${capturedAt.replace(/[:.]/g, '-')}.json`, record);

  const result = { task_id: report.task_id, transition: null, findings_added: [] };
  const { plan } = loadPlan(root);
  const task = taskById(plan, report.task_id);
  // A report from an agent whose lock was released (stale) and re-dispatched to another instance is
  // kept in history only: the running agent owns the task now, and its live report file is not touched.
  const current = task ? loadLocks(root).locks.find((l) => l.task_id === task.task_id) : null;
  // A report without an agent id (a SubagentStop payload may carry none) never takes over a lock another agent holds.
  if (task && current?.agent_id && current.agent_id !== agentId) {
    reportEvent(root, report, { agentId, agentType }, { transition: null, superseded: true });
    return { task_id: report.task_id, transition: null, findings_added: [], superseded: true };
  }
  atomicWriteJson(`${ws.reports}/${report.task_id}.json`, record);

  if (report.findings?.length) {
    const existing = loadFindings(root).findings;
    for (const f of report.findings) {
      const dup = existing.some((e) => e.title === f.title && e.file === (f.file || null) && e.line === (f.line || null));
      if (dup) continue;
      const added = addFinding(root, {
        severity: f.severity, title: f.title, source: `${report.agent}:${report.task_id}`, file: f.file,
        line: f.line, requirement_ids: f.requirement_ids || [], recommendation: f.recommendation,
      });
      existing.push(added);
      result.findings_added.push(added.id);
    }
  }
  // integration ledger hook: tree changes no hook record or report explains (formatters, codegen, installers) become a
  // finding. Runs while the task's lock is still held, so running locks count as suspects. Never changes the result.
  try {
    recordUnattributedWrites(root, { taskId: report.task_id, agentId, reportFiles: [...(report.files_created || []), ...(report.files_modified || [])] });
  } catch { /* observer only */ }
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
    if ((to === 'FAILED' || to === 'BLOCKED') && from === 'IN_PROGRESS') {
      try { noteAndLogPartial(root, task.task_id, `task ${to} by its report`); } catch { /* observer only */ }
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

const REJECTED_MAX_CHARS = 64 * 1024;

/**
 * An agent that stops for good (the contract block was already used once) without a valid report. The task is
 * found from the agent's own lock (`agent_id`), never from the id inside the unvalidated report. What the engine
 * does: persist the redacted final message to reports/rejected/<TASK>-<time>.md (so the work summary is not lost),
 * mark the task `report_invalid`, release the lock and move an IN_PROGRESS task to FAILED ("no valid report"), which
 * makes it re-dispatchable and lets `task revert` apply. Without a lock for the agent nothing but the file is written.
 * Returns { task_id, file, released, transition }.
 */
export function rejectReport(root, { message = '', errors = [], agentId = null, agentType = null } = {}) {
  const ws = workspace(root);
  const at = nowIso();
  const lock = agentId ? loadLocks(root).locks.find((l) => l.agent_id === agentId) : null;
  const taskId = lock?.task_id ?? null;
  const safe = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'unbound';
  const file = `${ws.reports}/rejected/${taskId ? safe(taskId) : `unbound-${safe(agentId)}`}-${at.replace(/[:.]/g, '-')}.md`;
  const text = redact(String(message ?? '')).slice(0, REJECTED_MAX_CHARS);
  atomicWrite(file, [
    `# Rejected final message of ${agentType || 'an agent'}${taskId ? ` for ${taskId}` : ''}`,
    '',
    `- stopped at: ${at}`,
    `- agent_id: ${agentId ?? 'unknown'}`,
    '- reasons:',
    ...errors.slice(0, 8).map((e) => `  - ${redact(String(e))}`),
    '',
    '---',
    '',
    text,
    '',
  ].join('\n'));
  const out = { task_id: taskId, file: relToRoot(file, root) ?? file, released: false, transition: null };
  if (!taskId) return out;
  const from = taskState(loadState(root), taskId);
  if (from === 'IN_PROGRESS') {
    setTaskState(root, taskId, 'FAILED', {
      actor: 'hook:subagent-stop', reason: `agent stopped without a valid report (${redact(String(errors[0] ?? '')).slice(0, 120)})`,
      extra: { report_invalid: true },
    });
    out.transition = `${from} -> FAILED`;
  } else {
    setTaskState(root, taskId, from, { actor: 'hook:subagent-stop', reason: 'report invalid', extra: { report_invalid: true } });
  }
  out.released = removeLock(root, taskId);
  if (out.transition) {
    try { noteAndLogPartial(root, taskId, 'task FAILED: no valid report'); } catch { /* observer only */ }
  }
  return out;
}
