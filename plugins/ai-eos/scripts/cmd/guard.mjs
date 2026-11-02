// `aieos guard explain`: show what the PreToolUse guards would decide for a command or a write,
// for a given actor, using exactly the hooks' evaluation. Read-only; works without a workspace.
import { UsageError } from '../lib/errors.mjs';
import { explainCommand, guardContext } from '../lib/guardctx.mjs';
import { loadReservations } from '../lib/adhoc.mjs';
import { loadLocks } from '../lib/locks.mjs';
import { canonicalPath, hasWorkspace, relToRoot } from '../lib/paths.mjs';
import { actorOf } from '../lib/policy.mjs';

const USAGE = 'Usage: aieos guard explain [--tool PowerShell] [--agent ai-eos:<agent>] [--task <TASK>] -- <command...>   (put -- before a command that has its own flags)\n' +
  '       aieos guard explain --write <path> [--agent ai-eos:<agent>] [--task <TASK>]';

function resolveActor(root, flags) {
  if (!flags.agent) return { actor: actorOf(null, null), note: 'main session (orchestrator)' };
  const agentType = String(flags.agent).startsWith('ai-eos:') || String(flags.agent).includes(':') ? String(flags.agent) : `ai-eos:${flags.agent}`;
  let agentId = 'explain';
  let note = `${agentType} (not bound to any task)`;
  if (flags.task && hasWorkspace(root)) {
    // A planned task binds through its lock; an ad-hoc ID (REPO-, PLANDR-, …) through its reservation.
    const lock = loadLocks(root).locks.find((l) => l.task_id === flags.task)
      || loadReservations(root).find((r) => r.id === flags.task);
    const kind = lock && !lock.task_id ? 'reserved' : 'locked';
    if (lock?.agent_id) {
      agentId = lock.agent_id;
      note = `${agentType} bound to ${flags.task}`;
    } else {
      note = `${agentType}; ${flags.task} is ${lock ? `${kind} but unclaimed` : 'neither locked nor reserved'}, so the agent counts as unbound`;
    }
  }
  return { actor: actorOf(agentType, agentId), note };
}

function describe(context) {
  return [
    `workspace: ${context.ws ? 'yes' : 'no (universal protections only)'}`,
    `workflow: ${context.workflowState || '—'} · plan active: ${context.planActive} · auto_allow: ${context.autoAllow} · plan covered: ${context.planCovered}`,
    `guards.concerns: ${context.config.guards?.concerns || 'ask'}`,
  ];
}

export async function run({ root, args, flags, out }) {
  const [sub, ...rest] = args;
  if (sub !== 'explain') throw new UsageError(USAGE);
  const { actor, note } = resolveActor(root, flags);
  if (flags.write) {
    const target = String(flags.write);
    const abs = canonicalPath(target.startsWith('/') || /^[A-Za-z]:/.test(target) ? target : `${root}/${target}`);
    const rel = relToRoot(abs, root);
    const context = guardContext(root, { actor, toolName: 'Write' });
    const d = context.writeCheck(rel, abs, false);
    const decision = d.decision || 'none';
    out.print(
      [`Write ${target} as ${note}: ${decision.toUpperCase()}${d.decision ? ` — ${d.reason}` : ' — no guard opinion; Claude Code permissions decide'}${d.tag ? ` [${d.tag}]` : ''}`, ...describe(context)].join('\n'),
      { ok: true, target: rel ?? abs, actor: note, decision: d.decision, reason: d.reason || null, tag: d.tag || null, context: describe(context) },
    );
    return 0;
  }
  const command = rest.join(' ').trim();
  if (!command) throw new UsageError(USAGE);
  const toolName = flags.tool ? String(flags.tool) : 'Bash';
  const r = explainCommand(root, command, { actor, toolName });
  const decision = r.decision || 'none';
  out.print(
    [`${toolName} \`${command}\` as ${note}: ${decision.toUpperCase()}${r.reasons?.length ? ` — ${r.reasons.join(' ')}` : ' — no guard opinion; Claude Code permissions decide'}${r.tags?.length ? ` [${r.tags.join(', ')}]` : ''}`,
      ...(r.claim ? [`claim: ${r.claim}`] : []), ...describe(r.context)].join('\n'),
    { ok: true, command, tool: toolName, actor: note, decision: r.decision, reasons: r.reasons || [], tags: r.tags || [], claim: r.claim || null, context: describe(r.context) },
  );
  return 0;
}
