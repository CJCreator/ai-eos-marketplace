import { loadConfig } from '../lib/config.mjs';
import { budgetLimit } from '../lib/budget.mjs';
import { formatDuration, planCost, planEstimate, taskCosts, taskMinutes } from '../lib/estimate.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { table, writeSection } from '../lib/markers.mjs';
import { workspace } from '../lib/paths.mjs';
import { planCheck, planHash, timeBudgetMinutes } from '../lib/plan.mjs';
import { sensitiveKind } from '../lib/policy.mjs';
import { autoApprovePlan, renderApprovalSection, syncApprovalState } from '../lib/preconditions.mjs';
import { autopilotStatus, evaluatePlan, park, taskRecommendation } from '../lib/autopilot.mjs';
import { clearReplanAllowance, replanAllowance } from '../lib/guardctx.mjs';
import { replanScopeViolations } from '../lib/replanscope.mjs';
import { loadLocks } from '../lib/locks.mjs';
import { atomicWriteJson, readJson } from '../lib/io.mjs';
import { loadDrafts, mergeDrafts } from '../lib/drafts.mjs';
import { openItems, setItemBlocks } from '../lib/inbox.mjs';
import { recordAssumption } from '../lib/requirements.mjs';
import fs from 'node:fs';
import { loadState, setWorkflowState, taskState } from '../lib/state.mjs';

function renderPlan(root, check) {
  const state = loadState(root);
  const file = workspace(root).md('plan.md');
  const tasks = check.plan?.tasks || [];
  const summary = table(
    ['ID', 'Title', 'Agent', 'Requirements', 'Depends on', 'Priority', 'Complexity', 'Status'],
    tasks.map((t) => [t.task_id, t.title, t.agent, t.requirement_ids.join(', '), t.depends_on.join(', '), t.priority, t.complexity, taskState(state, t.task_id)]),
  );
  const details = tasks.map((t) => [
    `### ${t.task_id} — ${t.title}`,
    '',
    t.description,
    '',
    `- **Requirements:** ${t.requirement_ids.join(', ')} · **Agent:** ${t.agent} · **Priority:** ${t.priority} · **Complexity:** ${t.complexity}${t.permission_level === 'P2' ? ' · **P2 (sensitive)**' : ''}`,
    `- **Depends on:** ${t.depends_on.join(', ') || 'none'}`,
    `- **File ownership:** ${t.files_owned.map((g) => `\`${g}\``).join(', ') || 'none (read-only)'}`,
    ...(t.files_deleted?.length ? [`- **Deletes (approved with the plan):** ${t.files_deleted.map((g) => `\`${g}\``).join(', ')}`] : []),
    '- **Acceptance criteria:**',
    ...t.acceptance_criteria.map((a) => `  - ${a}`),
    '- **Validation commands:**',
    ...(t.validation.length ? t.validation.map((v) => `  - ${v.check_id} (${v.category}): \`${v.command}\``) : [`  - waived: ${t.validation_waiver}`]),
    '- **Expected outputs:**',
    ...t.expected_outputs.map((o) => `  - ${o}`),
    `- **Execution status:** ${taskState(state, t.task_id)}`,
  ].join('\n'));
  writeSection(file, 'tasks', tasks.length ? `${summary}\n\n${details.join('\n\n')}` : '_No tasks._');
  const waves = check.waves.map((w, i) => `- Wave ${i + 1}: ${w.join(', ')}`);
  const warn = check.warnings.map((w) => `- ⚠ ${w}`);
  // P2 files a task owns: approving the plan pre-approves these changes (no second prompt during
  // /ai-eos:go), so they are listed explicitly for the developer to review before approving.
  const extra = loadConfig(root).config.guards.extra_sensitive_paths || [];
  const p2 = tasks.flatMap((t) => t.files_owned.map((g) => [t.task_id, g, sensitiveKind(g, extra) || sensitiveKind(g.replace(/\/\*\*$|\/\*$/, '/x'), extra)]))
    .filter(([, , kind]) => kind && kind !== 'Claude Code configuration')
    .map(([id, g, kind]) => `- ⚑ ${id} changes \`${g}\` (${kind}): pre-approved by /ai-eos:decide approve plan`);
  const p2Block = p2.length ? ['', '**Sensitive (P2) changes approved with this plan:**', ...p2] : [];
  const deletions = tasks.flatMap((t) => (t.files_deleted || []).map((g) => `- 🗑 ${t.task_id} deletes \`${g}\`: pre-approved by /ai-eos:decide approve plan`));
  if (deletions.length) p2Block.push('', '**Deletions approved with this plan:**', ...deletions);
  writeSection(file, 'waves', [...waves, ...(warn.length ? ['', ...warn] : []), ...p2Block].join('\n') || '_No waves (plan invalid)._');
}

/** One-line parallelism summary: width, critical path and the ideal speedup over running one at a time. */
export function parallelismLine(p) {
  return `parallelism: ${p.tasks} task(s), ${p.waves} wave(s), max width ${p.max_width}; critical path ${p.critical_path.join(' → ') || '—'} (weight ${p.critical_length} of ${p.total_weight}); speedup ×${p.speedup}`;
}

/**
 * `estimate: ~1h10m with 7 slot(s) (waves ~2h05m, one agent ~4h30m; default minutes)` plus where the minutes come
 * from and, when the simulation has it, the estimate under `scheduling: "speculative"` (1.10.0).
 */
export function estimateLine(e) {
  const from = e.source === 'history' ? `minutes from history, ${e.samples} recorded duration(s)` : 'default minutes';
  const spec = Number.isFinite(e.speculative_ms) ? `; with scheduling "speculative": ${formatDuration(e.speculative_ms)}` : '';
  return `estimate: ${formatDuration(e.rolling_ms)} with ${e.slots} slot(s) (waves ${formatDuration(e.waves_ms)}, one agent ${formatDuration(e.serial_ms)}; ${from})${spec}`;
}

/**
 * Duration estimate of a checked plan (P7) and, when it exceeds `time_budget_minutes` (480 when the config has
 * none), a warning naming the L/XL tasks on the critical path to split. Mutates check.warnings; returns the
 * estimate or null. `config` is also passed to the estimator so per-model caps apply when it supports them.
 */
export function addEstimate(root, config, check) {
  if (!check.plan?.tasks?.length) return null;
  const tasks = check.plan.tasks.filter((t) => t && typeof t.task_id === 'string');
  const estimate = planEstimate({ tasks }, taskMinutes(root, config), { slots: config.max_parallel_agents, config });
  const { minutes: budget, source } = timeBudgetMinutes(config);
  estimate.time_budget_minutes = budget;
  estimate.time_budget_source = source;
  estimate.over_budget = estimate.rolling_ms > budget * 60000;
  if (estimate.over_budget) {
    const byId = new Map(tasks.map((t) => [t.task_id, t]));
    const path = check.parallelism?.critical_path || [];
    const split = path.filter((id) => ['L', 'XL'].includes(byId.get(id)?.complexity));
    estimate.split = split;
    const what = split.length
      ? `split the L/XL task(s) on the critical path: ${split.map((id) => `${id} (${byId.get(id).complexity})`).join(', ')}`
      : `no L/XL task is on the critical path (${path.join(' → ') || '—'}); shorten the dependency chain or reduce scope`;
    check.warnings.push(`Estimated ${formatDuration(estimate.rolling_ms)} exceeds time_budget_minutes ${budget}${source === 'default' ? ' (the default; set time_budget_minutes in ai-eos.config.json to change it)' : ''}: ${what}`);
  }
  // Cost (1.9.0): USD per complexity from usage.json history, the same way as the minutes; null without history.
  estimate.cost = planCost({ tasks }, taskCosts(root));
  const cap = budgetLimit(root, config).limit;
  estimate.budget_usd = cap;
  estimate.over_cost_budget = Boolean(cap && estimate.cost && estimate.cost.usd > cap);
  if (estimate.over_cost_budget) {
    check.warnings.push(`Estimated cost $${estimate.cost.usd.toFixed(2)} exceeds budget_usd $${cap.toFixed(2)} (from ${estimate.cost.samples} recorded task cost(s)); under autopilot, dispatch stops at the budget`);
  }
  return estimate;
}

/** `plan check` without --submit: validate, estimate, render plan.md. Shared by `plan check` and `plan merge`. */
function checkAndReport(root, config) {
  const check = planCheck(root, config);
  const estimate = check.schemaValid && !check.errors.some((e) => e.startsWith('Dependency cycle')) ? addEstimate(root, config, check) : null;
  if (check.plan && check.schemaValid) renderPlan(root, check);
  const report = [
    check.ok ? `✓ Plan is valid: ${check.plan.tasks.length} task(s) in ${check.waves.length} wave(s)` : `✗ Plan has ${check.errors.length} error(s)`,
    ...check.errors.map((e) => `  error: ${e}`),
    ...check.warnings.map((w) => `  warning: ${w}`),
    ...check.waves.map((w, i) => `  wave ${i + 1}: ${w.join(', ')}`),
    ...(check.ok && check.parallelism ? [`  ${parallelismLine(check.parallelism)}`] : []),
    ...(check.ok && estimate ? [`  ${estimateLine(estimate)}`] : []),
  ].join('\n');
  const data = { ok: check.ok, errors: check.errors, warnings: check.warnings, waves: check.waves, parallelism: check.parallelism, estimate, hash: check.hash };
  return { check, report, data };
}

/**
 * `plan merge` (P12): merge every task-planner draft (engineering/.ai-eos/drafts/PLANDR-NNN.json) into
 * tasks.json, then run `plan check`. Only in PLANNING: tasks.json is under the approval hash, so a merge
 * after submission would be a re-plan. Nothing is written when a draft is invalid, a task ID is
 * duplicated or a depends_on resolves nowhere. Exit 0 when the merged plan passes the check, else 1.
 */
function merge(root, config, out) {
  const state = loadState(root);
  if (state.state !== 'PLANNING') {
    throw new RuleError(`Workflow is ${state.state}; drafts are merged only in PLANNING (a submitted or approved plan changes through \`plan amend\` or a re-plan)`);
  }
  const drafts = loadDrafts(root);
  if (!drafts.length) throw new RuleError('No drafts to merge: expected engineering/.ai-eos/drafts/PLANDR-NNN.json');
  const ws = workspace(root);
  let raw;
  try {
    raw = readJson(ws.tasks, null);
  } catch (err) {
    throw new RuleError(`tasks.json is not valid JSON (${err.message}); fix or remove it before merging drafts`);
  }
  if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw) || (raw.tasks !== undefined && !Array.isArray(raw.tasks)))) {
    throw new RuleError('tasks.json is not a plan object with a tasks array; fix it before merging drafts');
  }
  const existing = (raw?.tasks || []).filter((t) => t && typeof t.task_id === 'string');
  const m = mergeDrafts(existing, drafts);
  const refusals = [
    ...m.invalid.flatMap((d) => d.errors.slice(0, 10).map((e) => `${d.draft}: invalid draft${e.startsWith('/') ? ` ${e}` : `: ${e}`}`)),
    ...m.duplicates.map((d) => `duplicate task ID ${d.task_id} (in ${d.sources.join(', ')})`),
    ...m.unresolved.map((u) => `${u.task_id} depends on ${u.depends_on.join(', ')}, which no draft or tasks.json defines`),
  ];
  if (refusals.length) {
    const what = [m.invalid.length && 'invalid drafts', m.duplicates.length && 'duplicate task IDs', m.unresolved.length && 'unresolved dependencies'].filter(Boolean).join(', ');
    throw new RuleError(`Drafts not merged (${what}); fix the drafts and re-run \`aieos plan merge\``, refusals);
  }
  const plan = raw ? { ...raw, tasks: m.tasks } : { schema_version: 1, plan_id: 'PLAN-001', tasks: m.tasks };
  if (plan.schema_version === undefined) plan.schema_version = 1;
  if (plan.plan_id === undefined) plan.plan_id = 'PLAN-001';
  atomicWriteJson(ws.tasks, plan);
  const { check, report, data } = checkAndReport(root, config);
  const head = `Merged ${drafts.length} draft(s) (${drafts.map((d) => d.id).join(', ')}): ${m.added.length} task(s) added${m.unchanged.length ? `, ${m.unchanged.length} already merged` : ''}, ${m.tasks.length} in tasks.json`;
  out.print(`${head}\n${report}`, { ...data, merged: true, drafts: drafts.map((d) => d.id), added: m.added, unchanged: m.unchanged, tasks: m.tasks.length });
  return check.ok ? 0 : 1;
}

/**
 * Each open question with requirement_ids blocks the tasks that trace to those requirements (its blocks gain them; a
 * question without requirement_ids blocks nothing). A question's detail.default is recorded as an assumption on each of
 * its requirements. Returns the ids of the questions linked.
 */
function linkQuestions(root, tasks) {
  const linked = [];
  for (const q of openItems(root).filter((i) => i.kind === 'question' && (i.requirement_ids || []).length)) {
    const blocks = tasks.filter((t) => (t.requirement_ids || []).some((r) => q.requirement_ids.includes(r))).map((t) => t.task_id);
    setItemBlocks(root, q.id, [...(q.blocks || []), ...blocks]);
    linked.push(q.id);
    const assumed = q.detail?.default;
    if (assumed) for (const r of q.requirement_ids) recordAssumption(root, r, `${q.id} ${q.summary} Assumed: ${assumed}`);
  }
  return linked;
}

/**
 * One permission item per task with a task-level reason, blocking that task until the developer answers. Returns
 * { [taskId]: itemId }. The key is per task, so re-submitting the same plan reuses the item.
 */
function parkTaskPermissions(root, taskReasons) {
  const parked = {};
  for (const [taskId, reasons] of Object.entries(taskReasons || {})) {
    const item = park(root, {
      kind: 'permission',
      summary: `${taskId} is outside the autopilot envelope and waits for your permission: ${reasons.join('; ')}`,
      detail: { task_id: taskId, reasons },
      options: ['allow', 'deny'],
      recommended: taskRecommendation(reasons),
      blocks: [taskId],
      key: `plan-task:${taskId}`,
    });
    parked[taskId] = item.id;
  }
  return parked;
}

export async function run({ root, args, flags, out }) {
  const [sub = 'check'] = args;
  const { config } = loadConfig(root);
  if (sub === 'hash') {
    const hash = planHash(root);
    out.print(hash || 'no plan', { hash });
    return hash ? 0 : 1;
  }
  if (sub === 'amend') {
    // Widen one task's ownership (or planned deletions) without re-planning. The approval
    // hash changes, so the developer re-approves with /ai-eos:decide approve plan when approvals are on.
    const taskId = args[1];
    const addFiles = flags['add-files'] && flags['add-files'] !== true ? String(flags['add-files']).split(',').map((x) => x.trim()).filter(Boolean) : [];
    const addDeleted = flags['add-deleted'] && flags['add-deleted'] !== true ? String(flags['add-deleted']).split(',').map((x) => x.trim()).filter(Boolean) : [];
    if (!taskId || (!addFiles.length && !addDeleted.length)) throw new UsageError('Usage: aieos plan amend <TASK> --add-files <glob,…> [--add-deleted <glob,…>]');
    const ws = workspace(root);
    const raw = readJson(ws.tasks, null);
    const task = raw?.tasks?.find((t) => t.task_id === taskId);
    if (!task) throw new RuleError(`Unknown task ${taskId}`);
    loadState(root);
    const running = loadLocks(root).locks.find((l) => l.task_id === taskId);
    if (running) throw new RuleError(`${taskId} is locked (running); wait for its report, then amend and re-dispatch`);
    task.files_owned = [...new Set([...(task.files_owned || []), ...addFiles])];
    if (addDeleted.length) task.files_deleted = [...new Set([...(task.files_deleted || []), ...addDeleted])];
    const before = fs.readFileSync(ws.tasks, 'utf8');
    atomicWriteJson(ws.tasks, raw);
    const check = planCheck(root, config);
    if (!check.ok) {
      fs.writeFileSync(ws.tasks, before);
      throw new RuleError(`Amendment rejected by plan check`, check.errors);
    }
    renderPlan(root, check);
    const changes = syncApprovalState(root);
    const note = config.require_plan_approval
      ? `The plan changed: the developer must type /ai-eos:decide approve plan before ${taskId} runs.`
      : 'Approval is not required; the amended plan is in effect.';
    out.print(`${taskId} now owns ${task.files_owned.join(', ')}${task.files_deleted?.length ? ` and may delete ${task.files_deleted.join(', ')}` : ''}. ${note}${check.warnings.length ? `\nWarnings:\n- ${check.warnings.join('\n- ')}` : ''}`, { ok: true, task, warnings: check.warnings, changes, state: loadState(root).state });
    return 0;
  }
  if (sub === 'merge') return merge(root, config, out);
  if (sub === 'render') {
    const check = planCheck(root, config);
    if (!check.schemaValid) throw new RuleError('tasks.json does not match task.schema.json; run `aieos plan check`', check.errors);
    renderPlan(root, check);
    out.print(`Rendered plan.md (${check.plan?.tasks?.length || 0} tasks)`, { ok: true });
    return 0;
  }
  if (sub !== 'check') throw new UsageError('Usage: aieos plan check [--submit] | plan merge | plan render | plan hash | plan amend <TASK> --add-files <glob,…>');

  const { check, report, data } = checkAndReport(root, config);

  if (!check.ok) {
    out.print(report, data);
    return 1;
  }
  if (flags.submit) {
    const state = loadState(root);
    // RECOVERING: a plan re-submitted after `autopilot replan`; it goes through AWAITING_APPROVAL and the envelope again.
    if (!['PLANNING', 'AWAITING_APPROVAL', 'RECOVERING'].includes(state.state)) {
      throw new RuleError(`Workflow is ${state.state}; plans are submitted from PLANNING (run \`aieos state set PLANNING --reason ...\` first)`);
    }
    // Open questions with requirement_ids block the tasks that trace to those requirements (all configs).
    linkQuestions(root, check.plan?.tasks || []);
    // An automatic re-plan may change only the replanned task and tasks split out of it; anything else is parked.
    const scopeViolations = state.state === 'RECOVERING' ? replanScopeViolations(root, replanAllowance(root)) : [];
    if (config.require_plan_approval) {
      if (state.state === 'PLANNING' || state.state === 'RECOVERING') setWorkflowState(root, 'AWAITING_APPROVAL', { actor: 'orchestrator', reason: 'plan submitted for approval' });
      const ap = autopilotStatus(root);
      if (ap.valid) {
        // Autopilot: a plan with no plan-level reason is approved with source "autopilot", and its tasks with a
        // task-level reason wait for the developer's permission. A plan-level reason (including an open waiver
        // question) parks the whole plan.
        const verdict = evaluatePlan(root, config, data.estimate);
        verdict.plan_reasons.push(...scopeViolations);
        verdict.reasons.push(...scopeViolations);
        const planInside = verdict.plan_reasons.length === 0;
        data.autopilot = {
          valid: true, inside: planInside, reasons: verdict.reasons, plan_reasons: verdict.plan_reasons,
          task_reasons: verdict.task_reasons, policy_approval: ap.approval.id,
        };
        if (planInside) {
          const r = autoApprovePlan(root, ap.approval, { reasons: verdict.reasons });
          data.autopilot.approval = r.record || null;
          const held = r.ok ? parkTaskPermissions(root, verdict.task_reasons) : {};
          data.autopilot.task_items = held;
          const waiting = Object.entries(held).map(([taskId, id]) => `${taskId} (${id})`);
          data.next = r.ok
            ? `READY: auto-approved by autopilot (${r.record.id}, inside the envelope approved as ${ap.approval.id})${waiting.length ? `; waiting for your permission: ${waiting.join(', ')}. Answer each with /ai-eos:decide D-NNN allow|deny` : ''}`
            : `AWAITING_APPROVAL: auto-approval refused (${r.reason})`;
        } else {
          const item = park(root, {
            kind: 'plan',
            summary: `Plan ${data.hash ? data.hash.slice(0, 12) : ''} is outside the autopilot envelope (${verdict.reasons.length} reason(s))`.replace('  ', ' '),
            detail: { reasons: verdict.reasons, plan_sha256: data.hash },
            options: ['approve', 'reject'],
            recommended: 'approve',
            key: `plan:${data.hash}`,
          });
          renderApprovalSection(root, 'plan');
          data.autopilot.parked = item.id;
          data.next = `AWAITING_APPROVAL: parked as ${item.id} (outside the envelope: ${verdict.reasons.slice(0, 3).join('; ')}${verdict.reasons.length > 3 ? '; …' : ''}). The developer answers /ai-eos:decide ${item.id} approve, or /ai-eos:decide approve plan`;
        }
      } else {
        renderApprovalSection(root, 'plan');
        data.next = 'AWAITING_APPROVAL: the developer must type /ai-eos:decide approve plan';
      }
    } else {
      if (state.state === 'RECOVERING') throw new RuleError('A re-submitted plan needs approval: set require_plan_approval or approve it with /ai-eos:decide approve plan');
      setWorkflowState(root, 'READY', { actor: 'engine:plan', reason: 'plan valid; approval not required by config' });
      data.next = 'READY (require_plan_approval is false)';
    }
  }
  if (flags.submit) clearReplanAllowance(root);
  out.print(`${report}${data.next ? `\n→ ${data.next}` : ''}`, data);
  return 0;
}
