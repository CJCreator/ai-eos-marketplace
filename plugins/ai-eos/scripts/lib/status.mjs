// Workflow status summary shared by `aieos state get`, SessionStart and completion reports.
import { approvalStatus } from './approvals.mjs';
import { autopilotStatus } from './autopilot.mjs';
import { latestByCheck, listEvidence } from './checks.mjs';
import { loadConfig } from './config.mjs';
import { openBlockers } from './findings.mjs';
import { formatDuration } from './estimate.mjs';
import { annotateLocks } from './locks.mjs';
import { writeSection } from './markers.mjs';
import { workspace } from './paths.mjs';
import { loadPlan } from './plan.mjs';
import { syncApprovalState } from './preconditions.mjs';
import { unresolved } from './recovery.mjs';
import { loadState, taskState, TASK_STATES } from './state.mjs';

export function readyTasks(plan, state, locks) {
  if (!plan?.tasks) return [];
  const locked = new Set(locks.locks.map((l) => l.task_id));
  return plan.tasks
    .filter((t) => ['PENDING', 'READY', 'FAILED'].includes(taskState(state, t.task_id)))
    .filter((t) => !locked.has(t.task_id))
    .filter((t) => t.depends_on.every((d) => taskState(state, d) === 'VERIFIED'))
    .map((t) => t.task_id);
}

export function buildStatus(root, { sync = true } = {}) {
  const changes = sync ? syncApprovalState(root) : [];
  const state = loadState(root);
  const { config, errors: configErrors } = loadConfig(root);
  const { plan } = loadPlan(root);
  const locks = { locks: annotateLocks(root, { staleMinutes: config.stale_lock_minutes, config, plan }) };
  const counts = Object.fromEntries(TASK_STATES.map((s) => [s, 0]));
  for (const t of plan?.tasks || []) counts[taskState(state, t.task_id)]++;
  const latest = [...latestByCheck(listEvidence(root)).values()];
  const verdicts = {};
  for (const e of latest) verdicts[e.verdict] = (verdicts[e.verdict] || 0) + 1;
  let autopilotValid = false;
  try { autopilotValid = autopilotStatus(root).valid === true; } catch { autopilotValid = false; }
  const channels = Array.isArray(config.notify?.channels) ? config.notify.channels.length : 0;
  return {
    workflow_id: state.workflow_id,
    state: state.state,
    updated_at: state.updated_at,
    changes,
    config_errors: configErrors,
    require_plan_approval: config.require_plan_approval,
    plan: { present: Boolean(plan), tasks: plan?.tasks?.length || 0 },
    plan_approval: plan ? approvalStatus(root, 'plan') : null,
    tasks: counts,
    ready: readyTasks(plan, state, locks),
    locks: locks.locks.map((l) => ({
      task_id: l.task_id, agent: l.agent, bound: Boolean(l.agent_id), idle_minutes: l.idle_minutes, stale: l.stale,
      elapsed_minutes: l.elapsed_minutes, estimate_ms: l.estimate_ms, overdue: l.overdue,
    })),
    overdue: locks.locks.filter((l) => l.overdue).map((l) => l.task_id),
    checks: verdicts,
    failing_checks: latest.filter((e) => e.verdict === 'FAIL').map((e) => `${e.check_id} (${e.evidence_id})`),
    recoveries: unresolved(root).map((i) => `${i.id} ${i.status} ${i.check_id} ${i.attempts.length}/${i.max_attempts}`),
    blockers: openBlockers(root).map((f) => `${f.id} ${f.title}`),
    release: state.release,
    autopilot_valid: autopilotValid,
    notify: { channels },
    progress: state.progress ? { percent: state.progress.percent, phase: state.progress.phase, at: state.progress.at, eta_ms: state.progress.eta_ms ?? null } : null,
    recent: state.history.slice(-3),
  };
}

export const NOTIFY_WARNING = 'Warning: autopilot is approved but no notification channel is configured: parked decisions will wait silently — run `aieos notify detect --write`';

export function renderStatus(s) {
  const lines = [
    `AI-EOS workflow ${s.workflow_id}: ${s.state}`,
    ...(s.progress ? [`Progress: ${s.progress.percent} % (phase ${s.progress.phase})${Number.isFinite(s.progress.eta_ms) && s.progress.eta_ms > 0 ? `, ${formatDuration(s.progress.eta_ms)} left (estimate)` : ''}`] : []),
    s.plan.present
      ? `Plan: ${s.plan.tasks} task(s); approval ${s.require_plan_approval ? (s.plan_approval?.valid ? 'VALID' : `NOT VALID (${s.plan_approval?.reason})`) : 'not required'}`
      : 'Plan: none yet',
    `Tasks: ${Object.entries(s.tasks).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || '—'}`,
    `Ready to dispatch: ${s.ready.join(', ') || '—'}`,
    `In progress (locked): ${s.locks.map((l) => `${l.task_id}${l.bound ? '' : ' (unclaimed)'}${l.stale ? ` (STALE: idle ${l.idle_minutes}m; \`aieos lock release --stale\`)` : ''}${l.overdue ? ` (OVERDUE: running ${l.elapsed_minutes}m, estimate ${Math.round(l.estimate_ms / 60000)}m)` : ''}`).join(', ') || '—'}`,
    `Checks (latest): ${Object.entries(s.checks).map(([k, n]) => `${k} ${n}`).join(', ') || 'none run'}`,
  ];
  if (s.failing_checks.length) lines.push(`Failing: ${s.failing_checks.join(', ')}`);
  if (s.recoveries.length) lines.push(`Recovery: ${s.recoveries.join('; ')}`);
  if (s.blockers.length) lines.push(`Open blocker findings: ${s.blockers.join('; ')}`);
  if (s.release.status !== 'NOT_STARTED') lines.push(`Release: ${s.release.status}${s.release.version ? ` (${s.release.version})` : ''}`);
  lines.push(`Notifications: ${s.notify?.channels ?? 0} channel(s)`);
  if (s.autopilot_valid && !s.notify?.channels) lines.push(NOTIFY_WARNING);
  if (s.config_errors.length) lines.push(`Config errors (defaults in use): ${s.config_errors.join('; ')}`);
  for (const c of s.changes) lines.push(`Note: ${c}`);
  return lines.join('\n');
}

export function writeStatusSection(root, s) {
  writeSection(workspace(root).md('progress.md'), 'status', `Updated ${new Date().toISOString()}\n\n\`\`\`text\n${renderStatus(s)}\n\`\`\``);
}
