// Guard context: everything the PreToolUse guards (and `aieos guard explain`) need to evaluate a
// command or a write for a given actor, built from the workspace records. One implementation, so
// the hooks and the explain command can never disagree.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { adhocPath } from './adhoc.mjs';
import { approvalStatus } from './approvals.mjs';
import { autopilotStatus, NEVER_TAGS } from './autopilot.mjs';
import { DEFAULTS, loadGuardConfig } from './config.mjs';
import { matchAny } from './glob.mjs';
import { consumeGrant, openItem, SIMILAR_OPTION, similarOf, useFeatureGrants } from './inbox.mjs';
import { atomicWriteJson, nowIso, readJson } from './io.mjs';
import { redact } from './secrets.mjs';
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
  // An invalid ai-eos.config.json never drops the project's guard lists (loadGuardConfig keeps the readable ones).
  const loadedConfig = ws ? loadGuardConfig(root) : { config: structuredClone(DEFAULTS), errors: [], invalid: false };
  const config = loadedConfig.config;
  const configErrors = loadedConfig.errors || [];
  const configInvalid = Boolean(loadedConfig.invalid);
  const state = ws ? safe(paths.state, {}) : {};
  const locks = ws ? safe(paths.locks, { locks: [] })?.locks || [] : [];
  const tasks = ws ? safe(paths.tasks, { tasks: [] })?.tasks || [] : [];
  // Q3 ad-hoc reservations (analysts, planners, reviewers): agent_id -> the one ID it may write fragments for.
  const reservations = ws ? safe(adhocPath(root), { reservations: [] })?.reservations || [] : [];
  const workflowState = state?.state ?? null;
  const planActive = PLAN_ACTIVE.includes(workflowState);
  // The guard's asks (deletions, off-plan changes, scripts the guard cannot see, ...) apply in every workspace and
  // regardless of auto_allow. What auto_allow controls is only what the hook may ALLOW itself (allowMode):
  // 'engine' (auto_allow false/"off", or an invalid config): the engine's own commands only; 'listed' (default,
  // also `true`): plus registered checks, read-only git/listing and in-plan writes; 'all': also every call without a concern.
  const autoAllow = ws;
  const allowMode = !ws || configInvalid ? 'engine'
    : (config.auto_allow === false || config.auto_allow === 'off') ? 'engine'
      : config.auto_allow === 'all' ? 'all' : 'listed';
  const ownedFiles = tasks.flatMap((t) => t.files_owned || []);
  const planFiles = planActive ? ownedFiles : [];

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

  // The re-plan allowance applies to the main session only, never under an invalid config, and only with a valid autopilot policy.
  const replan = ws && actor.kind === 'main' && !configInvalid ? replanAllowance(root) : null;
  const writeCheck = (rel, abs = `${root}/${rel}`, unc = false) => writeDecision({
    rel, abs, actor, hasWorkspace: ws, config, workflowState, planApprovalValid: planCovered, locks, reservations, planFiles, ownedFiles, autoAllow, allowMode, unc,
    sibling: rel === null ? siblingWorktreeOf(root, abs) : null, replanAllowance: replan,
  });

  return {
    ws, config, configErrors, configInvalid, state, workflowState, locks, reservations, tasks, planActive, autoAllow, allowMode, planCovered,
    commandContext: {
      actor, config, releaseApproved, checkCommand, toolName, aieosPath: aieosScript(), root,
      relToRoot: (abs) => relToRoot(abs, root), writeCheck: (rel) => writeCheck(rel), secretFilesPresent, currentBranch,
      autoAllow, allowMode, locksHeld: locks.length > 0, plannedChange, plannedDeletion, touched, validationCommands,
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

/**
 * While ai-eos.config.json is invalid the guards run on defaults plus the guard lists that could be read, and the
 * hook may allow nothing but the engine's own commands. A shell command, write or MCP call that would have passed
 * (allow or no opinion) therefore asks, with the config error. Denies and asks stay as they are; an exact engine
 * command (`aieos config validate`, the way to fix it) is never held back. Works on command results ({ reasons,
 * aieosOnly }) and write/MCP results ({ reason }).
 */
export function applyConfigGate(result, context) {
  if (!context?.configInvalid) return result;
  const base = result || { decision: null };
  if (base.decision === 'deny' || base.decision === 'ask' || base.aieosOnly) return base;
  const reason = `engineering/ai-eos.config.json is invalid (${(context.configErrors || []).slice(0, 3).join('; ')}); the guards run on defaults plus the guard lists that could still be read. Fix it (\`aieos config validate\`), then retry.`;
  return Array.isArray(base.reasons) || base.reasons === undefined && base.reason === undefined
    ? { ...base, decision: 'ask', reasons: [reason], tags: ['config_invalid'], categories: ['config_invalid'], concerns: [{ category: 'config_invalid', reason, paths: null }] }
    : { ...base, decision: 'ask', reason, tag: 'config_invalid', category: 'config_invalid' };
}

// ---------------------------------------------------------------- autopilot

// Ask categories that always reach a person, even under a valid autopilot policy (unioned with the
// engine's NEVER_TAGS): secrets, governance and policy files, outward-facing actions (push, merge,
// uploads, remote hosts, deploy), history rewrites, and targets outside the project or unresolvable.
export const NEVER_CATEGORIES = new Set([
  'secret', 'secrets', 'engine_record', 'policy_file', 'governance', 'git_push', 'git_history', 'deploy',
  'release_approval', 'risk_acceptance', 'unblock', 'outside_project', 'sibling_worktree', 'unresolvable',
  'pr_merge', 'network_upload', 'remote_exec', 'git_config', 'git_remote', 'replan', 'config_invalid',
]);

function neverSet() {
  const extra = NEVER_TAGS instanceof Set ? [...NEVER_TAGS] : Array.isArray(NEVER_TAGS) ? NEVER_TAGS : [];
  return new Set([...NEVER_CATEGORIES, ...extra]);
}

const ANCHORED = { anchored: true, nocase: NOCASE };
const wildcard = (pattern) => new RegExp(`^${String(pattern).split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');

function list(v) {
  return Array.isArray(v) ? v.map(String) : [];
}

/** Does the envelope's P2 section allow a kind (e.g. "dependency_add")? Accepts the array and object forms. */
function p2Allows(ap, kind) {
  const p2 = ap?.p2;
  if (Array.isArray(p2)) return p2.includes(kind);
  if (!p2 || typeof p2 !== 'object') return false;
  for (const k of ['allow', 'allowed', 'kinds']) if (Array.isArray(p2[k])) return p2[k].includes(kind);
  const v = p2[kind];
  return v === true || v === 'allow' || v === 'allowed' || (Boolean(v) && typeof v === 'object' && v.allowed !== false && v.enabled !== false);
}

function dependencyAllowlist(ap) {
  const p2 = ap?.p2 && typeof ap.p2 === 'object' && !Array.isArray(ap.p2) ? ap.p2 : {};
  return list(p2.dependency_allowlist ?? p2.dependency_add?.allowlist ?? ap?.dependency_allowlist);
}

function ecosystemAllowed(ap, concern) {
  const p2 = ap?.p2 && typeof ap.p2 === 'object' && !Array.isArray(ap.p2) ? ap.p2 : {};
  const eco = p2.ecosystems ?? p2.dependency_add?.ecosystems ?? ap?.ecosystems;
  if (!Array.isArray(eco)) return true;
  const names = [concern.ecosystem, concern.manager].filter(Boolean).map((x) => x.toLowerCase());
  return eco.some((e) => {
    const v = String(e).toLowerCase();
    return names.some((n) => v === n || v.split(/[^a-z0-9]+/).includes(n));
  });
}

// Plain registry package names only (no git/url/file/tarball specifiers).
const PLAIN_NPM = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const PLAIN_OTHER = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/i;
const ARCHIVE_NAME = /\.(?:tgz|tar|tar\.gz|zip|whl|txt|json|toml|lock|cfg|ini)$/i;
// Flags and wrappers that move an install outside the project or to a non-registry source.
const RISKY_INSTALL = /(?:^|[\s;&|(])(?:sudo|doas)\b|\s--?(?:g|global|location=global|user|system|prefix|root|target|registry|index-url|extra-index-url|find-links|git|path|url|editable|requirement|constraint)(?:[\s=]|$)|\s-[A-Za-z]*[gerc][A-Za-z]*(?:\s|$)|\byarn\s+global\b|\bcargo\s+install\b|\bgo\s+install\b/;

/** Is every package a plain registry name (no git/url/file/tarball specifier, no archive or manifest file)? */
function plainPackages(pkgs, ecosystem) {
  const re = ecosystem === 'npm' ? PLAIN_NPM : PLAIN_OTHER;
  return pkgs.length > 0 && pkgs.every((p) => typeof p === 'string' && re.test(p) && !ARCHIVE_NAME.test(p));
}

/** A dependency_add under an empty allowlist: allowed only for plain registry packages, with the command visible. */
function plainInstallOk(concern, command) {
  return typeof command === 'string' && command.trim() !== '' && !RISKY_INSTALL.test(` ${command}`)
    && Boolean(concern.ecosystem) && plainPackages(concern.packages || [], concern.ecosystem);
}

const LITERAL_PATH = (rel) => typeof rel === 'string' && rel !== '' && !/[*?[\]{}$`~]/.test(rel) && !rel.startsWith('-') && !rel.startsWith('/') && !/^[A-Za-z]:/.test(rel) && !rel.split('/').some((x) => x === '..' || x === '.' || x === '');

/** Does a branch-delete concern say the branch is merged (not force-deleted) and unprotected? */
function branchDeleteSafe(concern) {
  const text = String(concern.reason || '');
  const merged = concern.merged === true || (/\bmerged\b/i.test(text) && !/\bunmerged\b|\bnot (?:yet )?merged\b|\bforce/i.test(text));
  const unprotected = concern.protected === false || (concern.protected !== true && (!/\bprotected\b/i.test(text) || /\bunprotected\b|\bnot protected\b/i.test(text)));
  return merged && unprotected;
}

/**
 * Is one ask concern inside the autopilot envelope? Off-plan changes inside allowed_paths (outside
 * forbidden_paths); removals, bulk deletes and git discards of literal in-project paths a plan task owns
 * (inside the same paths); merged, unprotected branch deletes; dependency additions of an allowed
 * ecosystem (a non-empty allowlist restricts to its patterns; an empty one allows plain registry package
 * names); and removal of packages this workflow added (`added`, from the autopilot install notes).
 */
export function insideEnvelope(concern, ap, { tasks = [], command = null, added = [] } = {}) {
  const allowed = list(ap?.allowed_paths);
  const forbidden = list(ap?.forbidden_paths);
  const inPaths = (rel) => typeof rel === 'string' && rel && allowed.length > 0 && matchAny(rel, allowed, ANCHORED) && !(forbidden.length && matchAny(rel, forbidden, ANCHORED));
  const paths = Array.isArray(concern.paths) ? concern.paths : null;
  const ownedLiteral = () => {
    const owned = tasks.flatMap((t) => t.files_owned || []);
    return Boolean(paths?.length) && owned.length > 0 && paths.every((rel) => LITERAL_PATH(rel) && inPaths(rel) && matchAny(rel, owned, ANCHORED));
  };
  switch (concern.category) {
    case 'off_plan':
      return Boolean(paths?.length) && paths.every(inPaths);
    case 'removal': {
      const owned = tasks.flatMap((t) => t.files_owned || []);
      return Boolean(paths?.length) && owned.length > 0 && paths.every((rel) => inPaths(rel) && matchAny(rel, owned, ANCHORED));
    }
    case 'bulk_delete':
    case 'git_discard':
      return ownedLiteral();
    case 'git_branch_delete':
      return branchDeleteSafe(concern);
    case 'p2:dependency_add': {
      const allowlist = dependencyAllowlist(ap).map(wildcard);
      const pkgs = concern.packages || [];
      if (!p2Allows(ap, 'dependency_add') || !ecosystemAllowed(ap, concern) || pkgs.length === 0) return false;
      if (allowlist.length > 0) return pkgs.every((p) => allowlist.some((re) => re.test(p)));
      return plainInstallOk(concern, command);
    }
    case 'p2:dependency_remove': {
      // Only packages this workflow itself added (or, without a record, none): never a pre-existing dependency.
      const pkgs = concern.packages || [];
      const allowlist = dependencyAllowlist(ap).map(wildcard);
      return p2Allows(ap, 'dependency_add') && ecosystemAllowed(ap, concern) && pkgs.length > 0
        && pkgs.every((p) => added.includes(p) && (allowlist.length === 0 || allowlist.some((re) => re.test(p))));
    }
    default:
      return false;
  }
}

/** Packages the autopilot allowed this workflow to install (autopilot-notes.jsonl), for the removal rule. */
export function addedPackages(root, workflowId) {
  try {
    const file = `${workspace(root).dot}/autopilot-notes.jsonl`;
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.type === 'dependency_add' && (e.workflow_id || null) === (workflowId || null)).flatMap((e) => e.packages || []);
  } catch {
    return [];
  }
}

/** FYI note for an auto-allowed install: non-blocking, never throws. */
function noteAutoInstall(root, concern, { command, workflowId, actor }) {
  try {
    const entry = {
      at: nowIso(), type: 'dependency_add', source: 'autopilot', fyi: true, workflow_id: workflowId || null, ecosystem: concern.ecosystem || null,
      manager: concern.manager || null, packages: concern.packages || [], command: redactShell(command || '').slice(0, 300), agent_type: actor?.agentType || 'main',
    };
    fs.appendFileSync(`${workspace(root).dot}/autopilot-notes.jsonl`, `${JSON.stringify(entry)}\n`);
  } catch { /* observer only */ }
}

function safeStatus(root) {
  try {
    return autopilotStatus(root) || { valid: false };
  } catch {
    return { valid: false };
  }
}

/**
 * Apply the autopilot policy to a finalized guard decision (a command result { decision, reasons,
 * concerns } or a write result { decision, reason, category, tag }). Only `ask` changes, and only under
 * a valid (approved, unchanged) policy:
 *   - any never-list category        → unchanged (the prompt stays);
 *   - every concern inside the envelope → allow;
 *   - an unused one-shot grant for this exact command/path (answered inbox item) → allow, once;
 *   - a feature grant (allow-similar) of the current workflow covering every concern outside the envelope → allow;
 *   - otherwise                       → park: an inbox item opens (with a `similar` descriptor and the option
 *                                       allow-similar when the concern has one) and the call is denied with "parked as D-NNN".
 * Without a workspace or a valid policy, the result is returned exactly as given (1.7.0 behaviour).
 * @param {string} root
 * @param {object} result
 * @param {{ context: object, actor: object, toolName?: string, key: string, subject: string, rel?: string|null, command?: string|null }} p
 */
export function applyAutopilot(root, result, { context, actor, toolName = 'Bash', key, subject, rel = null, command: cmd = null }) {
  if (!result || result.decision !== 'ask' || !context?.ws) return result;
  const status = safeStatus(root);
  if (!status.valid) return result;
  const ap = status.policy || context.config?.autopilot || {};
  const isCommand = Array.isArray(result.reasons);
  const concerns = isCommand
    ? (result.concerns?.length ? result.concerns : (result.tags || ['other']).map((t) => ({ category: t, reason: result.reasons.join(' '), paths: null })))
    : [{ category: result.category || result.tag || 'other', reason: result.reason, paths: rel ? [rel] : null }];
  const never = neverSet();
  // plan_first (a source change before any plan exists): a plain deny, never parked in the inbox.
  if (result.plan_first || concerns.some((c) => c.plan_first)) {
    const why = 'plan first. The workflow has no approved plan yet, so source edits are paused; finish analysis and planning (tasks own the files), then implement.';
    return isCommand ? { ...result, decision: 'deny', reasons: [why], autopilot: 'plan_first' } : { ...result, decision: 'deny', reason: why, autopilot: 'plan_first' };
  }
  if (concerns.some((c) => never.has(c.category) || never.has(String(c.category).split(':')[0]))) return { ...result, autopilot: 'never' };
  const reasonText = isCommand ? result.reasons.join(' ') : result.reason;
  const allow = (why) => (isCommand
    ? { ...result, decision: 'allow', reasons: [why], autopilot: 'allow' }
    : { ...result, decision: 'allow', reason: why, autopilot: 'allow' });
  const command = cmd ?? (isCommand && typeof key === 'string' && key.startsWith('command:') ? key.slice('command:'.length) : null);
  const workflowId = context.state?.workflow_id || null;
  const env = { tasks: context.tasks || [], command, added: addedPackages(root, workflowId) };
  if (concerns.every((c) => insideEnvelope(c, ap, env))) {
    for (const c of concerns) if (c.category === 'p2:dependency_add') noteAutoInstall(root, c, { command, workflowId, actor });
    return allow(`inside the approved autopilot envelope (${[...new Set(concerns.map((c) => c.category))].join(', ')}).`);
  }
  const granted = consumeGrant(root, key);
  if (granted) return allow(`allowed once by the developer's answer to ${granted}.`);
  // Feature-scoped grants (allow-similar): the concerns outside the envelope must each match a grant of the
  // current workflow (same category; same ecosystem / inside the same directory / same command head).
  const outside = concerns.filter((c) => !insideEnvelope(c, ap, env));
  const forbidden = list(ap?.forbidden_paths);
  const inForbidden = (c) => forbidden.length > 0 && (c.paths || []).some((p) => typeof p === 'string' && matchAny(p, forbidden, ANCHORED));
  if (!outside.some(inForbidden)) {
    const viaGrants = useFeatureGrants(root, outside, { command, workflowId, nocase: NOCASE, key });
    if (viaGrants) return allow(`allowed for this feature by the developer's allow-similar (${viaGrants.join(', ')}).`);
  }
  // The `similar` descriptor offered with allow-similar: one shared by every concern outside the envelope,
  // never for a path inside forbidden_paths, and only within a workflow (grants expire with it).
  let similar = null;
  if (workflowId && !outside.some(inForbidden)) {
    const descs = outside.map((c) => similarOf(c, { command, never }));
    if (descs.length && descs.every(Boolean) && descs.every((d) => JSON.stringify(d) === JSON.stringify(descs[0]))) similar = descs[0];
  }
  const options = similar ? ['allow', SIMILAR_OPTION, 'deny'] : ['allow', 'deny'];
  const ownTask = actor?.kind === 'aieos-impl' ? (context.locks || []).find((l) => l.agent_id === actor.agentId)?.task_id : null;
  const item = openItem(root, {
    kind: 'permission',
    summary: `${toolName} ${subject}: ${reasonText}`.slice(0, 400),
    detail: { tool: toolName, subject, reasons: isCommand ? result.reasons : [result.reason], categories: [...new Set(concerns.map((c) => c.category))], actor: actor?.agentType || 'main', task: ownTask || null },
    options,
    recommended: 'allow',
    blocks: ownTask ? [ownTask] : [],
    key,
    similar,
    workflowId,
  });
  const message = `parked as ${item.id}: ${reasonText} The developer answers with /ai-eos:decide ${item.id} ${(item.options || options).join('|')}; meanwhile continue with other work${actor?.kind !== 'main' ? ` (report \`blocked\` with ${item.id} if this blocks your task)` : ''}.`;
  return isCommand
    ? { ...result, decision: 'deny', reasons: [message], parked: item.id, autopilot: 'park' }
    : { ...result, decision: 'deny', reason: message, parked: item.id, autopilot: 'park' };
}

// ---------------------------------------------------------------- re-plan allowance

/** engineering/.ai-eos/replan-allowance.json: the re-plan `autopilot replan <TASK>` granted, or absent (git-ignored, engine-written). */
export function replanAllowancePath(root) {
  return `${workspace(root).dot}/replan-allowance.json`;
}

/**
 * The re-plan allowance in force, or null: { task_id, workflow_id, granted_at, reason }. It is valid only for the
 * workflow that granted it, only while that workflow is RECOVERING, and only with a valid approved autopilot policy.
 * Callers add the actor (main session only) and the config (valid) conditions. Pure apart from the reads.
 */
export function replanAllowance(root) {
  const rec = safe(replanAllowancePath(root), null);
  if (!rec || typeof rec.task_id !== 'string' || !rec.task_id || typeof rec.workflow_id !== 'string' || !rec.workflow_id) return null;
  const state = safe(workspace(root).state, null);
  if (state?.state !== 'RECOVERING' || state.workflow_id !== rec.workflow_id) return null;
  return safeStatus(root).valid ? rec : null;
}

/**
 * Grant the re-plan allowance for one task: the main session may then edit tasks.json and plan.md without the
 * `replan` question, until plan check --submit clears it. Returns null (nothing written) when there is no workflow.
 */
export function grantReplanAllowance(root, { taskId, reason = '', scope = null }) {
  const workflowId = safe(workspace(root).state, null)?.workflow_id;
  if (!workflowId) return null;
  const rec = { task_id: String(taskId), workflow_id: workflowId, granted_at: nowIso(), reason: redact(String(reason)).slice(0, 300), ...(scope ? { scope } : {}) };
  atomicWriteJson(replanAllowancePath(root), rec);
  return rec;
}

/** Clear the re-plan allowance (plan check --submit). Idempotent. */
export function clearReplanAllowance(root) {
  try { fs.rmSync(replanAllowancePath(root), { force: true }); } catch { /* best effort: it is also void outside RECOVERING */ }
}

// ---------------------------------------------------------------- prompts.jsonl

// Shell commands carry secrets unquoted (`TOKEN=abc …`, `--password abc`), which the generic rules miss.
const SHELL_SECRET_NAME = '(?:api[_-]?key|secret|token|passwd|password|client[_-]?secret|access[_-]?key|credential)';
const SHELL_SECRET_RULES = [
  new RegExp(`(\\b[A-Za-z0-9_-]*${SHELL_SECRET_NAME}[A-Za-z0-9_-]*\\s*=\\s*)[^\\s;&|]+`, 'gi'),
  new RegExp(`(--?[A-Za-z0-9_-]*${SHELL_SECRET_NAME}[A-Za-z0-9_-]*(?:\\s+|=))[^\\s;&|-][^\\s;&|]*`, 'gi'),
];
function redactShell(text) {
  let out = redact(String(text ?? ''));
  for (const re of SHELL_SECRET_RULES) out = out.replace(re, '$1[REDACTED]');
  return out;
}

/**
 * Record a guard ask (or a park) in engineering/.ai-eos/prompts.jsonl for `aieos report prompts`:
 * { at, tool, command, tag, tags, decision, parked, agent_type, message }. Observer only: never throws.
 */
export function logGuardPrompt(root, { result, tool, command, actor }) {
  try {
    if (!result || !(result.decision === 'ask' || result.parked)) return;
    if (!hasWorkspace(root)) return;
    const categories = result.categories?.length ? result.categories : result.concerns?.length ? result.concerns.map((c) => c.category) : [result.category || result.tag || (result.tags || [])[0] || 'other'];
    const message = Array.isArray(result.reasons) ? result.reasons.join(' ') : result.reason;
    const entry = {
      at: nowIso(), source: 'guard', tool: tool || 'Bash', command: redactShell(command).slice(0, 500), tag: categories[0] || 'other',
      tags: [...new Set(categories)], decision: result.parked ? 'park' : 'ask', parked: result.parked || null,
      agent_type: actor?.agentType || 'main', message: redactShell(message).slice(0, 300),
    };
    fs.appendFileSync(`${workspace(root).dot}/prompts.jsonl`, `${JSON.stringify(entry)}\n`);
  } catch { /* observer only */ }
}
