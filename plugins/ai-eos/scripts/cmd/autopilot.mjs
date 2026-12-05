// `aieos autopilot propose|status|evaluate|replan`. There is deliberately no `approve`: the envelope is
// approved only by the developer typing /ai-eos:decide approve autopilot (UserPromptExpansion hook).
import { autopilotStatus, autoReplanAllowed, DECIDE_LINE, evaluatePlan, maybeApproveByIntent, proposeAutopilot } from '../lib/autopilot.mjs';
import { loadConfig } from '../lib/config.mjs';
import { planEstimate, taskMinutes } from '../lib/estimate.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { uncoveredMandatory } from '../lib/gate.mjs';
import { grantReplanAllowance } from '../lib/guardctx.mjs';
import { captureReplanScope } from '../lib/replanscope.mjs';
import { loadPlan } from '../lib/plan.mjs';
import { loadRecovery, recordAutoReplan } from '../lib/recovery.mjs';

const USAGE = 'Usage: aieos autopilot propose [--dry-run] [--json] | status [--json] | evaluate [--json] | replan <TASK> --reason <text> [--json]\n'
  + `(the envelope is approved only by the developer typing ${DECIDE_LINE})`;

function statusLine(s) {
  if (s.valid) return `autopilot ✓ ${s.message}`;
  if (!s.present) return `autopilot — absent: ${s.message}`;
  if (s.reason === 'changed_since_approval') return `autopilot ✗ (changed) ${s.message}`;
  return `autopilot ✗ ${s.message}`;
}

function publicStatus(s) {
  const out = { present: s.present, enabled: s.enabled, approved: s.approved, valid: s.valid, reason: s.reason, message: s.message, approval: s.approval, hash: s.hash, errors: s.errors, policy: s.policy };
  if (s.reason === 'changed_since_approval') {
    Object.assign(out, { changed: s.changed, snapshot_missing: s.snapshot_missing, approval_id: s.approval_id, approved_at: s.approved_at });
  }
  return out;
}

export async function run({ root, args, flags, out }) {
  const [sub = 'status', taskId] = args;
  const { config, errors } = loadConfig(root);

  if (sub === 'status') {
    const s = autopilotStatus(root);
    const lines = [statusLine(s)];
    if (s.reason === 'changed_since_approval') {
      lines.push(`  Changed since ${s.approval_id} (approved ${s.approved_at}):`);
      if (s.changed.length) lines.push(...s.changed.map((d) => `    ${d}`));
      else lines.push(`    (${s.snapshot_missing ? `${s.approval_id} predates stored snapshots; no field diff available` : 'no field-level difference found'})`);
    }
    if (s.policy) {
      lines.push(
        `  allowed:   ${(s.policy.allowed_paths || []).join(', ') || '—'}`,
        `  forbidden: ${(s.policy.forbidden_paths || []).length} pattern(s)`,
        `  limits:    ${s.policy.max_tasks} tasks, ${s.policy.max_estimate_minutes} min; recovery ${JSON.stringify(s.policy.recovery || {})}`,
      );
      if (!s.valid && s.enabled) lines.push(`  → ${DECIDE_LINE}`);
    }
    const uncovered = uncoveredMandatory(root);
    lines.push(...uncoveredLines(uncovered));
    out.print(lines.join('\n'), { ...publicStatus(s), uncovered_mandatory: uncovered });
    return 0;
  }

  if (sub === 'propose') {
    if (errors.length) throw new RuleError(`ai-eos.config.json is invalid; fix it before proposing the envelope`, errors);
    const dryRun = Boolean(flags['dry-run']);
    const r = proposeAutopilot(root, { config, dryRun });
    const byIntent = dryRun ? null : maybeApproveByIntent(root, { previous: r.previous, block: r.block, config });
    const head = dryRun
      ? (!r.previous ? 'Dry run: would propose a new autopilot envelope (nothing written)'
        : r.hash_changed ? 'Dry run: the autopilot envelope would change (nothing written)' : 'Dry run: the autopilot envelope would stay unchanged (nothing written)')
      : (!r.previous ? 'Proposed the autopilot envelope in engineering/ai-eos.config.json → autopilot'
        : r.hash_changed ? 'Updated the autopilot envelope (changes below)' : 'The autopilot envelope is unchanged');
    const lines = [];
    if (r.approval_voided) {
      // Prominent: the developer must see that their earlier approval stops counting.
      lines.push(
        '!'.repeat(72),
        `!! ${dryRun ? 'Writing this would void' : 'This voids'} the autopilot approval ${r.voided_approval}.`,
        '!! Changes:',
        ...r.changed.map((d) => `!!   ${d}`),
        `!! Approve again with ${DECIDE_LINE}`,
        '!'.repeat(72),
        '',
      );
    }
    lines.push(head);
    lines.push(`Limits: ${r.block.max_tasks} tasks, ${r.block.max_estimate_minutes} min (${r.facts.size} repository); a larger plan is parked for you`);
    if (r.changed.length && r.previous && !r.approval_voided) lines.push('', 'Changes:', ...r.changed.map((d) => `  ${d}`));
    lines.push('', 'Summary:', ...r.block.summary.map((l) => `  - ${l}`));
    if (byIntent?.awaiting_typed_confirmation) {
      lines.push(
        '', 'Envelope to be approved (shown in full before anything is recorded):',
        `  allowed:   ${(r.block.allowed_paths || []).join(', ') || '—'}`,
        `  forbidden: ${(r.block.forbidden_paths || []).join(', ') || '—'}`,
        `  dependency allowlist: ${((r.block.p2?.dependency_allowlist) || []).join(', ') || '—'}`,
        `  hash: ${String(r.hash).slice(0, 12)}`,
      );
    }
    const s = autopilotStatus(root);
    // After a dry run the status is still the pre-change one; report what it would become.
    const validAfter = dryRun ? s.valid && !r.hash_changed : s.valid;
    if (byIntent?.awaiting_typed_confirmation) lines.push('', `Nothing is approved yet. Read the envelope above, then type /ai-eos:go <request> (or ${DECIDE_LINE}) to approve exactly this envelope (your --approve-envelope request is valid for 30 minutes and for this session).`);
    else if (byIntent) lines.push('', `--approve-envelope did not approve the envelope: ${byIntent.intent_refused}.`);
    if (!validAfter && !byIntent?.awaiting_typed_confirmation) lines.push('', `Review the autopilot envelope in engineering/ai-eos.config.json (summary above). To approve it, type ${DECIDE_LINE}`);
    const uncovered = uncoveredMandatory(root);
    lines.push(...uncoveredLines(uncovered));
    out.print(lines.join('\n'), {
      ok: true, uncovered_mandatory: uncovered, dry_run: r.dry_run, written: r.written, hash_changed: r.hash_changed, changed: r.changed,
      approval_voided: r.approval_voided, voided_approval: r.voided_approval,
      autopilot: r.block, limits: { max_tasks: r.block.max_tasks, max_estimate_minutes: r.block.max_estimate_minutes, size: r.facts.size },
      hash: r.hash, facts: r.facts, status: publicStatus(s),
      ...(byIntent ? (byIntent.awaiting_typed_confirmation ? { approved_by_intent: false, awaiting_typed_confirmation: true } : { approved_by_intent: false, intent_refused: byIntent.intent_refused }) : {}),
      next: validAfter ? null : (byIntent?.awaiting_typed_confirmation ? `/ai-eos:go <request> or ${DECIDE_LINE}` : DECIDE_LINE),
    });
    return 0;
  }

  if (sub === 'evaluate') {
    const s = autopilotStatus(root);
    const { plan } = loadPlan(root);
    const estimate = plan?.tasks?.length ? planEstimate({ tasks: plan.tasks.filter((t) => t && typeof t.task_id === 'string') }, taskMinutes(root, config), { slots: config.max_parallel_agents, config }) : null;
    const verdict = s.policy ? evaluatePlan(root, { ...config, autopilot: s.policy }, estimate) : { inside: false, reasons: ['No autopilot envelope'], plan_reasons: ['No autopilot envelope'], task_reasons: {} };
    const taskIds = Object.keys(verdict.task_reasons || {});
    const planInside = !(verdict.plan_reasons || []).length;
    const head = verdict.inside ? '✓ The plan is inside the envelope'
      : planInside && s.policy ? `✓ The plan is inside the envelope; ${taskIds.length} task(s) (${taskIds.join(', ')}) wait for your permission`
        : '✗ The plan is outside the envelope';
    const lines = [
      `${head}${s.valid ? '' : ` (policy not valid: ${s.message})`}`,
      ...verdict.reasons.map((x) => `  - ${x}`),
    ];
    out.print(lines.join('\n'), { ...verdict, policy_valid: s.valid, reason: s.reason });
    return verdict.inside ? 0 : 1;
  }

  if (sub === 'replan') {
    if (!taskId || !flags.reason || flags.reason === true) throw new UsageError(USAGE);
    // A re-plan of a task whose recovery item is awaiting it gets the scoped allowance on the plan files.
    const awaiting = loadRecovery(root).items.some((i) => (i.awaiting_replan || []).includes(taskId));
    const r = recordAutoReplan(root, taskId, String(flags.reason));
    const allowed = autoReplanAllowed(root, taskId);
    if (!r.ok) {
      out.print(`✗ Auto re-plan refused: ${r.reason}${r.parked ? ` (parked as ${r.parked})` : ''}`, { ...r, budget: allowed });
      return 1;
    }
    const allowance = awaiting && !errors.length ? grantReplanAllowance(root, { taskId, reason: String(flags.reason), scope: captureReplanScope(root, taskId) }) : null;
    const scope = allowance ? ' tasks.json and plan.md may change for this task without a question until plan check --submit.' : '';
    out.print(`✓ ${r.reason}. Edit ${taskId} in tasks.json (split or narrow it), then run \`aieos plan check --submit\`.${scope}`, { ...r, budget: allowed, allowance });
    return 0;
  }

  throw new UsageError(USAGE);
}

/** Lines naming the mandatory categories no check covers: the gate cannot pass until the developer waives each one. */
function uncoveredLines(uncovered) {
  if (!uncovered.length) return [];
  return [
    '',
    `Mandatory categories with no check: ${uncovered.map((u) => u.category).join(', ')}. The completion gate cannot pass until you`,
    'register a check for each or waive it; autopilot never waives. Decide now, before an unattended run:',
    ...uncovered.map((u) => `  ${u.decide}`),
  ];
}
