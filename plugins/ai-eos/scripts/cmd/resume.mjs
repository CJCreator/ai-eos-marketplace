// aieos resume [--apply] [--json]: find (and with --apply free) the locks, reservations and IN_PROGRESS
// tasks a previous Claude Code session left behind when it died with its background subagents.
import { loadConfig } from '../lib/config.mjs';
import { UsageError } from '../lib/errors.mjs';
import { applyResume, resumeReport } from '../lib/resume.mjs';

const USAGE = 'Usage: aieos resume [--apply] [--force] [--json]';

export async function run({ root, args, flags, out }) {
  if (args.length) throw new UsageError(USAGE);
  let config;
  try { config = loadConfig(root).config; } catch { config = null; }
  // --force also releases locks of a previous session that are not stale yet (the operator has checked that session is gone).
  const opts = { staleMinutes: config?.stale_lock_minutes ?? 15, config, force: Boolean(flags.force) };
  const apply = Boolean(flags.apply);
  const result = apply ? applyResume(root, opts) : { ...resumeReport(root, opts), applied: false };

  const lines = [];
  lines.push(result.session_id
    ? `Current session ${result.session_id} (started ${result.session_started_at})`
    : 'No session recorded (engineering/.ai-eos/session.json); only stale locks are treated as orphaned.');
  if (result.orphans.length) {
    lines.push(`${apply ? 'Released' : 'Orphaned'} locks:`);
    for (const o of result.orphans) lines.push(`  ${o.task_id}${o.agent_id ? ` (agent ${o.agent_id})` : ''}: ${o.reason}`);
  }
  if (result.other_sessions.length) {
    const ids = [...new Set(result.other_sessions.map((o) => o.session_id))].join(', ');
    lines.push(`Kept (not stale; agents of session ${ids} may still be running): ${result.other_sessions.map((o) => o.task_id).join(', ')}. \`aieos resume --apply --force\` releases them if that session is gone.`);
  }
  if (result.reservations.length) lines.push(`${apply ? 'Released' : 'Orphaned'} reservations: ${result.reservations.join(', ')}`);
  if (result.tasks_in_progress_unlocked.length) lines.push(`IN_PROGRESS without a lock${apply ? ' (set back to READY)' : ''}: ${result.tasks_in_progress_unlocked.join(', ')}`);
  if (!result.actions.length) lines.push('Nothing to recover.');
  else if (!apply) lines.push('Run `aieos resume --apply` to release them and set their tasks back to READY, then re-dispatch.');
  else lines.push('Tasks are READY again; re-dispatch them.');
  if (apply) {
    for (const d of result.done) if (d.partial_work) lines.push(d.partial_work);
    if (result.reconciled?.length) lines.push(`Reconciled: ${result.reconciled.map((r) => [r.action, r.task_id ?? r.recovery_id].filter(Boolean).join(' ')).join(', ')}`);
  }
  const { kept, ...data } = result;
  out.print(lines.join('\n'), { ok: true, ...data, kept });
  return 0;
}
