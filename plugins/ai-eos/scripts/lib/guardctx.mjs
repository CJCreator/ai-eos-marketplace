// Guard context: everything the PreToolUse guards (and `aieos guard explain`) need to evaluate a
// command or a write for a given actor, built from the workspace records. One implementation, so
// the hooks and the explain command can never disagree.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { adhocPath } from './adhoc.mjs';
import { approvalStatus } from './approvals.mjs';
import { DEFAULTS, loadConfig } from './config.mjs';
import { matchAny } from './glob.mjs';
import { readJson } from './io.mjs';
import { siblingWorktreeOf } from './worktree.mjs';
import { aieosScript, hasWorkspace, relToRoot, workspace } from './paths.mjs';
import { evaluateCommand, isSecretPath, NOCASE, ownsSensitiveKind, PLAN_ACTIVE, writeDecision } from './policy.mjs';

/** Read an engine JSON file without letting a corrupted file lock every tool call. */
function safe(file, fallback) {
  try {
    return readJson(file, fallback);
  } catch {
    return fallback;
  }
}

// Decisions that must reach a person even when guards.concerns is "classifier": governance,
// outward-facing and credential changes. Everything else tagged by the policy (removal, p2, off_plan)
// may be left to the auto-mode classifier.
export const CLASSIFIER_TAGS = new Set(['removal', 'p2', 'off_plan']);

/**
 * Build the shared context for one actor in one project.
 * @param {string} root
 * @param {{ actor: object, toolName?: string }} p
 */
export function guardContext(root, { actor, toolName = 'Bash' }) {
  const ws = hasWorkspace(root);
  const paths = workspace(root);
  const config = ws ? loadConfig(root).config : structuredClone(DEFAULTS);
  const state = ws ? safe(paths.state, {}) : {};
  const locks = ws ? safe(paths.locks, { locks: [] })?.locks || [] : [];
  const tasks = ws ? safe(paths.tasks, { tasks: [] })?.tasks || [] : [];
  // Q3 ad-hoc reservations (analysts, planners, reviewers): agent_id -> the one ID it may write fragments for.
  const reservations = ws ? safe(adhocPath(root), { reservations: [] })?.reservations || [] : [];
  const workflowState = state?.state ?? null;
  const planActive = PLAN_ACTIVE.includes(workflowState);
  const autoAllow = ws && config.auto_allow !== false;
  const planFiles = planActive ? tasks.flatMap((t) => t.files_owned || []) : [];

  let releaseApproved = false;
  if (ws && state?.release?.status === 'APPROVED') {
    try { releaseApproved = approvalStatus(root, 'release').valid; } catch { releaseApproved = false; }
  }

  // "Covered by the plan" means the developer approved the plan (hash-bound), or the project
  // chose not to require approval, in which case the submitted plan is the agreement.
  let planCovered = false;
  if (ws && (actor.kind === 'aieos-impl' || planActive)) {
    if (config.require_plan_approval === false) planCovered = true;
    else {
      try { planCovered = approvalStatus(root, 'plan').valid; } catch { planCovered = false; }
    }
  }

  const extraSensitive = config.guards?.extra_sensitive_paths || [];
  const ownLock = actor.kind === 'aieos-impl' ? locks.find((l) => l.agent_id === actor.agentId) : null;

  // Deletions listed in the approved plan (files_deleted) for this actor's task, or for any task when
  // the orchestrator acts, need no confirmation; every other deletion asks.
  const plannedDeletion = (rel) => {
    if (!planCovered || !planActive || /[*?[{]/.test(rel)) return false;
    let deletable = [];
    if (actor.kind === 'aieos-impl') deletable = tasks.find((t) => t.task_id === ownLock?.task_id)?.files_deleted || [];
    else if (actor.kind === 'main') deletable = tasks.flatMap((t) => t.files_deleted || []);
    return deletable.length > 0 && matchAny(rel, deletable, { anchored: true, nocase: NOCASE });
  };
  // A P2 change (dependency, migration) the approved plan assigns to this actor's task (or, for the
  // orchestrator, to any task of the running plan) needs no second confirmation.
  const plannedChange = (kind) => {
    if (!planCovered || !planActive) return false;
    if (actor.kind === 'aieos-impl') return ownsSensitiveKind(ownLock?.files_owned, kind, extraSensitive);
    if (actor.kind === 'main') {
      // Only tasks being worked right now (dispatched, reported, under correction) extend their
      // sensitive ownership to the orchestrator; a verified or not-yet-started task does not.
      const active = tasks.filter((t) => ['READY', 'IN_PROGRESS', 'REPORTED', 'FAILED', 'BLOCKED'].includes(state?.tasks?.[t.task_id]?.state));
      return ownsSensitiveKind(active.flatMap((t) => t.files_owned || []), kind, extraSensitive);
    }
    return false;
  };

  const validationCommands = new Set([
    ...(config.checks || []).map((c) => c.command),
    ...tasks.flatMap((t) => (t.validation || []).map((v) => v.command)),
  ].filter(Boolean).map((c) => String(c).trim()));
  const checkCommand = (checkId, recId) => {
    if (!ws) return null;
    try {
      const id = recId ? safe(paths.recovery, { items: [] }).items.find((i) => i.id === recId)?.check_id : checkId;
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

  // Files written during this workflow (by anyone): running one of them as a script is the one way an
  // agent could get code past the guard, so it asks unless it is a validation command.
  let touchedFiles = null;
  const touched = () => {
    if (touchedFiles === null) {
      touchedFiles = new Set(ws ? (safe(paths.touched, { entries: [] })?.entries || []).map((e) => e.path).filter((p) => p && !p.startsWith('engineering/')).map((p) => (NOCASE ? p.toLowerCase() : p)) : []);
    }
    return touchedFiles;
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

  const writeCheck = (rel, abs = `${root}/${rel}`, unc = false) => writeDecision({
    rel, abs, actor, hasWorkspace: ws, config, workflowState, planApprovalValid: planCovered, locks, reservations, planFiles, autoAllow, unc,
    sibling: rel === null ? siblingWorktreeOf(root, abs) : null,
  });

  return {
    ws, config, state, workflowState, locks, reservations, tasks, planActive, autoAllow, planCovered,
    commandContext: {
      actor, config, releaseApproved, checkCommand, toolName, aieosPath: aieosScript(), root,
      relToRoot: (abs) => relToRoot(abs, root), writeCheck: (rel) => writeCheck(rel), secretFilesPresent, currentBranch,
      autoAllow, plannedChange, plannedDeletion, touched, validationCommands,
      siblingWorktree: (abs) => siblingWorktreeOf(root, abs),
    },
    writeCheck,
  };
}

/** Evaluate a shell command for an actor exactly as the PreToolUse guard does. */
export function explainCommand(root, command, { actor, toolName = 'Bash' }) {
  const ctx = guardContext(root, { actor, toolName });
  return { ...evaluateCommand(command, ctx.commandContext), context: ctx };
}

/**
 * Apply guards.concerns to a shell-command decision: with "classifier" and auto mode, an `ask` made
 * only of classifier-safe concerns (removal, unplanned P2, off-plan) is left to Claude Code's classifier;
 * the reason is passed to the model as context instead. Governance, outward-facing, plan-definition and
 * modified-script concerns always ask a person. Write/Edit decisions are never deferred: auto mode
 * approves in-directory edits without classifier review, so deferring would mean no review at all.
 */
export function applyConcernPolicy(result, { config, permissionMode }) {
  if (result.decision !== 'ask') return result;
  const mode = config?.guards?.concerns || 'ask';
  if (mode !== 'classifier' || permissionMode !== 'auto') return result;
  const tags = result.tags || [];
  if (!tags.length || tags.some((t) => !CLASSIFIER_TAGS.has(t))) return result;
  return { ...result, decision: null, deferredToClassifier: true };
}
