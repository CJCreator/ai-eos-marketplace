// `aieos autopilot propose|status|evaluate|replan`. There is deliberately no `approve`: the envelope is
// approved only by the developer typing /ai-eos:decide approve autopilot (UserPromptExpansion hook).
import { autopilotStatus, autoReplanAllowed, DECIDE_LINE, evaluatePlan, proposeAutopilot } from '../lib/autopilot.mjs';
import { loadConfig } from '../lib/config.mjs';
import { planEstimate, taskMinutes } from '../lib/estimate.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { loadPlan } from '../lib/plan.mjs';
import { recordAutoReplan } from '../lib/recovery.mjs';

const USAGE = 'Usage: aieos autopilot propose [--json] | status [--json] | evaluate [--json] | replan <TASK> --reason <text> [--json]\n'
  + `(the envelope is approved only by the developer typing ${DECIDE_LINE})`;

function statusLine(s) {
  if (s.valid) return `autopilot ✓ ${s.reason}`;
  if (!s.present) return `autopilot — absent: ${s.reason}`;
  return `autopilot ✗ ${s.reason}`;
}

function publicStatus(s) {
  return { present: s.present, enabled: s.enabled, approved: s.approved, valid: s.valid, reason: s.reason, approval: s.approval, hash: s.hash, errors: s.errors, policy: s.policy };
}

export async function run({ root, args, flags, out }) {
  const [sub = 'status', taskId] = args;
  const { config, errors } = loadConfig(root);

  if (sub === 'status') {
    const s = autopilotStatus(root);
    const lines = [statusLine(s)];
    if (s.policy) {
      lines.push(
        `  allowed:   ${(s.policy.allowed_paths || []).join(', ') || '—'}`,
        `  forbidden: ${(s.policy.forbidden_paths || []).length} pattern(s)`,
        `  limits:    ${s.policy.max_tasks} tasks, ${s.policy.max_estimate_minutes} min; recovery ${JSON.stringify(s.policy.recovery || {})}`,
      );
      if (!s.valid && s.enabled) lines.push(`  → ${DECIDE_LINE}`);
    }
    out.print(lines.join('\n'), publicStatus(s));
    return 0;
  }

  if (sub === 'propose') {
    if (errors.length) throw new RuleError(`ai-eos.config.json is invalid; fix it before proposing the envelope`, errors);
    const r = proposeAutopilot(root, { config });
    const head = !r.previous
      ? 'Proposed the autopilot envelope in engineering/ai-eos.config.json → autopilot'
      : r.hash_changed ? 'Updated the autopilot envelope (changes below)' : 'The autopilot envelope is unchanged';
    const lines = [
      head,
      ...(r.diff.length && r.previous ? ['', 'Diff:', ...r.diff.map((d) => `  ${d}`)] : []),
      '',
      'Summary:',
      ...r.block.summary.map((l) => `  - ${l}`),
    ];
    if (r.approval_voided) lines.push('', 'The change voids the earlier approval.');
    const s = autopilotStatus(root);
    if (!s.valid) lines.push('', `Review the autopilot envelope in engineering/ai-eos.config.json (summary above). To approve it, type ${DECIDE_LINE}`);
    out.print(lines.join('\n'), {
      ok: true, changed: r.changed, hash_changed: r.hash_changed, diff: r.diff, approval_voided: r.approval_voided,
      autopilot: r.block, hash: r.hash, facts: r.facts, status: publicStatus(s), next: s.valid ? null : DECIDE_LINE,
    });
    return 0;
  }

  if (sub === 'evaluate') {
    const s = autopilotStatus(root);
    const { plan } = loadPlan(root);
    const estimate = plan?.tasks?.length ? planEstimate({ tasks: plan.tasks.filter((t) => t && typeof t.task_id === 'string') }, taskMinutes(root, config), { slots: config.max_parallel_agents }) : null;
    const verdict = s.policy ? evaluatePlan(root, { ...config, autopilot: s.policy }, estimate) : { inside: false, reasons: ['No autopilot envelope'] };
    const lines = [
      `${verdict.inside ? '✓ The plan is inside the envelope' : '✗ The plan is outside the envelope'}${s.valid ? '' : ` (policy not valid: ${s.reason})`}`,
      ...verdict.reasons.map((x) => `  - ${x}`),
    ];
    out.print(lines.join('\n'), { ...verdict, policy_valid: s.valid, reason: s.reason });
    return verdict.inside ? 0 : 1;
  }

  if (sub === 'replan') {
    if (!taskId || !flags.reason || flags.reason === true) throw new UsageError(USAGE);
    const r = recordAutoReplan(root, taskId, String(flags.reason));
    const allowed = autoReplanAllowed(root, taskId);
    if (!r.ok) {
      out.print(`✗ Auto re-plan refused: ${r.reason}${r.parked ? ` (parked as ${r.parked})` : ''}`, { ...r, budget: allowed });
      return 1;
    }
    out.print(`✓ ${r.reason}. Edit ${taskId} in tasks.json (split or narrow it), then run \`aieos plan check --submit\`.`, { ...r, budget: allowed });
    return 0;
  }

  throw new UsageError(USAGE);
}
