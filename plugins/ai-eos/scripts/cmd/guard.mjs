// `aieos guard explain`: show what the PreToolUse guards would decide for a command or a write,
// for a given actor, using exactly the hooks' evaluation, and then the autopilot step the hooks apply
// to an ask (lib/guardctx.mjs applyAutopilot). Read-only; works without a workspace.
import { UsageError } from '../lib/errors.mjs';
import { autopilotStatus, NEVER_TAGS } from '../lib/autopilot.mjs';
import { matchAny } from '../lib/glob.mjs';
import { addedPackages, applyConfigGate, explainCommand, guardContext, insideEnvelope, NEVER_CATEGORIES } from '../lib/guardctx.mjs';
import { grantMatches, loadInbox, SIMILAR_OPTION, similarOf } from '../lib/inbox.mjs';
import { loadReservations } from '../lib/adhoc.mjs';
import { loadLocks } from '../lib/locks.mjs';
import { canonicalPath, hasWorkspace, relToRoot } from '../lib/paths.mjs';
import { actorOf, NOCASE } from '../lib/policy.mjs';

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
    `workflow: ${context.workflowState || '—'} · plan active: ${context.planActive} · allow mode: ${context.allowMode} (auto_allow: ${JSON.stringify(context.config.auto_allow)}) · plan covered: ${context.planCovered}`,
    `guards.concerns: ${context.config.guards?.concerns || 'ask'}`,
    ...(context.configInvalid ? [`CONFIG INVALID: ${context.configErrors.slice(0, 3).join('; ')} (guards run on defaults plus the readable guard lists; only engine commands pass without asking)`] : []),
  ];
}

// ---------------------------------------------------------------- autopilot step (dry run)
// applyAutopilot consumes one-shot grants, counts feature-grant uses and opens inbox items, so explain
// cannot call it. autopilotStep reproduces its decision path step by step from the same exported pieces
// (insideEnvelope, NEVER_CATEGORIES + NEVER_TAGS, grantMatches, similarOf) and only reads inbox.json.
// Keep it in step with applyAutopilot; tests/unit/guard-explain.test.mjs compares the two.

const ANCHORED = { anchored: true, nocase: NOCASE };

function safeStatus(root) {
  try {
    return autopilotStatus(root) || { valid: false, reason: 'no autopilot status' };
  } catch (e) {
    return { valid: false, reason: `autopilot status unreadable (${e.message})` };
  }
}

/**
 * The autopilot step for a finalized guard decision, without side effects:
 * { valid, step, category, categories, grant, would_park, decision, reason }.
 * step: 'no_policy' | 'allow_envelope' | 'never_list' | 'grant_once' | 'grant_feature' | 'would_park', or null when
 * a valid policy has nothing to route (the base decision is not an ask).
 */
export function autopilotStep(root, result, { context, actor, toolName = 'Bash', key, subject, rel = null, command: cmd = null }) {
  const base = result?.decision || null;
  const out = { valid: false, step: 'no_policy', category: null, categories: [], grant: null, would_park: null, decision: base, reason: null };
  if (!context?.ws) return { ...out, reason: 'no AI-EOS workspace' };
  const status = safeStatus(root);
  if (!status.valid) return { ...out, reason: status.reason || 'no valid autopilot policy' };
  out.valid = true;
  if (base !== 'ask') return { ...out, step: null, reason: `the base decision is ${base || 'none'}; autopilot routes only an ask` };
  const ap = status.policy || context.config?.autopilot || {};
  const isCommand = Array.isArray(result.reasons);
  const concerns = isCommand
    ? (result.concerns?.length ? result.concerns : (result.tags || ['other']).map((t) => ({ category: t, reason: result.reasons.join(' '), paths: null })))
    : [{ category: result.category || result.tag || 'other', reason: result.reason, paths: rel ? [rel] : null }];
  const categories = [...new Set(concerns.map((c) => c.category))];
  out.categories = categories;
  out.category = categories.join(', ');
  const never = new Set([...NEVER_CATEGORIES, ...(Array.isArray(NEVER_TAGS) ? NEVER_TAGS : [...(NEVER_TAGS || [])])]);
  const neverHit = concerns.find((c) => never.has(c.category) || never.has(String(c.category).split(':')[0]));
  if (neverHit) return { ...out, step: 'never_list', category: neverHit.category, decision: 'ask', reason: `${neverHit.category} is on the never-list: the prompt always reaches the developer` };
  const command = cmd ?? (isCommand && typeof key === 'string' && key.startsWith('command:') ? key.slice('command:'.length) : null);
  const workflowId = context.state?.workflow_id || null;
  const env = { tasks: context.tasks || [], command, added: addedPackages(root, workflowId) };
  if (concerns.every((c) => insideEnvelope(c, ap, env))) {
    return { ...out, step: 'allow_envelope', decision: 'allow', reason: `inside the approved autopilot envelope (${out.category})` };
  }
  const inbox = loadInbox(root);
  const once = key ? inbox.items.find((i) => i.grant && i.grant.key === key && !i.grant.used_at) : null;
  if (once) return { ...out, step: 'grant_once', grant: once.id, decision: 'allow', reason: `allowed once by the developer's answer to ${once.id} (the next call uses it up)` };
  const outside = concerns.filter((c) => !insideEnvelope(c, ap, env));
  const forbidden = Array.isArray(ap?.forbidden_paths) ? ap.forbidden_paths.map(String) : [];
  const inForbidden = (c) => forbidden.length > 0 && (c.paths || []).some((p) => typeof p === 'string' && matchAny(p, forbidden, ANCHORED));
  const anyForbidden = outside.some(inForbidden);
  if (!anyForbidden && workflowId && outside.length) {
    const used = [];
    for (const c of outside) {
      const g = inbox.grants.find((x) => grantMatches(x, c, { command, workflowId, nocase: NOCASE }));
      if (!g) { used.length = 0; break; }
      if (!used.includes(g.id)) used.push(g.id);
    }
    if (used.length) return { ...out, step: 'grant_feature', grant: used.join(', '), decision: 'allow', reason: `allowed for this feature by the developer's allow-similar (${used.join(', ')})` };
  }
  let similar = null;
  if (workflowId && !anyForbidden) {
    const descs = outside.map((c) => similarOf(c, { command, never }));
    if (descs.length && descs.every(Boolean) && descs.every((d) => JSON.stringify(d) === JSON.stringify(descs[0]))) similar = descs[0];
  }
  const reasonText = isCommand ? result.reasons.join(' ') : result.reason;
  const existing = key ? inbox.items.find((i) => i.status === 'open' && i.key === key) : null;
  const wouldPark = {
    kind: 'permission',
    summary: existing ? existing.summary : `${toolName} ${subject}: ${reasonText}`.slice(0, 400),
    options: existing ? existing.options : (similar ? ['allow', SIMILAR_OPTION, 'deny'] : ['allow', 'deny']),
    similar,
    reuses: existing ? existing.id : null,
  };
  return {
    ...out, step: 'would_park', decision: 'deny', would_park: wouldPark,
    reason: existing ? `would be parked on the open item ${existing.id} (same call)` : 'would be parked as a new inbox item and denied meanwhile',
  };
}

function autopilotLine(a) {
  switch (a.step) {
    case 'no_policy': return `autopilot: off (${a.reason})`;
    case 'never_list': return `autopilot: ASK stays: never-list category ${a.category}`;
    case 'allow_envelope': return `autopilot: ALLOW: inside the approved envelope (${a.category})`;
    case 'grant_once': return `autopilot: ALLOW once: one-shot grant from ${a.grant} (unused; the next matching call uses it up)`;
    case 'grant_feature': return `autopilot: ALLOW: feature grant ${a.grant} (allow-similar, ${a.category})`;
    case 'would_park': {
      const p = a.would_park;
      return `autopilot: would PARK (${a.category}) ${p.reuses ? `on the open item ${p.reuses}` : 'as a new permission item'}: "${p.summary}" · options ${p.options.join(' | ')}`;
    }
    default: return `autopilot: not applied (${a.reason})`;
  }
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
    const d = applyConfigGate({ ...(context.writeCheck(rel, abs, false) || { decision: null }), reason: context.writeCheck(rel, abs, false)?.reason ?? '' }, context);
    const decision = d.decision || 'none';
    const key = rel ?? abs;
    const autopilot = autopilotStep(root, d, { context, actor, toolName: 'Write', key: `write:${key}`, subject: key, rel });
    out.print(
      [`Write ${target} as ${note}: ${decision.toUpperCase()}${d.decision ? ` — ${d.reason}` : ' — no guard opinion; Claude Code permissions decide'}${d.tag ? ` [${d.tag}]` : ''}`, autopilotLine(autopilot), ...describe(context)].join('\n'),
      { ok: true, target: rel ?? abs, actor: note, decision: d.decision, reason: d.reason || null, tag: d.tag || null, autopilot, context: describe(context) },
    );
    return 0;
  }
  const command = rest.join(' ').trim();
  if (!command) throw new UsageError(USAGE);
  const toolName = flags.tool ? String(flags.tool) : 'Bash';
  const explained = explainCommand(root, command, { actor, toolName });
  const r = { ...applyConfigGate(explained, explained.context), context: explained.context };
  const decision = r.decision || 'none';
  const autopilot = autopilotStep(root, r, { context: r.context, actor, toolName, key: `command:${command}`, subject: `\`${command.slice(0, 160)}\`` });
  out.print(
    [`${toolName} \`${command}\` as ${note}: ${decision.toUpperCase()}${r.reasons?.length ? ` — ${r.reasons.join(' ')}` : ' — no guard opinion; Claude Code permissions decide'}${r.tags?.length ? ` [${r.tags.join(', ')}]` : ''}`,
      ...(r.claim ? [`claim: ${r.claim}`] : []), autopilotLine(autopilot), ...describe(r.context)].join('\n'),
    { ok: true, command, tool: toolName, actor: note, decision: r.decision, reasons: r.reasons || [], tags: r.tags || [], claim: r.claim || null, autopilot, context: describe(r.context) },
  );
  return 0;
}
