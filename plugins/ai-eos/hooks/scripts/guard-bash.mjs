// PreToolUse(Bash|PowerShell): destructive/secret/deploy/P2 command guard, read-only agent
// enforcement, shell-write ownership checks, and agent->task binding for `aieos claim`.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DEFAULTS, loadConfig } from '../../scripts/lib/config.mjs';
import { hookRoot, preToolDecision, runHook, safeJson } from '../../scripts/lib/hookio.mjs';
import { bindAgent } from '../../scripts/lib/locks.mjs';
import { aieosScript, hasWorkspace, relToRoot, workspace } from '../../scripts/lib/paths.mjs';
import { matchAny } from '../../scripts/lib/glob.mjs';
import { actorOf, evaluateCommand, isSecretPath, NOCASE, ownsSensitiveKind, PLAN_ACTIVE, writeDecision } from '../../scripts/lib/policy.mjs';

runHook('guard-bash', async (input) => {
  const command = input.tool_input?.command;
  if (typeof command !== 'string' || !command.trim()) return;
  const root = hookRoot(input);
  const ws = hasWorkspace(root);
  const config = ws ? loadConfig(root).config : structuredClone(DEFAULTS);
  const actor = actorOf(input.agent_type, input.agent_id);
  const paths = workspace(root);

  // Corrupted engine files must not lock the session; they only remove workflow privileges.
  const state = ws ? safeJson(paths.state, {}).value : {};
  const locks = ws ? safeJson(paths.locks, { locks: [] }).value?.locks || [] : [];
  let releaseApproved = false;
  if (ws && state?.release?.status === 'APPROVED') {
    try {
      const { approvalStatus } = await import('../../scripts/lib/approvals.mjs');
      releaseApproved = approvalStatus(root, 'release').valid;
    } catch { releaseApproved = false; }
  }
  // auto_allow: commands the guard has no objection to run without a permission prompt, except
  // deletions and changes outside the approved plan (see config.auto_allow).
  const autoAllow = ws && config.auto_allow !== false;
  const planActive = PLAN_ACTIVE.includes(state?.state);
  const tasks = ws ? safeJson(paths.tasks, { tasks: [] }).value?.tasks || [] : [];
  const planFiles = planActive ? tasks.flatMap((t) => t.files_owned || []) : [];
  let planApprovalValid = false;
  const writeCheck = (rel) => {
    return writeDecision({
      rel, abs: `${root}/${rel}`, actor, hasWorkspace: ws, config, workflowState: state?.state ?? null,
      planApprovalValid: Boolean(planApprovalValid), locks, planFiles, autoAllow,
    });
  };
  if (ws && (actor.kind === 'aieos-impl' || (autoAllow && planActive))) {
    try {
      const { approvalStatus } = await import('../../scripts/lib/approvals.mjs');
      planApprovalValid = approvalStatus(root, 'plan').valid;
    } catch { planApprovalValid = false; }
  }
  // A P2 change (dependency, migration) the approved plan assigns to this actor's task (or, for
  // the orchestrator, to any task of the plan being executed) needs no second confirmation.
  const extraSensitive = config.guards.extra_sensitive_paths || [];
  // Deletions the approved plan lists (files_deleted) for this actor's task, or for any task when the
  // orchestrator acts, need no confirmation; every other deletion asks.
  const plannedDeletion = (rel) => {
    if (!planApprovalValid || !planActive || /[*?[{]/.test(rel)) return false;
    let deletable = [];
    if (actor.kind === 'aieos-impl') {
      const own = locks.find((l) => l.agent_id === actor.agentId)?.task_id;
      deletable = tasks.find((t) => t.task_id === own)?.files_deleted || [];
    } else if (actor.kind === 'main') {
      deletable = tasks.flatMap((t) => t.files_deleted || []);
    }
    return deletable.length > 0 && matchAny(rel, deletable, { anchored: true, nocase: NOCASE });
  };
  const plannedChange = (kind) => {
    if (!planApprovalValid || !planActive) return false;
    if (actor.kind === 'aieos-impl') return ownsSensitiveKind(locks.find((l) => l.agent_id === actor.agentId)?.files_owned, kind, extraSensitive);
    if (actor.kind === 'main') return ownsSensitiveKind(planFiles, kind, extraSensitive);
    return false;
  };
  const checkCommand = (checkId, recId) => {
    if (!ws) return null;
    try {
      const id = recId ? safeJson(paths.recovery, { items: [] }).value.items.find((i) => i.id === recId)?.check_id : checkId;
      if (!id) return null;
      const fromConfig = (config.checks || []).find((c) => c.check_id === id)?.command;
      if (fromConfig) return fromConfig;
      for (const t of tasks) {
        const v = (t.validation || []).find((x) => x.check_id === id);
        if (v) return v.command;
      }
    } catch { /* fall through */ }
    return null;
  };
  let secretFilesPresent = false;
  try {
    secretFilesPresent = fs.readdirSync(root).some((f) => /^\.env/.test(f) && isSecretPath(f));
  } catch { /* unreadable root */ }
  let branch;
  const currentBranch = () => {
    if (branch === undefined) {
      const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 3000, windowsHide: true });
      branch = r.status === 0 ? r.stdout.trim() : null;
    }
    return branch;
  };

  const result = evaluateCommand(command, {
    actor, config, releaseApproved, checkCommand, toolName: input.tool_name, aieosPath: aieosScript(), root,
    relToRoot: (abs) => relToRoot(abs, root), writeCheck, secretFilesPresent, currentBranch,
    autoAllow, plannedChange, plannedDeletion,
  });

  if (result.claim && result.decision !== 'deny' && actor.kind === 'aieos-impl') {
    if (!ws) return preToolDecision('deny', 'AI-EOS guard: no AI-EOS workspace in this project; nothing to claim.');
    const bound = bindAgent(root, result.claim, actor.agentId, actor.agentType);
    if (!bound.ok) return preToolDecision('deny', `AI-EOS guard: claim refused: ${bound.reason}`);
  }
  if (result.decision === 'deny' || result.decision === 'ask') {
    return preToolDecision(result.decision, `AI-EOS guard: ${result.reasons.join(' ')}`);
  }
  if (result.decision === 'allow') return preToolDecision('allow', `AI-EOS guard: ${result.reasons.join(' ')}`);
  return undefined;
});
