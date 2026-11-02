// Guard policy: pure decision functions used by the PreToolUse hooks.
// Decisions: 'deny' | 'ask' | 'allow' | null (no opinion: Claude Code's own permissions apply).
// Hooks emit 'allow' only for an exact invocation of this plugin's own aieos engine with a
// read-only or engine subcommand; everything else is escalated (ask/deny) or left to the
// user's permission settings. These are guardrails, not a security boundary.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globsMayOverlap, matchAny, matchGlob } from './glob.mjs';
import { IMPLEMENTATION_AGENTS, PLUGIN_PREFIX, READ_ONLY_AGENTS } from './agents.mjs';
import { normalizeAbs, toPosix } from './paths.mjs';
import { baseName, parseCommand, SHELLS } from './shell.mjs';

// Windows and macOS (default APFS) file systems are case-insensitive.
export const NOCASE = process.platform === 'win32' || process.platform === 'darwin';

// ---------------------------------------------------------------- paths

export const SECRET_PATHS = [
  '.env', '.env.*', '.envrc', '.dev.vars', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.kdbx',
  'id_rsa', 'id_rsa.*', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ed25519.*', '.npmrc', '.pypirc', '.netrc', '_netrc',
  '.pgpass', '.htpasswd', '.git-credentials', 'credentials', 'credentials.json', '*.tfvars', '*.tfstate', '*.tfstate.*',
  'secrets.{json,yml,yaml,toml,env,ini,txt,properties}', '*.secret', '*.secrets', 'service-account*.json',
  'serviceAccountKey*.json', 'client_secret*.json', 'application_default_credentials.json', 'local.settings.json',
  '**/.aws/**', '**/.ssh/**', '**/.gnupg/**', '**/.docker/config.json', '**/.kube/config', '**/.config/gh/hosts.yml',
  '**/.config/gcloud/**', '**/.azure/**',
];
export const SECRET_EXCEPTIONS = [
  '.env.example', '.env.sample', '.env.template', '.env.dist', '*.pub', '*.example', '*.sample', '*.template',
  'known_hosts',
];
// Representative names used to test whether a glob (".env*", "**/*.pem") could reach a secret.
const SECRET_SAMPLES = [
  '.env', '.env.local', '.env.production', '.envrc', 'id_rsa', 'id_ed25519', 'server.pem', 'server.key',
  'credentials.json', 'secrets.json', '.npmrc', '.netrc', '.git-credentials', 'terraform.tfvars', 'terraform.tfstate',
  'service-account.json', 'client_secret.json', 'local.settings.json',
];
// Written only by the aieos engine and hooks, never by tools.
export const ENGINE_PROTECTED = [
  'engineering/.ai-eos/approvals.json', 'engineering/.ai-eos/state.json', 'engineering/.ai-eos/locks.json',
  'engineering/.ai-eos/recovery.json', 'engineering/.ai-eos/findings.json', 'engineering/.ai-eos/touched.json',
  'engineering/.ai-eos/prompts.jsonl', 'engineering/.ai-eos/adhoc.json', 'engineering/.ai-eos/inbox.json',
  'engineering/.ai-eos/session.json',
  'engineering/.ai-eos/evidence/**', 'engineering/.ai-eos/reports/**', 'engineering/.ai-eos/checkpoints/**',
  'engineering/checks.md', 'engineering/recovery-log.md',
];
// Engineering artifacts each agent may write (in addition to engineering/notes/**).
const AGENT_ENGINEERING_FILES = {
  'requirement-analyst': ['engineering/requirements.md'],
  'repository-analyst': ['engineering/repo-analysis.md'],
  'architecture-analyst': ['engineering/architecture.md'],
  'release-engineer': ['engineering/release-notes.md'],
};
// Fan-out fragments (P11/P12): an analyst writes its survey/requirements fragment, a task planner its
// draft, named after its own ad-hoc ID. The agent type is bound to its ID prefix (a repository analyst
// may write analysis/REPO-NNN.md but never REQAN-NNN.md, a planner only drafts/PLANDR-NNN.json), and
// (Q3) the ID itself must be the reservation bound to the calling agent_id: the orchestrator reserves it
// (`aieos lock reserve <ID> --agent <type>`, adhoc.json) and the agent's `aieos claim <ID>` binds it.
const AGENT_FRAGMENTS = {
  'repository-analyst': /^engineering\/\.ai-eos\/analysis\/REPO-[0-9]{3,}\.md$/,
  'requirement-analyst': /^engineering\/\.ai-eos\/analysis\/REQAN-[0-9]{3,}\.md$/,
  'architecture-analyst': /^engineering\/\.ai-eos\/analysis\/ARCHAN-[0-9]{3,}\.md$/,
  'task-planner': /^engineering\/\.ai-eos\/drafts\/PLANDR-[0-9]{3,}\.json$/,
};
const ORCHESTRATOR_FILES = ['engineering/.ai-eos/tasks.json', 'engineering/ai-eos.config.json'];
const GOVERNANCE_FILES = ['engineering/ai-eos.config.json', '**/.claude/**', '.mcp.json', 'engineering/.ai-eos/tasks.json'];

const P2_GROUPS = [
  {
    kind: 'dependency manifest/lockfile',
    globs: [
      'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock',
      'requirements*.txt', 'pyproject.toml', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'uv.lock', 'setup.py', 'setup.cfg',
      'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.lockfile',
      '*.csproj', 'packages.config', 'Directory.Packages.props', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock',
      'composer.json', 'composer.lock', 'pubspec.yaml', 'pubspec.lock', 'Gemfile', 'Gemfile.lock', 'Podfile', 'Podfile.lock',
    ],
  },
  {
    kind: 'database schema/migration',
    globs: ['**/migrations/**', '**/migrate/**', '**/alembic/**', '**/db/migrate/**', '**/schema.prisma', '*.sql', '**/flyway/**', '**/liquibase/**'],
  },
  {
    kind: 'authentication/authorization/security code',
    globs: ['**/auth/**', '**/authentication/**', '**/authorization/**', '**/security/**', '**/permissions/**', '**/rbac/**', '**/iam/**'],
  },
  {
    kind: 'CI/CD or infrastructure',
    globs: [
      '**/.github/workflows/**', '.gitlab-ci.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml',
      '**/.circleci/**', 'Dockerfile', 'Dockerfile.*', '*.dockerfile', 'docker-compose*.yml', 'docker-compose*.yaml',
      'compose.yml', 'compose.yaml', '*.tf', '**/terraform/**', '**/k8s/**', '**/kubernetes/**', '**/helm/**',
      '**/charts/**', 'serverless.yml', 'vercel.json', 'netlify.toml', 'fly.toml', 'app.yaml', 'Procfile', '**/CODEOWNERS',
    ],
  },
  { kind: 'Claude Code configuration', globs: ['**/.claude/**', '.mcp.json', 'CLAUDE.md'] },
  { kind: 'AI-EOS governance configuration', globs: ['engineering/ai-eos.config.json'] },
];

const opts = (extra = {}) => ({ nocase: NOCASE, ...extra });

export function isSecretPath(p, extra = []) {
  const posix = toPosix(p).replace(/^(\.\/)+/, '');
  if (matchAny(posix, SECRET_EXCEPTIONS, opts())) return false;
  return matchAny(posix, [...SECRET_PATHS, ...extra], opts());
}

/** Could a glob such as ".env*" or "**\/*.pem" match a secret file? */
export function globTouchesSecrets(glob, extra = []) {
  const g = toPosix(glob).replace(/^(\.\/)+/, '');
  if (!/[*?[{]/.test(g)) return isSecretPath(g, extra);
  const base = g.includes('/') ? g.slice(g.lastIndexOf('/') + 1) : g;
  return SECRET_SAMPLES.some((name) => !matchAny(name, SECRET_EXCEPTIONS, opts()) && matchGlob(name, base, opts()));
}

export function isEngineProtected(rel) {
  if (rel === null) return false;
  const r = rel.replace(/\/+$/, '');
  if (/^engineering\/\.ai-eos$/i.test(r)) return true;
  return matchAny(r, ENGINE_PROTECTED, opts({ anchored: true }));
}

/** Does a (possibly globbed) relative target touch engine records? */
function targetTouchesEngine(rel) {
  if (isEngineProtected(rel)) return true;
  if (/[*?[{]/.test(rel)) {
    return ENGINE_PROTECTED.some((g) => globsMayOverlap(rel, g, opts({ anchored: true }))) || globsMayOverlap(rel, 'engineering/.ai-eos/**', opts({ anchored: true }));
  }
  return false;
}

export function isVcsInternal(p) {
  return /(^|\/)\.git(\/|$)/i.test(toPosix(p));
}

/** Returns the P2 group kind for a project-relative path, or null. */
export function sensitiveKind(rel, extra = []) {
  if (rel === null) return null;
  for (const group of P2_GROUPS) {
    if (matchAny(rel, group.globs, opts())) return group.kind;
  }
  if (extra.length && matchAny(rel, extra, opts())) return 'project-defined sensitive path';
  return null;
}

/** Classify the actor behind a tool call from hook input fields. */
export function actorOf(agentType, agentId) {
  if (!agentType || !agentId) return { kind: 'main', agentType: null, agentId: null, agent: null };
  if (agentType.startsWith(PLUGIN_PREFIX)) {
    const agent = agentType.slice(PLUGIN_PREFIX.length);
    if (IMPLEMENTATION_AGENTS.includes(agent)) return { kind: 'aieos-impl', agentType, agentId, agent };
    if (READ_ONLY_AGENTS.includes(agent)) return { kind: 'aieos-readonly', agentType, agentId, agent };
  }
  return { kind: 'other-subagent', agentType, agentId, agent: null };
}

const RUNNING = ['IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING'];
// States in which an approved plan is being executed: changes should stay inside it.
export const PLAN_ACTIVE = ['READY', ...RUNNING];

/** Is a project-relative path covered by any approved plan task's file ownership? */
export function inPlan(rel, planFiles) {
  return Boolean(rel !== null && rel !== undefined && planFiles?.length && matchAny(rel, planFiles, opts({ anchored: true })));
}

/** Does a list of owned globs cover a P2 group of the given kind (e.g. a planned dependency change)? */
export function ownsSensitiveKind(files, kind, extra = []) {
  return (files || []).some((f) => sensitiveKind(f, extra) === kind || sensitiveKind(f.replace(/\/\*\*$|\/\*$/, '/x'), extra) === kind);
}

/** Is `rel` the fan-out fragment (analysis/<REPO|REQAN|ARCHAN>-NNN.md, drafts/PLANDR-NNN.json) this agent type may write? */
export function isOwnFragment(agent, rel) {
  const re = AGENT_FRAGMENTS[agent];
  if (!re || rel === null || rel === undefined) return false;
  const r = toPosix(rel);
  // Case-insensitive file systems: compare the directory part case-insensitively, the ID exactly.
  return re.test(NOCASE ? r.replace(/^engineering\/\.ai-eos\/(analysis|drafts)\//i, (m) => m.toLowerCase()) : r);
}

/** The ad-hoc ID a fragment path is named after (analysis/<ID>.md, drafts/<ID>.json), or null. */
export function fragmentIdOf(rel) {
  const m = /^engineering\/\.ai-eos\/(?:analysis|drafts)\/([A-Za-z]+-[0-9]{3,})\.(?:md|json)$/i.exec(toPosix(String(rel ?? '')));
  return m ? m[1] : null;
}

/**
 * Q3: a fragment write needs the reservation bound to this agent instance, for exactly the path's ID.
 * Returns a deny decision, or null when the write is the agent's own bound fragment.
 */
function fragmentBindingDecision(actor, rel, reservations) {
  const id = fragmentIdOf(rel);
  const own = (reservations || []).find((r) => r && r.agent_id === actor.agentId);
  if (!own) {
    return { decision: 'deny', reason: `This ${actor.agentType} instance is not bound to ${id}: run \`aieos claim ${id}\` first (the orchestrator reserves it with \`aieos lock reserve ${id} --agent ${actor.agent}\`).` };
  }
  if (own.id !== id) {
    return { decision: 'deny', reason: `${rel} belongs to ${id}, but this ${actor.agentType} instance is bound to ${own.id}; write only your own fragment.` };
  }
  return null;
}

function agentMayWriteEngineering(actor, rel) {
  if (isOwnFragment(actor.agent, rel)) return true;
  const allowed = [...(AGENT_ENGINEERING_FILES[actor.agent] || []), 'engineering/notes/**'];
  return matchAny(rel, allowed, opts({ anchored: true }));
}

/**
 * Decide on a Write/Edit to `abs`.
 * ctx: { rel, abs, actor, hasWorkspace, config, workflowState, planApprovalValid, locks, reservations (adhoc.json), unc,
 *        planFiles (all approved tasks' files_owned), autoAllow (config.auto_allow with a workspace) }
 *
 * With autoAllow, a write the guard has no objection to is returned as 'allow' (no permission
 * prompt), except an off-plan change: the main session (or a non-AI-EOS subagent) editing
 * application code that no task of the approved plan owns while the plan is being executed.
 */
export function writeDecision(ctx) {
  const d = baseWriteDecision(ctx);
  const { rel, actor } = ctx;
  if (d.decision || !ctx.hasWorkspace || ctx.unc || rel === null || rel === undefined) return d;
  const state = ctx.workflowState;
  // The plan being executed is defined by tasks.json and plan.md (both under the approval hash).
  // Changing them mid-run is a re-plan, not an edit: it must reach a person in every permission mode.
  if (actor.kind === 'main' && PLAN_ACTIVE.includes(state) && PLAN_DEFINITION_FILES.includes(rel)) {
    return {
      decision: 'ask', tag: 'replan', category: 'replan',
      reason: `${rel} defines the plan being executed (${state}); changing it now invalidates the approval and returns the workflow to AWAITING_APPROVAL. Confirm this re-plan.`,
    };
  }
  if (!ctx.autoAllow) return d;
  const inEngineering = /^engineering\//i.test(rel);
  if ((actor.kind === 'main' || actor.kind === 'other-subagent') && PLAN_ACTIVE.includes(state) && !inEngineering && !inPlan(rel, ctx.planFiles)) {
    return { decision: 'ask', tag: 'off_plan', category: 'off_plan', reason: `${rel} is outside the approved plan's file ownership; confirm this off-plan change.` };
  }
  if (actor.kind === 'main' && ['ANALYZING', 'PLANNING'].includes(state) && !inEngineering && rel !== 'CLAUDE.md') {
    return { decision: 'ask', tag: 'off_plan', category: 'off_plan', reason: `${rel}: the workflow is ${state} and there is no plan yet; source changes belong to planned tasks. Confirm this change.` };
  }
  return { decision: 'allow', reason: 'within policy and the approved plan (auto_allow)' };
}

// Files whose content the plan approval hash covers.
export const PLAN_DEFINITION_FILES = ['engineering/.ai-eos/tasks.json', 'engineering/plan.md'];
const GOVERNANCE_KINDS = new Set(['Claude Code configuration', 'AI-EOS governance configuration']);
// Coarse tag (governance / p2, used by guards.concerns) and fine category (used by the autopilot policy) of a P2 path.
function p2Tag(kind) {
  if (GOVERNANCE_KINDS.has(kind)) return { tag: 'governance', category: 'governance' };
  return { tag: 'p2', category: `p2:${String(kind).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}` };
}

// ---------------------------------------------------------------- ask categories
// Every `ask` carries a fine-grained category (the autopilot policy routes on it: allow inside the
// envelope, park, or leave to a person). `tags` keeps the coarse 1.7.0 classification
// (removal, p2, off_plan, replan, governance, script, other) used by guards.concerns.
export const ASK_CATEGORIES = [
  'off_plan', 'replan', 'removal', 'governance', 'p2:dependency_add', 'p2:dependency_remove', 'p2:dependency_update', 'p2:migration',
  'p2:<sensitive path kind>', 'outside_project', 'nesting', 'check_command', 'nonstandard_node', 'temp_script', 'modified_script',
  'stdin_shell_script', 'stdin_script', 'pipe_exec', 'inline_script', 'bulk_write', 'unknown_delete', 'pipe_delete', 'bulk_delete',
  'rsync_delete', 'shred', 'permissions', 'secrets', 'unresolvable', 'secret', 'deploy',
  'git_push', 'git_discard', 'git_branch_delete', 'git_history', 'git_config', 'git_no_verify', 'git_tag_delete', 'git_remote',
  'pr_merge', 'migration_destructive', 'system_package', 'container_remove', 'process_kill', 'system_service',
  'crontab', 'network_upload', 'remote_exec', 'sensitive_command',
];
const SCRIPT_CATEGORIES = new Set(['temp_script', 'modified_script', 'stdin_script', 'inline_script']);
/** The coarse 1.7.0 tag of a category. */
export function coarseTag(category) {
  if (!category) return 'other';
  if (['off_plan', 'replan', 'removal', 'governance', 'p2', 'script', 'other'].includes(category)) return category;
  if (category.startsWith('p2:')) return 'p2';
  if (SCRIPT_CATEGORIES.has(category)) return 'script';
  return 'other';
}

// Package manager -> ecosystem, named as autopilot's p2.ecosystems names them (lib/autopilot.mjs MANIFESTS).
const DEP_ECOSYSTEM = {
  npm: 'npm', pnpm: 'npm', yarn: 'npm', bun: 'npm', pip: 'pypi', pip3: 'pypi', uv: 'pypi', pipx: 'pypi', poetry: 'pypi',
  pipenv: 'pypi', conda: 'pypi', mamba: 'pypi', go: 'go', cargo: 'cargo', composer: 'composer', dotnet: 'nuget', nuget: 'nuget',
  flutter: 'pub', dart: 'pub', gem: 'rubygems', bundle: 'rubygems', bundler: 'rubygems',
};
/** Classify a dependency change: { category, ecosystem, manager, packages[] } (package names without versions). */
export function dependencyInfo(head, args, dep) {
  const verb = String(dep || '').split(' ')[1] || '';
  let category = 'p2:dependency_update';
  if (/^(install|i|add|isntall|in|require|get)$/.test(verb) || (head === 'uv' && verb === 'pip')) category = 'p2:dependency_add';
  if (/^(uninstall|remove|rm|un|r|del|purge|-R|delete|unlink)$/.test(verb)) category = 'p2:dependency_remove';
  if (/^(add|remove)$/.test(verb) && head === 'dotnet') category = verb === 'add' ? 'p2:dependency_add' : 'p2:dependency_remove';
  if (head === 'go' && verb !== 'get') category = 'p2:dependency_update';
  if (head === 'cargo' && verb === 'install') category = 'p2:dependency_update';
  const v = verbArgs(args);
  const skip = new Set(['install', 'i', 'add', 'pip', 'package', 'require', 'get', 'pub', 'in']);
  const packages = positional(v.slice(1)).filter((x) => !skip.has(x)).map((x) => {
    let n = String(x);
    if (/^@[^/]+\/[^@]+/.test(n)) n = n.replace(/^(@[^/]+\/[^@]+)@.*$/, '$1');
    else n = n.replace(/@.*$/, '');
    return n.replace(/\[.*\]$/, '').replace(/[=<>~!;].*$/, '').trim();
  }).filter(Boolean);
  return { category, ecosystem: DEP_ECOSYSTEM[head] || null, manager: head, packages };
}

function baseWriteDecision(ctx) {
  const { rel, abs, actor, hasWorkspace, config } = ctx;
  const guards = config?.guards || {};
  const sub = actor.kind !== 'main';
  const exempt = rel !== null && (guards.exempt_paths || []).length && matchAny(rel, guards.exempt_paths, opts({ anchored: true }));

  if (ctx.unc) {
    return sub
      ? { decision: 'deny', reason: `Network/device path ${abs} is not allowed for agents.` }
      : { decision: 'ask', tag: 'other', category: 'outside_project', reason: `Writing to a network/device path (${abs}); confirm it.` };
  }
  if (isVcsInternal(abs)) return { decision: 'deny', reason: 'Writing inside .git/ is blocked (VCS internals and git hooks).' };
  if (!exempt && isSecretPath(abs, guards.extra_secret_paths || [])) {
    return { decision: 'deny', reason: `${rel ?? abs} looks like a secret/credential file; AI-EOS never writes secrets. Edit it yourself if needed.` };
  }
  if (rel === null) {
    // Another AI-EOS feature runs in a sibling worktree: its files belong to that session, for everyone.
    if (ctx.sibling) return { decision: 'deny', reason: `${abs} is inside the AI-EOS worktree "${ctx.sibling.name}" (${ctx.sibling.path}); work on that feature in a session started there.` };
    if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') {
      return { decision: 'deny', reason: `AI-EOS agents may only write inside the project (${abs} is outside it).` };
    }
    return { decision: null };
  }
  if (isEngineProtected(rel)) {
    return { decision: 'deny', reason: `${rel} is written only by the aieos engine (evidence, approvals, state). Use the aieos CLI instead.` };
  }
  if (!exempt && (guards.extra_protected_paths || []).length && matchAny(rel, guards.extra_protected_paths, opts({ anchored: true }))) {
    return { decision: 'deny', reason: `${rel} is protected by ai-eos.config.json (guards.extra_protected_paths).` };
  }
  if (sub && matchAny(rel, GOVERNANCE_FILES, opts({ anchored: true }))) {
    return { decision: 'deny', reason: `${rel} may be changed only by the main session (governance/configuration).` };
  }
  if (!hasWorkspace) return { decision: null };

  const inEngineering = /^engineering\//i.test(rel);
  const lockOwning = (ctx.locks || []).find((l) => matchAny(rel, l.files_owned, opts({ anchored: true })));

  if (actor.kind === 'aieos-readonly' || (actor.kind === 'aieos-impl' && inEngineering)) {
    if (inEngineering && isOwnFragment(actor.agent, rel)) return fragmentBindingDecision(actor, rel, ctx.reservations) || { decision: null };
    if (inEngineering && agentMayWriteEngineering(actor, rel)) return { decision: null };
    if (actor.kind === 'aieos-readonly') {
      return { decision: 'deny', reason: `${actor.agentType} is read-only for application code and may write only its own engineering artifact (blocked: ${rel}).` };
    }
    return { decision: 'deny', reason: `${rel} is an engineering artifact owned by another role; report the information in your final report instead.` };
  }

  if (actor.kind === 'aieos-impl') {
    if (config.require_plan_approval && !ctx.planApprovalValid) {
      return { decision: 'deny', reason: 'The plan is not approved (or changed after approval). Implementation is blocked until the developer types /ai-eos:plan approve.' };
    }
    const own = (ctx.locks || []).find((l) => l.agent_id === actor.agentId);
    if (!own) {
      return { decision: 'deny', reason: `This ${actor.agentType} instance has not claimed a task. Run \`node <aieos> claim <TASK>\` first (see your task packet).` };
    }
    if (!matchAny(rel, own.files_owned, opts({ anchored: true }))) {
      return {
        decision: 'deny',
        reason: `${rel} is outside ${own.task_id}'s file ownership (${own.files_owned.join(', ')}). Report the need as a blocker instead of editing it.`,
      };
    }
    // The developer already approved this task's ownership of the file in the plan (plan approval
    // is bound to the plan hash), so a P2 file the task owns needs no second confirmation.
    const kind = exempt ? null : sensitiveKind(rel, guards.extra_sensitive_paths || []);
    if (kind && !ctx.planApprovalValid) return { decision: 'ask', ...p2Tag(kind), reason: `P2 sensitive change (${kind}) by ${own.task_id}: ${rel}. Requires your approval.` };
    return { decision: null };
  }

  if (actor.kind === 'other-subagent' && RUNNING.includes(ctx.workflowState) && lockOwning) {
    return { decision: 'deny', reason: `${rel} is owned by running task ${lockOwning.task_id}; only its AI-EOS agent may modify it.` };
  }

  if (actor.kind === 'main') {
    if (config.require_plan_approval && ctx.workflowState === 'AWAITING_APPROVAL' && !inEngineering) {
      return {
        decision: 'deny',
        reason: 'An AI-EOS plan is awaiting approval, so source edits are paused. Ask the developer to type /ai-eos:plan approve (or revise the plan in engineering/).',
      };
    }
    if (lockOwning && lockOwning.agent_id) {
      return { decision: 'deny', reason: `${rel} is being modified by the agent running ${lockOwning.task_id}; wait for its report to avoid conflicting edits.` };
    }
  }

  const kind = exempt ? null : sensitiveKind(rel, guards.extra_sensitive_paths || []);
  const plannedP2 = kind !== 'Claude Code configuration' && ctx.planApprovalValid && PLAN_ACTIVE.includes(ctx.workflowState) && inPlan(rel, ctx.planFiles);
  if (kind && !plannedP2 && !(kind === 'Claude Code configuration' && rel === 'CLAUDE.md' && actor.kind === 'main')) {
    return { decision: 'ask', ...p2Tag(kind), reason: `P2 sensitive change (${kind}): ${rel}. Requires your approval.` };
  }
  return { decision: null };
}

/** Decide on a Read/Grep of a path. */
export function readDecision({ abs, config }) {
  const guards = config?.guards || {};
  if (isSecretPath(abs, guards.extra_secret_paths || []) || isSecretPath(`${toPosix(abs).replace(/\/+$/, '')}/x`, guards.extra_secret_paths || [])) {
    return {
      decision: 'deny',
      reason: `${toPosix(abs).split('/').filter(Boolean).pop()} looks like a secret/credential location. AI-EOS does not read secrets into context. Use the matching .env.example or ask the developer for the variable NAMES.`,
    };
  }
  return { decision: null };
}

// ---------------------------------------------------------------- commands

const SEVERITY = { allow: 0, null: 0, ask: 1, deny: 2 };
// Commands that may take a secret file as an argument without exposing its contents.
const SECRET_ARG_OK = new Set([
  'ls', 'dir', 'stat', 'test', '[', 'file', 'touch', 'rm', 'del', 'remove-item', 'ri', 'erase', 'chmod', 'chown',
  'source', '.', 'wc', 'du', 'cd', 'pushd', 'mkdir', 'git', 'test-path', 'get-item', 'gi', 'cp', 'copy', 'copy-item', 'cpi',
]);
const MUTATORS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'tee', 'touch', 'truncate', 'mkdir', 'ln', 'install', 'chmod', 'chown', 'patch', 'shred',
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'remove-item', 'ri', 'del', 'erase', 'rd', 'move-item', 'mi',
  'move', 'copy-item', 'cpi', 'copy', 'new-item', 'ni', 'clear-content', 'clc', 'rename-item', 'rni', 'ren', 'rsync',
]);
const INTERPRETERS = new Set(['node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'py', 'pypy', 'perl', 'ruby', 'php', 'lua', 'osascript', 'powershell', 'pwsh']);
// Everything that executes a script file given as its first argument (for the touched-script rule).
const SCRIPT_RUNNERS = new Set([...INTERPRETERS, 'tsx', 'ts-node', 'babel-node', 'coffee', 'elixir', 'Rscript']);
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'mongo', 'mongosh', 'cqlsh', 'redis-cli']);
const DOWNLOADERS = /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|aria2c|downloadstring|downloadfile|net\.webclient)\b/i;
const SECRET_FILE_TEXT = /(?<![\w$])\.env(\.[\w-]+)?\b|id_rsa|id_ed25519|credentials\.json|\.npmrc|\.netrc|\.pem\b|\.pgpass|\.git-credentials/i;
const SNAPSHOT_TOOLS = new Set(['jest', 'vitest', 'npm', 'pnpm', 'yarn', 'bun', 'mocha', 'ava', 'playwright']);
const ARTIFACT_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', 'target', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.cache', 'tmp', '.tmp', '.turbo', '.parcel-cache', '.svelte-kit', 'obj', '.gradle', '.dart_tool',
]);
const SECRET_VAR = /\$(?:env:)?\{?[A-Za-z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|PWD_?KEY|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|AUTH|DATABASE_URL|CONNECTION_?STRING|DSN)[A-Za-z0-9_]*\}?/i;
const SECRET_NAME = /^[A-Za-z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|DATABASE_URL|CONNECTION_?STRING|DSN)[A-Za-z0-9_]*$/i;
const PROD = /(^|[^a-z])(prod|production|prd|live)([^a-z]|$)/i;
const NON_PROD = /(^|[^a-z])(staging|stage|preview|dev|development|test|qa|sandbox|local|kind|minikube|docker-desktop|k3d|rancher-desktop)([^a-z]|$)/i;
const ENGINE_RECORD_TEXT = /approvals\.json|\.ai-eos[\\/](state|locks|recovery|findings|touched|adhoc|inbox|session)\.json|\.ai-eos[\\/](evidence|reports)|checks\.md|recovery-log\.md|ai-eos\.config\.json/i;
const ENV_ACCESS_TEXT = /process\.env|os\.environ|getenv\s*\(|ENV\[|\$env:|\[environment\]::getenvironmentvariable/i;
const WRITE_API_TEXT = /writeFile|appendFile|createWriteStream|\.write\(|open\([^)]*,\s*['"][wax+]|unlink|rmSync|rmdirSync|renameSync|copyFile|remove\(|rmtree|write_text|write_bytes|shutil\.|os\.rename|os\.replace|fs\.rm\b|mkdirSync|Set-Content|Out-File|Add-Content|Remove-Item|\[(system\.)?io\.file\]::/i;
// Tools that write files the guard cannot enumerate (bulk writers): only Write/Edit keep agents inside ownership.
const BULK_WRITERS = new Set(['tar', 'unzip', '7z', '7za', 'gunzip', 'bunzip2', 'unxz', 'sponge', 'rimraf', 'del-cli', 'trash-cli', 'shx']);
// Files that are tests: running them directly is normal agent work, not a bypass of the modified-script rule.
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]*\.py$|_test\.(go|py|rb|rs)$/i;
const ENV_SELECTORS = /^--?(stage|env|environment|context|kube-context|project|app|alias|target|profile|branch|channel|namespace|e|a|s|n)$/i;

const isFlag = (w) => /^--?[A-Za-z]/.test(w);
const positional = (args) => args.filter((a) => !isFlag(a));
const hasShortFlag = (args, letter) => args.some((a) => a.startsWith('-') && !a.startsWith('--') && a.slice(1).includes(letter));

function expandHome(t) {
  const s = toPosix(t);
  if (/^~(\/|$)/.test(s)) return path.posix.join(toPosix(os.homedir()), s.slice(1));
  if (/^\$(HOME|\{HOME\}|env:USERPROFILE|env:HOMEPATH)(\/|$)/i.test(s)) return path.posix.join(toPosix(os.homedir()), s.replace(/^\$\{?[A-Za-z:]+\}?/, ''));
  return s;
}

export function isRootish(target, ctx = {}) {
  const raw = String(target).trim().replace(/^["']|["']$/g, '');
  const p = toPosix(raw).replace(/\/+$/, '') || '/';
  if (/^(\/|\/\*|~|~\/\*|\$HOME(\/\*)?|\$\{HOME\}(\/\*)?|\$PWD|\$\{PWD\}|\$\(pwd\)|`pwd`|\.|\.\/\*|\.\.|\.\.\/\*?|\*|\.\*|\/[a-z]|\/[a-z]\/\*|[A-Za-z]:|[A-Za-z]:\/\*|\/mnt\/[a-z]|\/mnt\/[a-z]\/\*|%[A-Za-z]+%|\$env:[A-Za-z]+)$/i.test(p)) return true;
  if (/^(~|\$env:(USERPROFILE|HOMEPATH)|\$HOME)\/?\*?$/i.test(p)) return true;
  if (/^\/(usr|etc|var|bin|sbin|boot|lib|lib64|opt|home|root|srv|sys|proc|dev|System|Windows|Users|Applications|Library|private)(\/\*)?$/i.test(p)) return true;
  // A user's home directory: /home/<u>, /Users/<u>, /c/Users/<u>, C:/Users/<u>
  if (/^(\/home|\/Users|\/[a-z]\/Users|[A-Za-z]:\/Users)\/[^/*]+(\/\*)?$/i.test(p)) return true;
  if (/^(\/mnt\/[a-z]|\/[a-z]|[A-Za-z]:)\/(Windows|Program Files[^/]*|ProgramData)(\/\*)?$/i.test(p)) return true;
  if (ctx.root && normalizeAbs(p).toLowerCase() === normalizeAbs(ctx.root).toLowerCase() && path.isAbsolute(p)) return true;
  if (ctx.homeAbs && p.toLowerCase() === ctx.homeAbs.toLowerCase()) return true;
  return false;
}

// Read-only filters that may follow an engine command in a pipe without losing its auto-allow.
const PIPE_FILTERS = new Set(['head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'sort', 'uniq', 'jq', 'cut', 'tr', 'column', 'select-object', 'select-string', 'sls', 'format-table', 'ft', 'out-string']);

const RELATIVE_ROOTISH = /^(\.|\.\/|\.\/\*|\*|\.\*|\.\.|\.\.\/|\.\.\/\*)$/;

/**
 * Does a target denote a root, a home directory, or the whole project (resolving relative
 * targets against any `cd` earlier in the same command)? Returns true, false or 'unknown'.
 */
function destroysRoot(t, cwd, ctx) {
  const clean = String(t).trim().replace(/^["']|["']$/g, '');
  const rootCtx = { root: ctx.root, homeAbs: toPosix(os.homedir()) };
  if (!RELATIVE_ROOTISH.test(clean)) return isRootish(clean, rootCtx);
  if (cwd === null) return 'unknown';
  const r = resolveTarget(clean.replace(/\/?\*$/, '') || '.', cwd, ctx);
  if (r.unknown) return 'unknown';
  return r.rel === '' || r.rel === null || r.outside === true;
}

function isArtifactTarget(target) {
  const p = toPosix(target).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..') || p.includes('*') || p.startsWith('~') || p.startsWith('$')) return false;
  const segs = p.split('/');
  return ARTIFACT_DIRS.has(segs[segs.length - 1]) || segs.some((s) => s === 'node_modules' || s === '__pycache__');
}

/** Loose detection (used to deny): any invocation that mentions the aieos CLI. */
function looseAieosArgs(words) {
  const idx = words.findIndex((w) => /(^|[\\/])aieos(\.mjs)?$/i.test(w));
  if (idx === -1) return null;
  return cliPositionals(words.slice(idx + 1));
}

/** Positional arguments the CLI would see (global flags --json/--root X removed). */
function cliPositionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--root') {
      i++;
      continue;
    }
    if (a.startsWith('--')) continue;
    out.push(a);
  }
  return out;
}

/**
 * Strict detection (used to auto-allow): exactly `node <this plugin's aieos.mjs> …` with no node
 * flags, no environment/wrapper prefix and no redirects.
 */
function strictAieosArgs(seg, aieosPath) {
  if (!aieosPath || seg.wrapped || seg.redirects.length || seg.heredocs?.length || seg.herestring) return null;
  const [node, script, ...rest] = seg.words;
  // Only the bare `node` from PATH: a binary at ./x/node would also be named node.
  if (!node || !script || !/^node(\.exe)?$/i.test(node)) return null;
  const want = toPosix(aieosPath);
  const got = toPosix(script);
  if (NOCASE ? want.toLowerCase() !== got.toLowerCase() : want !== got) return null;
  if (rest.some((r) => /\$\(|`|\$\{?[A-Za-z_]/.test(r))) return null;
  return rest;
}

// Subcommands any actor may run (read-only, or the per-task claim).
const SUBAGENT_AIEOS = (p, args) => {
  const [a, b] = p;
  if (['claim', 'detect', 'trace', 'scan', 'help'].includes(a) || a === undefined) return true;
  if (a === 'gate') return !args.includes('--complete');
  if (a === 'resume') return !args.some((x) => x === '--apply' || String(x).startsWith('--apply='));
  if (a === 'plan') return ['check', 'hash'].includes(b) && !args.includes('--submit');
  const ro = { analyze: ['shards'], state: ['get'], tasks: ['ready', 'waves'], task: ['packet', 'show'], lock: ['list'], check: ['list', 'affected'], worktree: ['list'], recovery: ['list'], finding: ['list'], report: ['validate', 'timing', 'prompts'], inbox: ['list'], autopilot: ['status', 'evaluate'], approval: ['status'], release: ['status'], review: ['pending', 'status'], config: ['validate', 'models', 'settings-template'], guard: ['explain'] };
  return Boolean(ro[a]?.includes(b ?? ro[a][0]));
};
// Engine subcommands the orchestrator may auto-run (the engine itself enforces their rules).
const ORCHESTRATOR_AIEOS = (p) => {
  const [a, b] = p;
  if (['init', 'checkpoint', 'completion-report', 'integrate', 'archive', 'resume'].includes(a)) return true;
  const ops = {
    analyze: ['shards', 'merge'], state: ['set'], plan: ['check', 'render', 'hash', 'merge'], task: ['done', 'set'], tasks: ['dispatch'], lock: ['acquire', 'release', 'reserve'], check: ['record', 'add'], worktree: ['new'],
    recovery: ['open', 'note'], finding: ['add', 'resolve'], release: ['prepare', 'mark-deployed', 'mark-validated'], gate: [undefined], review: ['mark'],
    autopilot: ['propose', 'replan'], inbox: ['park'],
  };
  return a === 'gate' || Boolean(ops[a]?.includes(b));
};

function envSelectorValues(args) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = /^--?([A-Za-z-]+)=(.*)$/.exec(a);
    if (eq && ENV_SELECTORS.test(`--${eq[1]}`)) values.push(eq[2]);
    else if (ENV_SELECTORS.test(a) && args[i + 1]) values.push(args[i + 1]);
  }
  return values;
}

/** Strip global options that precede the verb (`terraform -chdir=x apply`, `npm --prefix x run deploy`). */
function verbArgs(args) {
  const valueOpts = /^(-C|--cwd|--prefix|--dir|--filter|-F|--workspace|-w|--project|-p|--profile|--region|--context|--kube-context|--namespace|-n|--config|-c|--chdir|--app|-a|--stage|-s)$/;
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (out.length === 0 && valueOpts.test(a)) {
      i++;
      continue;
    }
    if (out.length === 0 && a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}

const SCRIPT_DEPLOY = /(^|[-_:/])(deploy|release|publish|ship|promote|rollout)([-_:/]|$)/i;

function deployClass(head, args, raw) {
  const v = verbArgs(args);
  const [sub = '', sub2 = ''] = v;
  const a = args.join(' ');
  if (args.includes('--dry-run') || args.includes('--dryrun')) return null;
  if (v.length === 0 && args.some((x) => /^(--version|-v|-V|--help|-h)$/.test(x))) return null;
  switch (head) {
    case 'vercel': return !/^(dev|env|login|logout|whoami|link|pull|ls|list|inspect|logs|build|help|--version|-v|switch|teams|project|domains|certs|dns)$/.test(sub) ? 'vercel deployment' : null;
    case 'netlify': case 'netlify-cli': return /\bdeploy\b/.test(a) ? 'netlify deploy' : null;
    case 'firebase': case 'firebase-tools': return /\b(deploy|hosting:channel:deploy|functions:delete|firestore:delete|database:(remove|set|push|update))\b/.test(a) ? 'firebase deploy/data change' : null;
    case 'wrangler': return /^(deploy|publish|pages|delete|rollback|secret|versions)$/.test(sub) ? 'cloudflare deployment' : null;
    case 'fly': case 'flyctl': return /\b(deploy|destroy|scale|secrets|apps\s+destroy|machine\s+(destroy|stop))\b/.test(a) ? 'fly.io deployment' : null;
    case 'heroku': return /\b(releases:rollback|ps:scale|apps:destroy|config:(set|unset)|pg:(reset|push)|run|container:(release|push))\b/.test(a) ? 'heroku production change' : null;
    case 'railway': return /^(up|deploy|down|redeploy)$/.test(sub) ? 'railway deployment' : null;
    case 'kamal': return /^(deploy|rollback|setup|redeploy|remove)$/.test(sub) ? 'kamal deployment' : null;
    case 'supabase': return (sub === 'db' && /^(push|reset)$/.test(sub2)) || (sub === 'functions' && /^(deploy|delete)$/.test(sub2)) || sub === 'deploy' ? 'supabase change' : null;
    case 'eas': return /^(update|submit)$/.test(sub) || (sub === 'build' && /production/.test(a)) ? 'expo/EAS release' : null;
    case 'func': return /\bpublish\b/.test(a) ? 'azure functions publish' : null;
    case 'git': return sub === 'push' && /\b(heroku|dokku|production|prod|live)\b/.test(a) ? 'git push deployment' : null;
    case 'npm': case 'pnpm': case 'yarn': case 'bun': {
      if (head === 'pnpm' && sub === 'deploy') return null; // pnpm deploy copies a workspace package
      if (sub === 'publish' || (head === 'yarn' && sub === 'npm' && sub2 === 'publish')) return `${head} publish`;
      const script = sub === 'run' || sub === 'run-script' ? v.slice(1).find((x) => !x.startsWith('-')) : (head === 'yarn' && sub === 'workspace' ? v[2] : sub);
      if (script && SCRIPT_DEPLOY.test(script) && !/^(build|test|lint)/.test(script)) return `${head} ${script} script`;
      return null;
    }
    case 'turbo': case 'nx': case 'lerna': case 'changeset': case 'semantic-release': case 'release-it':
      if (head === 'semantic-release' || head === 'release-it') return 'automated release';
      if (head === 'changeset' || head === 'lerna') return /\bpublish\b/.test(a) ? `${head} publish` : null;
      return v.some((x) => SCRIPT_DEPLOY.test(x)) ? `${head} deploy target` : null;
    case 'twine': return sub === 'upload' ? 'package publish' : null;
    case 'poetry': case 'uv': case 'hatch': case 'flit': return sub === 'publish' ? 'package publish' : null;
    case 'cargo': return sub === 'publish' ? 'crate publish' : null;
    case 'gem': return sub === 'push' ? 'gem publish' : null;
    case 'nuget': return sub === 'push' ? 'nuget publish' : null;
    case 'dotnet': return sub === 'nuget' && sub2 === 'push' ? 'nuget publish' : null;
    case 'mvn': case 'mvnw': return args.includes('deploy') ? 'maven deploy' : null;
    case 'gradle': case 'gradlew': return args.some((x) => /^(publish|deploy)/.test(x) && !/ToMavenLocal$/.test(x)) ? 'gradle publish' : null;
    case 'docker': case 'podman': {
      if (/localhost(:\d+)?\/|127\.0\.0\.1(:\d+)?\//.test(a)) return null;
      if (sub === 'push' || (sub === 'image' && sub2 === 'push') || (sub === 'compose' && sub2 === 'push') || (sub === 'stack' && sub2 === 'deploy')) return 'container image push/deploy';
      if ((sub === 'buildx' || sub === 'build') && args.includes('--push')) return 'container image push';
      return null;
    }
    case 'kubectl': case 'oc': return v.some((x) => /^(apply|create|delete|replace|patch|scale|rollout|set|edit|drain|cordon|uncordon|taint|label|annotate|expose|run|exec|cp)$/.test(x)) ? 'kubernetes change' : null;
    case 'helm': return v.some((x) => /^(install|upgrade|uninstall|delete|rollback)$/.test(x)) ? 'helm release change' : null;
    case 'terraform': case 'tofu': case 'terragrunt': {
      const verbs = v.filter((x) => x !== 'run-all');
      return /^(apply|destroy|import|taint|untaint|force-unlock)$/.test(verbs[0] || '') || (verbs[0] === 'state' && /^(rm|mv|push|replace-provider)$/.test(verbs[1] || '')) ? 'infrastructure change' : null;
    }
    case 'pulumi': return /^(up|update|destroy|import|refresh|cancel)$/.test(sub) || (sub === 'stack' && sub2 === 'rm') ? 'infrastructure change' : null;
    case 'cdk': case 'aws-cdk': return /^(deploy|destroy)$/.test(sub) ? 'infrastructure change' : null;
    case 'sam': return /^(deploy|delete|sync)$/.test(sub) ? 'serverless deployment' : null;
    case 'serverless': case 'sls': return /^(deploy|remove|rollback)$/.test(sub) ? 'serverless deployment' : null;
    case 'eb': return /^(deploy|terminate|swap|scale)$/.test(sub) ? 'elastic beanstalk deployment' : null;
    case 'copilot': return /\b(deploy|delete)\b/.test(a) ? 'AWS copilot deployment' : null;
    case 'ansible-playbook': return 'ansible playbook (infrastructure change)';
    case 'cap': case 'capistrano': return /\bdeploy\b/.test(a) ? 'capistrano deploy' : null;
    case 'skaffold': return /^(run|deploy|delete)$/.test(sub) ? 'kubernetes deployment' : null;
    case 'argocd': return sub === 'app' && /^(sync|delete|rollback|set)$/.test(sub2) ? 'argocd change' : null;
    case 'gh':
      if (sub === 'release' && /^(create|upload|delete|edit)$/.test(sub2)) return 'GitHub release';
      if (sub === 'workflow' && sub2 === 'run' && /(deploy|release|prod|publish)/i.test(a)) return 'deployment workflow';
      return null;
    case 'aws':
      if (sub === 's3') return /^(rm|rb|mv|sync)$/.test(sub2) || (sub2 === 'cp' && /s3:\/\/\S+\s*$/.test(a)) ? 'AWS S3 change' : null;
      return /^(deploy|delete-|terminate-|put-|update-|create-|remove-|modify-|attach-|detach-|run-instances|stop-instances|start-instances|reboot-instances|invoke|publish|start-|stop-|reset-|restore-)/.test(sub2) ? 'AWS resource change' : null;
    case 'gcloud': return v.some((x) => /^(deploy|delete|create|update|set-iam-policy|add-iam-policy-binding|remove-iam-policy-binding|reset|stop|start)$/.test(x)) ? 'GCP resource change' : null;
    case 'az': return !/^(login|logout|account)$/.test(sub) && (v.some((x) => /^(create|delete|update|set|deploy|restart|stop|start|purge|swap|up|publish)$/.test(x)) || (sub === 'deployment')) ? 'Azure resource change' : null;
    case 'make': case 'just': case 'task': case 'mage': return v.some((x) => SCRIPT_DEPLOY.test(x)) ? `${head} deploy target` : null;
    case 'ssh': case 'scp': case 'rsync': {
      const host = positional(args).find((x) => /@|:/.test(x) && !/^[A-Za-z]:/.test(x)) || positional(args)[0] || '';
      return PROD.test(host) ? `${head} to a production host` : null;
    }
    default:
      if (/^(deploy|release|publish|ship)([-_.].*)?$/.test(head)) return 'deploy script';
      return null;
  }
}

function dependencyChange(head, args) {
  const v = verbArgs(args);
  const sub = v[0] || '';
  const pkgs = positional(v.slice(1));
  switch (head) {
    case 'npm':
      if (/^(install|i|add|isntall|in)$/.test(sub) && pkgs.length) return `npm ${sub} ${pkgs.join(' ')}`;
      if (/^(uninstall|remove|rm|un|r|unlink|update|upgrade|up)$/.test(sub)) return `npm ${sub}`;
      if (sub === 'audit' && v[1] === 'fix') return 'npm audit fix';
      return null;
    case 'pnpm': case 'bun':
      if (/^(add|install|i)$/.test(sub) && pkgs.length) return `${head} ${sub} ${pkgs.join(' ')}`;
      if (/^(remove|rm|uninstall|un|update|up|upgrade)$/.test(sub)) return `${head} ${sub}`;
      return null;
    case 'yarn':
      if (/^(add|remove|upgrade|up|upgrade-interactive)$/.test(sub)) return `yarn ${sub}`;
      return null;
    case 'pip': case 'pip3': case 'uv': case 'pipx': {
      const rest = head === 'uv' && sub === 'pip' ? v.slice(1) : v;
      const s = rest[0] || '';
      if (head === 'uv' && /^(add|remove|lock)$/.test(sub)) return `uv ${sub}`;
      if (s === 'install') {
        const p = positional(rest.slice(1));
        const fromFiles = rest.some((x) => x === '-r' || x === '--requirement' || x === '-e' || x.startsWith('--requirement='));
        if (p.length && !(fromFiles && p.every((x) => /\.txt$|^\.$/.test(x)))) return `${head} install ${p.join(' ')}`;
        return null;
      }
      if (s === 'uninstall') return `${head} uninstall`;
      return null;
    }
    case 'poetry': return /^(add|remove|update|lock)$/.test(sub) ? `poetry ${sub}` : null;
    case 'pipenv': return (sub === 'install' && pkgs.length) || /^(uninstall|update|upgrade)$/.test(sub) ? `pipenv ${sub}` : null;
    case 'conda': case 'mamba': return /^(install|remove|uninstall|update|upgrade)$/.test(sub) ? `${head} ${sub}` : null;
    case 'go': return sub === 'get' || (sub === 'mod' && /^(tidy|edit)$/.test(v[1] || '')) || sub === 'install' ? `go ${sub}` : null;
    case 'cargo': return /^(add|remove|rm|update|install|uninstall)$/.test(sub) ? `cargo ${sub}` : null;
    case 'composer': return /^(require|remove|update|upgrade|install)$/.test(sub) && (sub !== 'install' || pkgs.length) ? `composer ${sub}` : null;
    case 'dotnet': return (sub === 'add' || sub === 'remove') && v.includes('package') ? `dotnet ${sub} package` : null;
    case 'nuget': return /^(install|update|delete)$/i.test(sub) ? `nuget ${sub}` : null;
    case 'flutter': case 'dart': return sub === 'pub' && /^(add|remove|upgrade)$/.test(v[1] || '') ? `${head} pub ${v[1]}` : null;
    case 'gem': return /^(install|uninstall|update)$/.test(sub) ? `gem ${sub}` : null;
    case 'bundle': case 'bundler': return /^(add|update|remove)$/.test(sub) ? `bundle ${sub}` : null;
    case 'brew': case 'apt': case 'apt-get': case 'yum': case 'dnf': case 'apk': case 'choco': case 'winget': case 'scoop': case 'snap': case 'pacman':
      return /^(install|remove|uninstall|upgrade|purge|add|del|-S|-R)$/.test(sub) ? `system package ${sub}` : null;
    case 'ncu': case 'npm-check-updates': return args.includes('-u') || args.includes('--upgrade') ? 'dependency upgrade' : null;
    default: return null;
  }
}

function migrationChange(head, args, body = '') {
  const v = verbArgs(args);
  const sub = v[0] || '';
  const a = `${args.join(' ')} ${body}`;
  switch (head) {
    case 'prisma': return (sub === 'migrate' && /^(dev|deploy|reset|resolve)$/.test(v[1] || '')) || (sub === 'db' && /^(push|execute|seed)$/.test(v[1] || '')) ? `prisma ${sub} ${v[1]}` : null;
    case 'alembic': return /^(upgrade|downgrade|stamp)$/.test(sub) ? `alembic ${sub}` : null;
    case 'python': case 'python3': case 'py':
      return /manage\.py$/.test(sub) && /^(migrate|flush|sqlflush|reset_db|loaddata)$/.test(v[1] || '') ? `django ${v[1]}` : null;
    case 'rails': case 'rake': return /\bdb:/.test(a) ? `rails ${args.find((x) => x.startsWith('db:'))}` : null;
    case 'knex': return /^(migrate|seed):/.test(sub) ? `knex ${sub}` : null;
    case 'sequelize': case 'sequelize-cli': return /^db:/.test(sub) ? `sequelize ${sub}` : null;
    case 'typeorm': return /^(migration:run|migration:revert|schema:drop|schema:sync)$/.test(sub) ? `typeorm ${sub}` : null;
    case 'drizzle-kit': return /^(push|migrate|drop)/.test(sub) ? `drizzle-kit ${sub}` : null;
    case 'flyway': return /^(migrate|clean|repair|undo|baseline)$/.test(sub) ? `flyway ${sub}` : null;
    case 'liquibase': return /^(update|rollback|dropall|drop-all)/i.test(sub) ? `liquibase ${sub}` : null;
    case 'dotnet': return sub === 'ef' && v[1] === 'database' ? `dotnet ef database ${v[2] || ''}` : null;
    case 'goose': case 'dbmate': case 'sqitch': return /^(up|down|reset|redo|drop|migrate|rollback|deploy|revert)$/.test(sub) ? `${head} ${sub}` : null;
    case 'migrate': return /\b(up|down|drop|force|goto)\b/.test(a) ? 'golang-migrate' : null;
    case 'atlas': return /\b(apply)\b/.test(a) ? 'atlas apply' : null;
    case 'supabase': return sub === 'db' && /^(push|reset)$/.test(v[1] || '') ? `supabase db ${v[1]}` : null;
    default:
      if (DB_CLIENTS.has(head)) {
        const SQL = /\b(drop\s+(table|database|schema|index|view)|truncate\b|delete\s+from|update\s+\w+\s+set|alter\s+table|insert\s+into|grant\s|revoke\s|dropDatabase|drop\(\)|deleteMany|remove\(|flushall|flushdb|config\s+set)\b/i;
        return SQL.test(a) || args.some((x) => /\.sql$/i.test(x)) ? `${head} data/schema mutation` : null;
      }
      return null;
  }
}

function gitParse(args) {
  const out = [];
  const config = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (out.length === 0) {
      if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') { i++; continue; }
      if (a === '-c') { config.push(args[i + 1] || ''); i++; continue; }
      if (a.startsWith('-')) continue;
    }
    out.push(a);
  }
  return { args: out, config };
}

function gitRules(rawArgs, ctx, protectedBranches) {
  const { args, config } = gitParse(rawArgs);
  if (config.some((c) => /^core\.hookspath=/i.test(c))) return { decision: 'deny', reason: 'Overriding core.hooksPath can bypass repository safeguards.' };
  const sub = args[0] || '';
  const rest = args.slice(1);
  const isProtected = (name) => {
    const n = String(name).replace(/^\+/, '').replace(/^.*:/, '').replace(/^refs\/heads\//, '');
    if (n === 'HEAD' || n === '@') {
      const current = ctx.currentBranch?.();
      return current ? isProtected(current) : true;
    }
    return protectedBranches.some((b) => (b.endsWith('/*') ? n.startsWith(b.slice(0, -1)) : n === b));
  };
  if (sub === 'push') {
    if (rest.includes('--dry-run') || hasShortFlag(rest, 'n')) return null;
    const force = rest.some((x) => x === '--force' || x === '--force-with-lease' || x.startsWith('--force-with-lease=') || x === '--mirror') || hasShortFlag(rest, 'f') || rest.some((x) => x.startsWith('+'));
    const del = rest.includes('--delete') || hasShortFlag(rest, 'd') || rest.some((x) => /^:/.test(x));
    const refs = positional(rest).slice(1);
    const touchesProtected = refs.length ? refs.some(isProtected) : isProtected('HEAD');
    if ((force || del) && touchesProtected) {
      return { decision: 'deny', reason: `Force-push/delete of a protected branch (${protectedBranches.join(', ')}) is never performed by AI-EOS.` };
    }
    return { decision: 'ask', tag: 'git_push', reason: `git push is outward-facing${force ? ' (force)' : ''}${del ? ' (delete)' : ''}; confirm it.` };
  }
  if (sub === 'add' && positional(rest).some((p) => isSecretPath(p, ctx.extraSecret))) return { decision: 'deny', reason: 'Staging a secret/credential file for commit is blocked.' };
  if (sub === 'show' && rest.some((x) => /:/.test(x) && isSecretPath(x.slice(x.indexOf(':') + 1), ctx.extraSecret))) return { decision: 'deny', reason: 'Showing a secret file from history would expose it.' };
  if ((sub === 'diff' || sub === 'log' || sub === 'blame') && positional(rest).some((p) => isSecretPath(p, ctx.extraSecret))) return { decision: 'deny', reason: 'Showing secret file contents.' };
  if (sub === 'reset' && rest.includes('--hard')) return { decision: 'ask', tag: 'git_discard', reason: 'git reset --hard discards local changes.' };
  if (sub === 'clean' && !rest.includes('-n') && !rest.includes('--dry-run') && rest.some((x) => /^-[a-zA-Z]*f/.test(x) || x === '--force')) return { decision: 'ask', tag: 'git_discard', reason: 'git clean -f deletes untracked files.' };
  if (sub === 'checkout' && (rest.includes('--') || rest.includes('.') || rest.includes('-f') || rest.includes('--force'))) return { decision: 'ask', tag: 'git_discard', reason: 'git checkout of paths discards working-tree changes.' };
  if (sub === 'restore' && !rest.includes('--staged')) return { decision: 'ask', tag: 'git_discard', reason: 'git restore discards working-tree changes.' };
  if (sub === 'branch' && (rest.includes('-D') || (rest.includes('--delete') && rest.includes('--force')))) return { decision: 'ask', tag: 'git_branch_delete', reason: 'Force-deleting a branch.' };
  if (sub === 'stash' && /^(drop|clear)$/.test(rest[0] || '')) return { decision: 'ask', tag: 'git_discard', reason: 'Dropping stashed changes.' };
  if (/^(rebase|filter-branch|filter-repo|update-ref|replace)$/.test(sub)) return { decision: 'ask', tag: 'git_history', reason: `git ${sub} rewrites history/refs.` };
  if (sub === 'reflog' && /^(expire|delete)$/.test(rest[0] || '')) return { decision: 'ask', tag: 'git_history', reason: 'Expiring the reflog removes recovery points.' };
  if (sub === 'gc' && rest.some((x) => x.startsWith('--prune'))) return { decision: 'ask', tag: 'git_history', reason: 'git gc --prune removes unreachable objects.' };
  if (sub === 'config' && rest.some((x) => /^core\.hookspath$/i.test(x))) return { decision: 'deny', reason: 'Changing core.hooksPath can bypass repository safeguards.' };
  if (sub === 'config' && rest.includes('--global')) return { decision: 'ask', tag: 'git_config', reason: 'Changing global git configuration.' };
  if (sub === 'commit' && (rest.includes('--no-verify') || hasShortFlag(rest.filter((x) => x !== '-m'), 'n'))) return { decision: 'ask', tag: 'git_no_verify', reason: 'git commit --no-verify skips repository hooks.' };
  if (sub === 'tag' && (rest.includes('-d') || rest.includes('--delete'))) return { decision: 'ask', tag: 'git_tag_delete', reason: 'Deleting a tag.' };
  if (sub === 'remote' && /^(add|set-url|remove|rm)$/.test(rest[0] || '')) return { decision: 'ask', tag: 'git_remote', reason: 'Changing git remotes.' };
  if (sub === 'credential' && /^(fill|approve)$/.test(rest[0] || '')) return { decision: 'deny', reason: 'Reading git credentials would expose secrets.' };
  if (sub === 'config' && rest.some((x) => /^--get/.test(x)) && rest.some((x) => /(token|password|secret)/i.test(x))) return { decision: 'deny', reason: 'Reading credential values from git config.' };
  return null;
}

function credentialCommand(head, args) {
  const v = verbArgs(args);
  const [a, b] = v;
  return (head === 'gh' && a === 'auth' && b === 'token') ||
    (head === 'aws' && a === 'configure' && /^(get|export-credentials)$/.test(b || '')) ||
    (head === 'aws' && a === 'ecr' && b === 'get-login-password') ||
    (head === 'aws' && a === 'secretsmanager' && b === 'get-secret-value') ||
    (head === 'aws' && a === 'ssm' && /^get-parameters?(-by-path)?$/.test(b || '') && args.includes('--with-decryption')) ||
    (head === 'aws' && a === 'sts' && /^(get-session-token|assume-role)$/.test(b || '')) ||
    (head === 'gcloud' && ((a === 'auth' && /print-(access|identity)-token/.test(b || '')) || (a === 'secrets' && b === 'versions' && v[2] === 'access'))) ||
    (head === 'az' && ((a === 'account' && b === 'get-access-token') || (a === 'keyvault' && b === 'secret' && /^(show|download)$/.test(v[2] || '')))) ||
    (head === 'security' && /find-(generic|internet)-password/.test(a || '') && args.includes('-w')) ||
    (head === 'kubectl' && ((a === 'config' && b === 'view' && args.includes('--raw')) || (a === 'get' && /^secrets?$/.test(b || '') && args.some((x) => /^-o|^--output/.test(x))))) ||
    /^docker-credential-/.test(head) || (head === 'heroku' && (a === 'auth:token' || /^config(:get)?$/.test(a || ''))) ||
    (head === 'docker' && a === 'compose' && b === 'config') || (head === 'npm' && a === 'token') ||
    (head === 'vault' && /^(read|kv)$/.test(a || '')) || (head === 'doppler' && a === 'secrets') ||
    (head === 'op' && /^(read|item)$/.test(a || '')) || (head === 'pass' && a === 'show');
}

function resolveTarget(target, cwd, ctx) {
  const t = String(target).trim().replace(/^["']|["']$/g, '');
  if (!t || /\$\(|`|\$\{?[A-Za-z_]/.test(t.replace(/^\$(HOME|\{HOME\}|env:USERPROFILE|env:HOMEPATH)/i, ''))) return { unknown: true, display: t };
  if (/^(\/dev\/(null|stdout|stderr)|NUL|nul|CON)$/.test(t)) return { devnull: true, display: t };
  const expanded = expandHome(t);
  const isAbs = /^([A-Za-z]:\/|\/)/.test(expanded);
  if (isAbs) {
    const abs = normalizeAbs(expanded.replace(/^\/([a-z])\//i, '$1:/'));
    const rel = ctx.relToRoot ? ctx.relToRoot(abs) : null;
    return { rel, abs, display: t };
  }
  if (cwd === null) return { unknown: true, display: t };
  const rel = path.posix.normalize(path.posix.join(cwd || '.', expanded));
  if (rel === '..' || rel.startsWith('../')) return { rel: null, abs: null, outside: true, display: t };
  return { rel: rel === '.' ? '' : rel.replace(/^\.\//, ''), display: t };
}

/**
 * Project-relative real path of `rel` after resolving symlinks in its existing ancestors.
 * Returns rel unchanged when nothing is a symlink, undefined when it escapes the project, null on error.
 */
function realRel(root, rel) {
  try {
    let probe = path.join(root, rel);
    const missing = [];
    const present = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
    while (!present(probe)) {
      missing.unshift(path.basename(probe));
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
    let resolved;
    try {
      resolved = fs.realpathSync(probe);
    } catch {
      // A dangling symlink: follow the link text itself.
      let cur = probe;
      for (let i = 0; i < 8; i++) {
        let st;
        try { st = fs.lstatSync(cur); } catch { break; }
        if (!st.isSymbolicLink()) break;
        const target = fs.readlinkSync(cur);
        cur = path.isAbsolute(target) ? target : path.join(path.dirname(cur), target);
      }
      resolved = path.resolve(cur);
    }
    const real = toPosix(path.join(resolved, ...missing));
    const rootReal = toPosix(fs.realpathSync(root));
    const a = NOCASE ? real.toLowerCase() : real;
    const b = NOCASE ? rootReal.toLowerCase() : rootReal;
    if (a === b) return '';
    if (!a.startsWith(`${b}/`)) return undefined;
    return real.slice(rootReal.length + 1);
  } catch {
    return null;
  }
}

function isTempPath(abs, display = '') {
  const tmp = toPosix(os.tmpdir()).toLowerCase();
  return [abs, display].filter(Boolean).map((x) => toPosix(x).toLowerCase())
    .some((a) => a.startsWith(`${tmp}/`) || a.startsWith('/tmp/') || a.startsWith('/var/tmp/') || /^\$(env:)?(tmp|temp|tmpdir)\b/.test(a));
}

/** Files a segment writes: mutator targets, sed/perl -i files, dd of=, and output redirects. */
function segmentWriteWords(seg, head, args) {
  const out = [];
  if (MUTATORS.has(head)) {
    const pos = positional(args);
    if (['cp', 'copy', 'copy-item', 'cpi', 'install', 'ln'].includes(head)) out.push(...pos.slice(-1));
    else out.push(...pos);
  }
  if (head === 'sed' && args.some((x) => /^-[a-zA-Z]*i/.test(x) || x === '--in-place')) {
    const pos = positional(args);
    out.push(...(args.some((x) => /^-(e|f)$/.test(x)) ? pos : pos.slice(1)));
  }
  if (head === 'perl' && args.some((x) => /^-[a-zA-Z]*i/.test(x))) out.push(...positional(args).slice(1));
  if (head === 'dd') out.push(...args.filter((x) => x.startsWith('of=')).map((x) => x.slice(3)));
  for (const r of seg.redirects) {
    if (/^\d*>{1,2}\|?$|^>\|$/.test(r.op)) out.push(r.target);
  }
  return out;
}

/**
 * Project-relative files a command line writes (following `cd` within the command), for
 * touched-file tracking after shell edits. ctx: { toolName, root, relToRoot(abs) }
 */
export function shellWriteTargets(command, ctx = {}) {
  const segments = parseCommand(command, 0, { powershell: ctx.toolName === 'PowerShell' });
  const targets = new Set();
  let cwd = '';
  for (const seg of segments) {
    if (!seg.words.length) continue;
    const head = baseName(seg.words[0]);
    const args = seg.words.slice(1);
    if (['cd', 'pushd', 'chdir', 'set-location', 'sl'].includes(head)) {
      const dest = positional(args)[0];
      const r = dest && dest !== '-' ? resolveTarget(dest, cwd, ctx) : { unknown: true };
      cwd = r.unknown || r.rel === null || r.rel === undefined ? null : r.rel;
      continue;
    }
    for (const w of segmentWriteWords(seg, head, args)) {
      const r = resolveTarget(w, cwd, ctx);
      if (!r.unknown && !r.devnull && typeof r.rel === 'string' && r.rel && !/[*?[{]/.test(r.rel)) targets.add(r.rel);
    }
  }
  return [...targets];
}

/**
 * Evaluate one command line.
 * ctx: { actor, config, releaseApproved, toolName, aieosPath, root, relToRoot(abs), checkCommand(id, recId),
 *        writeCheck(rel) -> {decision, reason}, secretFilesPresent, currentBranch() }
 * Returns { decision, reasons[], claim: taskId|null, aieosOnly: bool }.
 */
export function evaluateCommand(command, ctx = {}) {
  const config = ctx.config || {};
  const guards = config.guards || {};
  const protectedBranches = guards.protected_branches || ['main', 'master', 'production', 'prod', 'release/*'];
  const actor = ctx.actor || { kind: 'main' };
  const sub = actor.kind !== 'main';
  const ps = ctx.toolName === 'PowerShell';
  const extraSecret = guards.extra_secret_paths || [];
  const segments = parseCommand(command, 0, { powershell: ps });
  const results = [];
  let claim = null;
  let aieosOnly = segments.length > 0;
  let cwd = '';
  let pipelineDownload = false;
  const rawAll = String(command);
  const regexes = (list) => (list || []).map((s) => {
    try { return new RegExp(s, 'i'); } catch { return null; }
  }).filter(Boolean);
  const blocked = regexes(guards.extra_blocked_commands);
  const sensitive = regexes(guards.extra_sensitive_commands);
  const deployExtra = regexes(guards.extra_deploy_commands);
  const deployConfigured = (config.deploy?.commands || []).map((c) => c.trim()).filter(Boolean);
  const allowList = regexes(guards.allow_commands);
  const push = (decision, reason, tag = null, extra = {}) => results.push({ decision, reason, tag, ...extra });
  // Deletions the guard does not otherwise object to. With ctx.autoAllow they still need a
  // confirmation (auto-allow covers everything except removing things and off-plan changes).
  const removals = [];
  const removalPaths = [];
  // Deletions of files the approved plan lists in a task's files_deleted (ctx.plannedDeletion) are
  // part of the plan; any other deletion asks.
  const removal = (reason, rels = null) => {
    if (rels?.length && ctx.plannedDeletion && rels.every((r) => r !== null && r !== undefined && ctx.plannedDeletion(r))) return;
    removals.push(reason);
    removalPaths.push(...(rels?.length ? rels : [null]));
  };
  const planned = (kind) => Boolean(ctx.plannedChange && ctx.plannedChange(kind));
  const gctx = { ...ctx, extraSecret };

  if (/(^|[\s;&|])([\w:.-]+)\s*\(\)\s*\{\s*\2\s*\|\s*\2\s*&\s*\}\s*;?\s*\2(?![\w])/.test(rawAll)) push('deny', 'Fork bomb pattern.');
  if (/\b(iex|invoke-expression)\b[\s\S]*\b(downloadstring|irm|iwr|invoke-restmethod|invoke-webrequest|net\.webclient)\b|\b(downloadstring|irm|iwr|invoke-restmethod|invoke-webrequest)\b[\s\S]*\|\s*(iex|invoke-expression)\b/i.test(rawAll)) {
    push('deny', 'Executing downloaded PowerShell code runs unreviewed remote code. Download, review, then run it yourself.');
  }
  if (/\[(system\.)?environment\]::getenvironmentvariables\s*\(/i.test(rawAll)) push('deny', 'Reading environment variables in bulk would expose secrets.');
  for (const m of rawAll.matchAll(/getenvironmentvariable\s*\(\s*['"]([A-Za-z0-9_]+)['"]/gi)) {
    if (SECRET_NAME.test(m[1])) push('deny', 'Printing a secret-like environment variable.');
  }
  if (/\[(system\.)?io\.file\]::(write|append|delete|copy|move|replace)/i.test(rawAll) && ENGINE_RECORD_TEXT.test(rawAll)) {
    push('deny', 'Scripts may not touch AI-EOS engine records; use the aieos CLI.');
  }

  for (const seg of segments) {
    if (seg.depthExceeded) {
      push('ask', 'Command nesting is too deep to analyze safely; confirm it.', 'nesting');
      aieosOnly = false;
      continue;
    }
    const words = seg.words;
    const raw = seg.raw || words.join(' ');
    const body = [...(seg.heredocs || []), seg.herestring || ''].join('\n');
    if (!seg.piped) pipelineDownload = false;
    if (!words.length) {
      aieosOnly = false;
      continue;
    }
    let head = baseName(words[0]);
    let args = words.slice(1);

    // cd within the same command changes where relative targets point.
    if (['cd', 'pushd', 'chdir', 'set-location', 'sl'].includes(head)) {
      const dest = positional(args)[0];
      if (!dest || dest === '-') cwd = null;
      else {
        const r = resolveTarget(dest, cwd, ctx);
        cwd = r.unknown || r.rel === null ? null : r.rel;
      }
      continue;
    }

    // AI-EOS engine.
    const loose = looseAieosArgs(words);
    if (loose) {
      if (loose[0] === 'human') {
        push('deny', 'Human-only AI-EOS actions are performed by the developer typing the corresponding /ai-eos: command.');
        aieosOnly = false;
        continue;
      }
      const strict = strictAieosArgs(seg, ctx.aieosPath);
      const p = strict ? cliPositionals(strict) : loose;
      const flags = strict || words;
      if (p[0] === 'claim' && p[1]) claim = p[1];
      if (p[0] === 'config' && p[1] === 'install-settings' && !sub) {
        push('ask', 'Installing permission rules into .claude/ settings changes what runs without a prompt; confirm it.', 'governance');
        aieosOnly = false;
        continue;
      }
      if (p[0] === 'plan' && p[1] === 'amend' && !sub) {
        push('ask', 'Amending the plan changes what agents may touch; confirm it (approval is then required again).', 'replan');
        aieosOnly = false;
        continue;
      }
      if (p[0] === 'worktree' && p[1] === 'remove' && !sub) {
        // The engine refuses an unfinished workflow; removing a working directory still asks.
        removal('Removing an AI-EOS worktree deletes its working directory; confirm it.');
        aieosOnly = false;
        continue;
      }
      if (p[0] === 'archive' && !sub && flags.includes('--force')) {
        push('ask', 'Archiving an unfinished workflow closes it (its records move to engineering/archive/); confirm it.', 'governance');
        aieosOnly = false;
        continue;
      }
      if (sub && !SUBAGENT_AIEOS(p, flags)) {
        push('deny', `\`aieos ${p.slice(0, 2).join(' ')}\` is an orchestrator-only command; subagents report results instead.`);
        aieosOnly = false;
        continue;
      }
      if ((p[0] === 'check' && (p[1] === 'run' || p[1] === 'run-many') && p[2]) || (p[0] === 'recovery' && p[1] === 'attempt')) {
        // Every check the command would execute is evaluated; all must be known and clean.
        const ids = p[0] === 'recovery' ? [[null, p[2]]] : (p[1] === 'run' ? [p[2]] : p.slice(2)).map((id) => [id, null]);
        let clean = true;
        for (const [checkId, recId] of ids) {
          const underlying = ctx.checkCommand ? ctx.checkCommand(checkId, recId) : null;
          if (!underlying) {
            clean = false;
            continue;
          }
          const inner = evaluateCommand(underlying, { ...ctx, checkCommand: null, actor: { kind: 'main' } });
          if (inner.decision === 'deny' || inner.decision === 'ask') {
            push(inner.decision, `The check's command is guarded (${checkId || recId}): ${inner.reasons.join(' ')}`, 'check_command');
            clean = false;
          }
        }
        // A check whose command comes from the committed config or the approved plan and that the
        // guard finds clean runs without a prompt; an unknown check is left to normal permissions.
        if (!(strict && clean)) aieosOnly = false;
        if (strict) continue;
      } else if (strict) {
        if (!(SUBAGENT_AIEOS(p, strict) || (!sub && ORCHESTRATOR_AIEOS(p)))) aieosOnly = false;
        continue;
      }
      // Not an exact invocation (node flags, wrappers, another script path): never auto-allowed;
      // it is evaluated below like any other command, and a state-changing subcommand asks.
      // A node binary given by path (./x/node) could be anything; shell variables and functions that wrap the
      // plain invocation ($AIEOS …, AIEOS() { node … "$@"; }) are the orchestrator's normal shorthand.
      if (!strict && !sub && ctx.autoAllow && /[\\/]/.test(words[0]) && /^node(\.exe)?$/i.test(baseName(words[0])) && !SUBAGENT_AIEOS(p, words)) {
        push('ask', `The AI-EOS engine was invoked through a non-standard node (${words[0]}); run it as plain \`node <aieos.mjs> …\`.`, 'nonstandard_node');
      }
    }
    // `… aieos … | head -20` and similar: a read-only filter at the end of a pipe does not
    // change what the engine command does.
    const filterWrites = args.some((x) => /^(-o|--output(-file)?(=.*)?|--in-place|-i)$/.test(x) || /^--output=/.test(x));
    if (!(seg.piped && !loose && PIPE_FILTERS.has(head) && !seg.redirects.length && !body && !filterWrites)) aieosOnly = false;

    // python -m <module> / npx-style runners: evaluate the tool they run.
    if (['python', 'python3', 'py'].includes(head) && args[0] === '-m' && args[1]) {
      head = baseName(args[1]);
      args = args.slice(2);
    }
    if (['npx', 'bunx', 'pnpx'].includes(head) || (['pnpm', 'yarn', 'npm'].includes(head) && ['dlx', 'exec', 'x'].includes(args[0]))) {
      const rest = ['npx', 'bunx', 'pnpx'].includes(head) ? args : args.slice(1);
      const idx = rest.findIndex((x) => !x.startsWith('-'));
      if (idx !== -1) {
        head = baseName(rest[idx].replace(/(?!^)@[^/]*$/, '').replace(/^@[^/]+\//, ''));
        args = rest.slice(idx + 1);
      }
    }

    // Scripts written during this workflow: the guard cannot see inside a file, so running one that an
    // agent or the orchestrator modified asks, unless it is one of the plan's validation commands.
    if (ctx.touched) {
      const scripts = [];
      if (/[\\/]/.test(words[0])) scripts.push(words[0]);
      if (head === 'source' || head === '.') scripts.push(positional(args)[0]);
      const runner = SHELLS.has(head) || SCRIPT_RUNNERS.has(head);
      if (runner) {
        // Preloaded modules run before anything else.
        for (let i = 0; i < args.length; i++) {
          const m = /^(-r|--require|--import|--loader|--experimental-loader|--preload)(=(.+))?$/.exec(args[i]);
          if (m) scripts.push(m[3] ?? args[i + 1]);
        }
        // Scripts fed on stdin: `node < file`.
        for (const r of seg.redirects) if (/^\d*<$/.test(r.op)) scripts.push(r.target);
        if (!args.includes('--test') && !args.some((x) => /^(-c|-e|-m|-p|--eval|--print|-Command|-EncodedCommand)$/i.test(x))) {
          const fileFlag = args.findIndex((x) => /^-File$/i.test(x));
          scripts.push(fileFlag !== -1 ? args[fileFlag + 1] : positional(args).find((x) => x !== '-' && x !== '--'));
        }
      }
      const isValidation = ctx.validationCommands?.has(raw.trim()) || ctx.validationCommands?.has(rawAll.trim());
      for (const script of scripts.filter(Boolean)) {
        const r = resolveTarget(script, cwd, ctx);
        const relScript = r.rel ?? null;
        if (isValidation) break;
        if (relScript === null && r.abs && isTempPath(r.abs, r.display) && (runner || /[\\/]/.test(words[0]))) {
          push('ask', `${script} runs a script from a temporary directory, outside the files the guard tracks; confirm it.`, 'temp_script');
          break;
        }
        if (!relScript || TEST_FILE.test(relScript)) continue;
        const key = NOCASE ? relScript.toLowerCase() : relScript;
        const touched = ctx.touched();
        const hit = touched.has(key) || [...touched].some((t) => t.startsWith(`${key}/`));
        if (hit) {
          push('ask', `${script} was modified during this workflow; running it executes code the guard cannot inspect. Confirm it (the plan's validation commands and test files run without asking).`, 'modified_script');
          break;
        }
      }
    }

    if (head === 'claude' && (/ai-eos:/i.test(raw) || sub)) {
      push('deny', 'Launching Claude Code sessions that run AI-EOS commands is reserved for the developer.');
    }
    if (blocked.some((re) => re.test(raw))) push('deny', 'Blocked by ai-eos.config.json guards.extra_blocked_commands.');

    // Remote code execution: downloads piped or passed to an interpreter.
    if (/^(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|http|aria2c)$/.test(head)) pipelineDownload = true;
    const interpreter = SHELLS.has(head) || INTERPRETERS.has(head) || head === 'iex' || head === 'invoke-expression';
    if (interpreter && ((seg.piped && pipelineDownload) || DOWNLOADERS.test(raw.replace(/^\S+/, '')) && (args.some((x) => /^-[a-z]*c$|^-e$|^-Command$/i.test(x)) || /<\(/.test(raw) || raw.includes('<(…)')))) {
      push('deny', 'Running downloaded code directly executes unreviewed remote code. Download, review, then run it yourself.');
    }

    // Shells and interpreters fed from stdin: evaluate what we can see, ask otherwise.
    if (interpreter && !args.some((x) => /^-[a-z]*c$|^-e$|^--eval$|^-p$|^-Command$|^-File$/i.test(x)) && positional(args).filter((x) => x !== '-' && x !== '-s').length === 0) {
      if (body.trim()) {
        if (SHELLS.has(head) || head === 'iex') {
          const inner = evaluateCommand(body, { ...ctx, toolName: head === 'iex' ? 'PowerShell' : 'Bash', checkCommand: null });
          if (inner.decision === 'deny' || inner.decision === 'ask') push(inner.decision, `Script fed to ${head}: ${inner.reasons.join(' ')}`, 'stdin_shell_script');
        } else if (ENGINE_RECORD_TEXT.test(body)) {
          push('deny', 'Scripts may not touch AI-EOS engine records; use the aieos CLI.');
        } else if (ENV_ACCESS_TEXT.test(body) || SECRET_FILE_TEXT.test(body)) {
          push('deny', 'This script reads environment variables or secret files and would expose secrets.');
        } else if (sub && actor.kind === 'aieos-readonly' && WRITE_API_TEXT.test(body)) {
          push('deny', `${actor.agentType} is read-only: scripts that write files are not allowed.`);
        } else if (WRITE_API_TEXT.test(body)) {
          if (actor.kind === 'aieos-impl') push('deny', 'Scripts fed to an interpreter can write anywhere; change files with the Write/Edit tools instead.');
          else if (ctx.autoAllow) push('ask', `A script fed to ${head} writes or deletes files the guard cannot see; confirm it.`, 'stdin_script');
        }
      } else if (seg.piped) {
        push('ask', `${head} is reading commands from a pipe; confirm what it runs.`, 'pipe_exec');
      }
    }

    // Inline scripts (-e/-c): inspect their text.
    const inline = (['node', 'nodejs', 'deno', 'bun'].includes(head) && args.some((x) => /^(-e|-p|--eval|--print|eval)(=|$)/.test(x))) ||
      (['python', 'python3', 'py', 'pypy'].includes(head) && args.includes('-c')) ||
      (['perl', 'ruby', 'php', 'lua', 'osascript'].includes(head) && args.some((x) => /^-[a-zA-Z]*[erE]$/.test(x))) ||
      (['powershell', 'pwsh'].includes(head));
    if (['powershell', 'pwsh'].includes(head) && args.some((x) => /^-(e|ec|enc|encodedcommand)$/i.test(x))) {
      push('deny', 'Encoded PowerShell commands cannot be inspected.');
    }
    if (inline) {
      if (ENGINE_RECORD_TEXT.test(raw)) push('deny', 'Inline scripts may not touch AI-EOS engine records; use the aieos CLI.');
      if (SECRET_FILE_TEXT.test(raw)) push('deny', 'This inline script reads secret files.');
      if (ENV_ACCESS_TEXT.test(raw) && /(console\.log|print|puts|echo|write-output|write-host|-p\b|--print|stdout|dump|json\.dumps)/i.test(raw)) {
        push('deny', 'This inline script prints environment variables.');
      }
      if (actor.kind === 'aieos-readonly' && WRITE_API_TEXT.test(raw)) push('deny', `${actor.agentType} is read-only: inline scripts that write files are not allowed.`);
      else if (WRITE_API_TEXT.test(raw)) {
        if (actor.kind === 'aieos-impl') push('deny', 'Inline scripts can write anywhere; change files with the Write/Edit tools instead.');
        else if (ctx.autoAllow) push('ask', 'This inline script writes or deletes files the guard cannot see; confirm it.', 'inline_script');
      }
    }

    // Bulk writers and patch appliers: the files they change cannot be enumerated from the command line.
    {
      const { args: gargs } = gitParse(args);
      const gitBulk = head === 'git' && (/^(apply|am|cherry-pick|revert|checkout-index|merge|pull)$/.test(gargs[0] || '') || (gargs[0] === 'stash' && /^(pop|apply)$/.test(gargs[1] || '')));
      const xargsDelete = false;
      const bulk = gitBulk || head === 'patch' || (BULK_WRITERS.has(head) && !(head === 'tar' && args.some((x) => /^-?[a-zA-Z]*[ct]/.test(x) && !/x/.test(x))) && !args.includes('--list') && !args.includes('-l'))
        || (head === 'gawk' && args.includes('-i'));
      if (xargsDelete) {
        if (actor.kind === 'aieos-impl') push('deny', 'Deleting files through xargs hides the targets from the guard; name them directly.');
        else push('ask', 'Deleting files fed through xargs; confirm what is removed.', 'removal');
      } else if (bulk) {
        if (actor.kind === 'aieos-impl') push('deny', `${head}${gargs[0] ? ` ${gargs[0]}` : ''} writes files the guard cannot enumerate; agents change files with the Write/Edit tools only.`);
        else if (ctx.autoAllow) push('ask', `${head}${gargs[0] ? ` ${gargs[0]}` : ''} writes files the guard cannot enumerate; confirm it.`, 'bulk_write');
      }
    }

    // Catastrophic / destructive filesystem operations.
    const homeAbs = toPosix(os.homedir());
    const rootCtx = { root: ctx.root, homeAbs };
    if (['rm', 'remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir'].includes(head)) {
      const recursive = args.some((x) => x === '--recursive' || /^-[a-zA-Z]*[rR]/.test(x) || /^-recurse$/i.test(x) || /^\/s$/i.test(x));
      const windowsStyle = ['del', 'erase', 'rd'].includes(head);
      // PowerShell passes arrays as comma-separated words ("dist, build").
      const targets = args.flatMap((x) => (ps ? x.split(',') : [x])).map((x) => x.trim()).filter(Boolean)
        .filter((x) => !x.startsWith('-') && !(windowsStyle && /^\/[a-z?]$/i.test(x)));
      const resolved = targets.map((t) => ({ t, r: resolveTarget(t, cwd, ctx), root: destroysRoot(t, cwd, ctx) }));
      const rootish = resolved.filter((x) => x.root === true);
      if (rootish.length) {
        push('deny', `Refusing to delete a root, home or whole-project path (${rootish.map((x) => x.t).join(', ')}).`);
      } else if (resolved.some((x) => x.root === 'unknown')) {
        push('ask', `Deleting ${targets.join(', ')} relative to an unknown directory; confirm it.`, 'unknown_delete');
      } else if (seg.piped && ps && !targets.length) {
        push('ask', 'Removing items fed from a pipeline; confirm what is deleted.', 'pipe_delete');
      } else if (recursive || targets.some((t) => /[*?]/.test(t))) {
        if (!targets.length || !resolved.every(({ t, r }) => isArtifactTarget(r.rel ?? t))) {
          push('ask', `Recursive or wildcard delete of ${targets.join(', ') || '(unspecified)'}: confirm it.`, 'bulk_delete');
        }
      } else if (!targets.length && seg.piped && seg.wrapped) {
        // `… | xargs rm`: the targets come from the pipe and cannot be checked.
        if (actor.kind === 'aieos-impl') push('deny', 'Deleting files fed through a pipe hides the targets from the guard; name them directly.');
        else push('ask', 'Deleting files fed through a pipe (xargs); confirm what is removed.', 'removal');
      } else {
        const kept = resolved.filter(({ t, r }) => !isArtifactTarget(r.rel ?? t) && !isTempPath(r.abs, t));
        if (kept.length) removal(`Deleting ${kept.map((x) => x.t).join(', ')}; confirm it.`, kept.map((x) => x.r.rel));
      }
    }
    if (head === 'unlink' || head === 'trash' || head === 'trash-put') {
      const kept = positional(args).filter((t) => !isTempPath(resolveTarget(t, cwd, ctx).abs, t));
      if (kept.length) removal(`Deleting ${kept.join(', ')}; confirm it.`, kept.map((t) => resolveTarget(t, cwd, ctx).rel));
    }
    if (head === 'find') {
      const firstExpr = args.findIndex((x) => /^[-!(]/.test(x));
      const paths = (firstExpr === -1 ? args : args.slice(0, firstExpr)).filter((x) => !x.startsWith('-'));
      const deletes = args.includes('-delete') || /-exec(dir)?\s+(rm|shred|del)\b/.test(raw);
      const filtered = args.some((x) => /^-(i?name|i?path|i?regex|type|newer|mtime|mmin|size|empty|perm|user)$/.test(x));
      if (deletes) {
        const roots = (paths.length ? paths : ['.']).map((p) => destroysRoot(p, cwd, ctx));
        const absoluteRoot = paths.some((p) => !RELATIVE_ROOTISH.test(p) && isRootish(p, rootCtx));
        if (absoluteRoot || (!filtered && roots.includes(true))) push('deny', 'find … -delete over a root, home or whole-project path.');
        else if (!filtered) push('ask', 'find … -delete without filters; confirm it.', 'bulk_delete');
        else if (!paths.every((p) => isArtifactTarget(p) || isTempPath(resolveTarget(p, cwd, ctx).abs, p))) removal('find … -delete removes files; confirm it.');
      }
    }
    if (['mv', 'move-item', 'mi', 'move'].includes(head) && positional(args).slice(0, -1).some((t) => destroysRoot(t, cwd, ctx) === true)) {
      push('deny', `Moving a root, home or whole-project path (${positional(args).join(' ')}).`);
    }
    if (['mv', 'move-item', 'mi', 'move'].includes(head) && positional(args).length >= 2) {
      const dest = resolveTarget(positional(args).at(-1), cwd, ctx);
      const sources = positional(args).slice(0, -1).map((t) => resolveTarget(t, cwd, ctx));
      const leaves = dest.unknown || dest.outside || (dest.rel === null && dest.abs);
      if (leaves && sources.some((x) => x.rel)) removal(`Moving ${sources.map((x) => x.display).join(', ')} out of the project removes it from the tree; confirm it.`, sources.map((x) => x.rel));
    }
    if (['rimraf', 'del-cli', 'trash-cli', 'trash', 'trash-put'].includes(head) && actor.kind !== 'aieos-impl') {
      const targets = positional(args);
      if (targets.length && !targets.every((t) => isArtifactTarget(resolveTarget(t, cwd, ctx).rel ?? t))) removal(`Deleting ${targets.join(', ')}; confirm it.`, targets.map((t) => resolveTarget(t, cwd, ctx).rel));
    }
    if (['cp', 'mv', 'rsync', 'copy-item', 'cpi', 'move-item', 'mi', 'robocopy', 'xcopy', 'tar', 'unzip', 'ln'].includes(head) && /(^|[\\/\s])\.ai-eos([\\/\s]|$)/.test(raw)) {
      push('deny', 'Copying or moving AI-EOS engine records is blocked; use the aieos CLI.');
    }
    if (head === 'rsync' && args.some((x) => /^--delete/.test(x))) {
      const dest = positional(args).at(-1) || '';
      if (isRootish(dest, rootCtx) || isRootish(dest.replace(/^[^:]+:/, ''), rootCtx)) push('deny', 'rsync --delete into a root or home path.');
      else push('ask', 'rsync --delete removes files at the destination; confirm it.', 'rsync_delete');
    }
    if (/^mkfs/.test(head) || ['fdisk', 'diskpart', 'format', 'shutdown', 'reboot', 'halt', 'poweroff', 'wipefs', 'blkdiscard', 'shred',
      'clear-disk', 'format-volume', 'initialize-disk', 'remove-partition', 'stop-computer', 'restart-computer'].includes(head) ||
      (head === 'init' && /^[06]$/.test(args[0] || ''))) {
      if (head !== 'shred' || args.some((x) => /^\/dev\//.test(x))) push('deny', `${head} can destroy the machine or its data.`);
      else push('ask', 'shred permanently destroys files; confirm it.', 'shred');
    }
    if (head === 'dd' && args.some((x) => /^of=\/dev\/(?!null|zero|stdout|stderr)/.test(x))) push('deny', 'dd to a raw device.');
    if (seg.redirects.some((r) => /^\/dev\/(sd|hd|nvme|disk|mmcblk)/.test(r.target))) push('deny', 'Writing to a raw disk device.');
    if (['chmod', 'chown', 'chgrp'].includes(head)) {
      if (positional(args).some((t) => isRootish(t, rootCtx)) && hasShortFlag(args, 'R')) push('deny', `Recursive ${head} on a root/home path.`);
      else if (hasShortFlag(args, 'R') || args.includes('--recursive') || args.includes('777')) push('ask', `${head} ${args.join(' ')} changes permissions broadly.`, 'permissions');
    }

    // Secrets: any command touching a secret file except metadata-only commands.
    const envFileValues = new Set(args.filter((x, i) => /^--env-file$/.test(args[i - 1] || '')));
    // Values of exclusion options (--exclude=.env*, -g '!.env', --ignore-file …) keep secrets OUT; they are not reads.
    const exclusionValues = new Set(args.filter((x, i) => /^(--exclude|--exclude-dir|--ignore|--ignore-file|-g|--glob|--iglob)$/.test(args[i - 1] || '') && /^!|exclude|ignore/.test(`${x} ${args[i - 1]}`)));
    // find's name/path predicates filter listings; they never read file contents.
    const predicateValues = new Set(head === 'find' ? args.filter((x, i) => /^-(i?name|i?path|i?regex|i?wholename|i?lname|samefile|newer)$/.test(args[i - 1] || '')) : []);
    const secretArgs = [
      ...args.filter((x) => !isFlag(x) && !envFileValues.has(x) && !exclusionValues.has(x) && !predicateValues.has(x) && !x.startsWith('!')),
      ...args.filter((x) => /^--?[A-Za-z-]+=/.test(x) && !/^--?(exclude|ignore)/.test(x)).map((x) => x.slice(x.indexOf('=') + 1)).filter((x) => !x.startsWith('!')),
      ...seg.redirects.filter((r) => /^\d*<$/.test(r.op)).map((r) => r.target),
    ].map((x) => x.replace(/^@/, '')).filter((x) => !envFileValues.has(x));
    const touchesSecret = secretArgs.find((x) => isSecretPath(x, extraSecret) || (/[*?[{]/.test(x) && globTouchesSecrets(x, extraSecret)) || (/^[^:\s]+:[^/\\]/.test(x) && !/^[A-Za-z]:/.test(x) && isSecretPath(x.slice(x.indexOf(':') + 1), extraSecret)));
    if (touchesSecret && !SECRET_ARG_OK.has(head) && !['docker', 'podman', 'docker-compose', 'dotenv'].includes(head)) {
      push('deny', `${head} on ${touchesSecret} would expose secret file contents. Ask the developer for variable NAMES instead.`);
    }
    if (['cp', 'copy', 'copy-item', 'cpi'].includes(head)) {
      const pos = positional(args);
      if (pos.slice(0, -1).some((x) => isSecretPath(x, extraSecret))) push('deny', 'Copying a secret file elsewhere is blocked.');
    }
    if (['env', 'printenv'].includes(head) && positional(args).length === 0) push('deny', 'Dumping the environment would expose secrets.');
    if (head === 'printenv' && positional(args).some((x) => SECRET_NAME.test(x))) push('deny', 'Printing a secret-like environment variable.');
    if ((head === 'export' && (args.length === 0 || args.includes('-p'))) || (head === 'declare' && args.some((x) => /^-[a-zA-Z]*[xp]/.test(x))) ||
      (head === 'compgen' && args.includes('-e')) || (head === 'set' && args.length === 0 && !ps) || (head === 'typeset' && args.includes('-x'))) {
      push('deny', 'Dumping variables would expose secrets.');
    }
    if (['get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi', 'get-content', 'gc', 'cat', 'type'].includes(head) && args.some((x) => /^env:/i.test(x))) push('deny', 'Reading env: would expose secrets.');
    if (['echo', 'printf', 'print', 'write-output', 'write', 'write-host', 'say', 'out-host'].includes(head) && SECRET_VAR.test(raw)) push('deny', 'Printing a secret-like variable.');
    if (ps && /^\$env:[A-Za-z0-9_]+$/i.test(words[0]) && SECRET_NAME.test(words[0].slice(5))) push('deny', 'Printing a secret-like variable.');
    if (credentialCommand(head, args)) push('deny', 'This command prints credentials or secret values.');
    if (ctx.secretFilesPresent && (((['grep', 'egrep', 'fgrep'].includes(head) && args.some((x) => /^-[a-zA-Z]*[rR]/.test(x) || x === '--recursive')) ||
      (head === 'rg' && args.some((x) => /^(--hidden|-uu+|--no-ignore|-\.)/.test(x))) || (['select-string', 'sls'].includes(head) && /-recurse|\*/i.test(raw))) &&
      !/--exclude[^ ]*\.env|-g\s*['"]?!\.env|--exclude-dir/.test(raw))) {
      push('ask', 'Recursive search in a project with secret files (.env) can print their contents; exclude them or confirm.', 'secrets');
    }

    // Write targets: redirects and file-mutating commands, resolved against cd.
    const writeWords = [];
    if (MUTATORS.has(head)) {
      const pos = positional(args);
      if (['cp', 'copy', 'copy-item', 'cpi', 'install', 'ln'].includes(head)) writeWords.push(...pos.slice(-1));
      else writeWords.push(...pos);
    }
    if (head === 'sed' && args.some((x) => /^-[a-zA-Z]*i/.test(x) || x === '--in-place')) {
      const pos = positional(args);
      writeWords.push(...(args.some((x) => /^-(e|f)$/.test(x)) ? pos : pos.slice(1)));
    }
    if (head === 'perl' && args.some((x) => /^-[a-zA-Z]*i/.test(x))) writeWords.push(...positional(args).slice(1));
    if (head === 'dd') writeWords.push(...args.filter((x) => x.startsWith('of=')).map((x) => x.slice(3)));
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (head === 'sort' && (a === '-o' || a === '--output')) writeWords.push(args[i + 1]);
      if (head === 'sort' && /^--output=/.test(a)) writeWords.push(a.slice(9));
      if (head === 'curl' && (a === '-o' || a === '--output')) writeWords.push(args[i + 1]);
      if (head === 'wget' && (a === '-O' || a === '--output-document')) writeWords.push(args[i + 1]);
      if (head === 'wget' && /^--output-document=/.test(a)) writeWords.push(a.slice(18));
      if (['cp', 'install', 'mv', 'ln'].includes(head) && (a === '-t' || a === '--target-directory')) writeWords.push(args[i + 1]);
      if (['cp', 'install', 'mv', 'ln'].includes(head) && /^--target-directory=/.test(a)) writeWords.push(a.slice(19));
    }
    if (head === 'sponge') writeWords.push(...positional(args));
    if (head === 'curl' && args.some((x) => /^-[a-zA-Z]*O/.test(x) || x === '--remote-name')) writeWords.push(...positional(args).filter((x) => /^https?:/.test(x)).map((x) => x.split('/').pop().split('?')[0]).filter(Boolean));
    for (const r of seg.redirects) {
      if (/^\d*>{1,2}\|?$|^>\|$/.test(r.op)) writeWords.push(r.target);
    }
    for (const w of writeWords.filter(Boolean)) {
      const r = resolveTarget(w, cwd, ctx);
      if (r.devnull) continue;
      if (r.unknown) {
        if (ENGINE_RECORD_TEXT.test(w)) push('deny', `${w} may target AI-EOS engine records.`);
        // A target the guard cannot resolve ($VAR, $(...), or a cd to an unknown directory) must never
        // be auto-allowed: ownership, secrets and plan rules could not be checked.
        else if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', `Cannot resolve the write target ${w}; use a literal path inside your ownership.`);
        else if (ctx.autoAllow) push('ask', `The write target ${w} cannot be resolved by the guard; confirm it.`, 'unresolvable');
        continue;
      }
      let relPath = r.rel;
      const absPath = r.abs ?? null;
      if ((relPath === null || relPath === undefined) && absPath && ctx.siblingWorktree?.(absPath)) {
        push('deny', `${r.display} is inside another AI-EOS worktree; work on it in a session started there.`);
        continue;
      }
      // A symlink inside the owned tree must not reach outside it: check the real path too.
      if (relPath && ctx.root) {
        const real = realRel(ctx.root, relPath);
        if (real !== null && real !== relPath) {
          if (real === undefined) {
            if (sub) push('deny', `${r.display} resolves through a symlink to a path outside the project.`);
            else if (ctx.autoAllow) push('ask', `${r.display} resolves through a symlink to a path outside the project; confirm it.`, 'outside_project');
            continue;
          }
          relPath = real;
        }
      }
      if (relPath !== null && relPath !== undefined && targetTouchesEngine(relPath)) {
        if (!(relPath === 'engineering/.ai-eos/tasks.json' && !sub)) {
          push('deny', `${r.display} is written only by the aieos engine.`);
          continue;
        }
      }
      if (isVcsInternal(relPath ?? absPath ?? w) && /(^|\/)\.git\/(hooks|config|HEAD|refs|objects|index|info)/i.test(toPosix(relPath ?? absPath ?? w))) {
        push('deny', `Writing ${r.display} (git internals) is blocked.`);
        continue;
      }
      if (isSecretPath(relPath ?? absPath ?? w, extraSecret)) {
        if (sub) push('deny', `Writing ${r.display} (secret/credential file) is blocked for agents.`);
        else push('ask', `Creating or changing ${r.display} (secret/credential file); confirm it.`, 'secret');
        continue;
      }
      if (relPath === null || relPath === undefined) {
        if (r.outside || (absPath && !isTempPath(absPath, r.display))) {
          if (sub && !isTempPath(absPath, r.display)) push('deny', `AI-EOS agents may only write inside the project (${r.display}).`);
        }
        continue;
      }
      if (matchAny(relPath, GOVERNANCE_FILES, opts({ anchored: true }))) {
        if (sub) push('deny', `${relPath} may be changed only by the main session.`);
        else if (relPath !== 'engineering/.ai-eos/tasks.json') push('ask', `Changing ${relPath} (governance/configuration); confirm it.`, 'governance');
        continue;
      }
      // Build outputs and scratch directories (dist/, coverage/, tmp/ …) belong to no task.
      if (!/^engineering\//i.test(relPath) && relPath.split('/').slice(0, -1).some((seg) => ARTIFACT_DIRS.has(seg))) continue;
      if (ctx.writeCheck) {
        const d = ctx.writeCheck(relPath);
        if (d?.decision === 'deny' || d?.decision === 'ask') push(d.decision, d.reason, d.category || d.tag || null, { paths: [relPath] });
      }
    }

    // Read-only agents may not mutate the project through tools either.
    if (actor.kind === 'aieos-readonly') {
      const { args: gargs } = gitParse(args);
      const mutating = (head === 'git' && /^(commit|checkout|switch|reset|restore|apply|am|merge|rebase|cherry-pick|revert|stash|push|pull|clean|tag|rm|mv|add|branch|init|clone|worktree)$/.test(gargs[0] || ''))
        || Boolean(dependencyChange(head, args)) || Boolean(migrationChange(head, args, body)) || head === 'patch'
        || (['npm', 'pnpm', 'yarn', 'bun'].includes(head) && /^(install|i|add|link|publish|version)$/.test(args[0] || ''))
        || args.some((x) => /^(--fix|--write|--update-snapshot|--updateSnapshot|--in-place|--snapshot-update)$/.test(x))
        || (SNAPSHOT_TOOLS.has(head) && args.includes('-u'))
        || (head === 'prettier' && args.some((x) => /^-w$/.test(x))) || (['black', 'gofmt', 'rustfmt', 'clang-format'].includes(head) && !args.some((x) => /^(--check|-l|--diff|--dry-run)$/.test(x)) && (head !== 'gofmt' || args.includes('-w')) && (head !== 'clang-format' || args.includes('-i')))
        || (head === 'ruff' && args[0] === 'format' && !args.includes('--check')) || (head === 'cargo' && args[0] === 'fmt' && !args.includes('--check'))
        || (head === 'dotnet' && args[0] === 'format' && !args.includes('--verify-no-changes'));
      if (mutating) push('deny', `${actor.agentType} is read-only: it may inspect and run read-only commands but not modify the project (${head}).`);
    }

    // Deployments and production changes (P3): gated by human release approval.
    const configuredDeploy = deployConfigured.some((c) => raw === c || raw.startsWith(`${c} `));
    const deploy = deployClass(head, args, raw) || (deployExtra.some((re) => re.test(raw)) ? 'project-defined deploy command' : null) || (configuredDeploy ? 'configured deploy command' : null);
    if (deploy) {
      const ddash = args.indexOf('--');
      const ownArgs = ddash === -1 ? args : args.slice(0, ddash);
      const selectors = envSelectorValues(ownArgs);
      // Only the script/target name selects an environment, never free-text arguments after it.
      const script = positional(verbArgs(ownArgs)).filter((x) => SCRIPT_DEPLOY.test(x)).join(' ');
      const vercelPreview = head === 'vercel' && !args.includes('--prod') && !args.includes('--production') && !/^(promote|rollback|alias|remove|rm)$/.test(args[0] || '');
      const envText = `${selectors.join(' ')} ${['npm', 'pnpm', 'yarn', 'bun', 'make', 'just', 'turbo', 'nx'].includes(head) ? script : ''}`;
      const nonProd = !PROD.test(envText) && (vercelPreview || NON_PROD.test(envText));
      if (ctx.releaseApproved) push('ask', `P3 ${deploy}: release approval is recorded; confirm this exact command.`, 'deploy');
      else if (nonProd) push('ask', `${deploy} targets a non-production environment; confirm it (production requires /ai-eos:release approve).`, 'deploy');
      else push('deny', `P3 ${deploy} requires an explicit human release approval (/ai-eos:release approve). Not performed.`);
    }

    if (head === 'git') {
      const r = gitRules(args, gctx, protectedBranches);
      if (r) push(r.decision, r.reason, r.tag || null);
      const { args: gargs } = gitParse(args);
      if (gargs[0] === 'rm' && !gargs.includes('--cached')) {
        const files = positional(gargs.slice(1)).filter((x) => x !== '--');
        removal('git rm deletes files; confirm it.', files.map((t) => resolveTarget(t, cwd, ctx).rel));
      }
      if (gargs[0] === 'branch' && gargs.some((x) => x === '-d' || x === '--delete')) removal('Deleting a branch; confirm it.');
      if (gargs[0] === 'worktree' && gargs[1] === 'remove') removal('Removing a worktree; confirm it.');
    }
    if (head === 'gh' && args[0] === 'repo' && args[1] === 'delete') push('deny', 'Deleting a repository.');
    if (head === 'gh' && args[0] === 'pr' && args[1] === 'merge') push('ask', 'Merging a pull request is outward-facing.', 'pr_merge');
    if (head === 'gh' && args[0] === 'secret') push('ask', 'Changing repository secrets.', 'secrets');

    const migration = migrationChange(head, args, DB_CLIENTS.has(head) ? body : '');
    if (migration) {
      const target = `${envSelectorValues(args).join(' ')} ${args.filter((x) => /(host|url|@|:\/\/)/i.test(x)).join(' ')} ${args.find((x) => /^-h$/.test(x)) ? args[args.indexOf('-h') + 1] : ''}`;
      if (PROD.test(target) || PROD.test(raw.replace(/["'][^"']*["']/g, ''))) push('deny', `P3 ${migration} against what looks like production. Not performed.`);
      else if (/\b(reset|drop|flush|clean|truncate|delete|revert|rollback|down|downgrade|undo)\b/i.test(migration)) push('ask', `P2 destructive database change (${migration}): confirm it.`, 'migration_destructive');
      else if (!planned('database schema/migration')) push('ask', `P2 database change (${migration}): confirm it.`, 'p2:migration');
    }

    const allowed = allowList.some((re) => re.test(raw));
    if (!allowed) {
      const dep = dependencyChange(head, args);
      // A dependency change the approved plan covers (the task owns the manifest) runs without a
      // prompt; removals and system-wide package managers always ask.
      if (dep && (/\b(uninstall|remove|rm|un|r|del|purge|-R)$/.test(dep.split(' ')[1] || '') || dep.startsWith('system package') || !planned('dependency manifest/lockfile'))) {
        if (dep.startsWith('system package')) push('ask', `P2 dependency change (${dep}): confirm it.`, 'system_package');
        else {
          const info = dependencyInfo(head, args, dep);
          push('ask', `P2 dependency change (${dep}): confirm it.`, info.category, { packages: info.packages, ecosystem: info.ecosystem, manager: info.manager });
        }
      }
      if (['docker', 'podman'].includes(head) && ((/^(system|volume|image|container|network|builder)$/.test(args[0] || '') && /^(prune|rm)$/.test(args[1] || '')) || (/^(rm|rmi)$/.test(args[0] || '') && (args.includes('-f') || args.includes('--force'))))) {
        push('ask', `Removing ${head} resources.`, 'container_remove');
      }
      if (['kill', 'pkill', 'killall', 'taskkill', 'stop-process'].includes(head) && (args.includes('-9') || args.includes('/F') || args.includes('-KILL') || head !== 'kill')) {
        push('ask', 'Force-killing processes.', 'process_kill');
      }
      if (['systemctl', 'service', 'launchctl', 'sc'].includes(head) && /\b(stop|disable|restart|delete|unload|remove)\b/.test(args.join(' '))) push('ask', 'Changing system services.', 'system_service');
      if (head === 'crontab' && args.includes('-r')) push('ask', 'Removing the crontab.', 'crontab');
      if ((head === 'curl' && args.some((x) => /^(-T|--upload-file|-F|--form|--data-binary|-d|--data)$/.test(x)) && args.some((x) => x.startsWith('@') || /=@/.test(x) || /^-T$|^--upload-file$/.test(x))) ||
        ['scp', 'sftp'].includes(head) || (head === 'rsync' && positional(args).some((x) => /^[^/]*:/.test(x) && !/^[A-Za-z]:/.test(x))) ||
        ['nc', 'ncat', 'netcat', 'socat'].includes(head)) {
        push('ask', 'Uploads data to a remote host; repository contents must not leave the machine without authorization.', 'network_upload');
      }
      if (head === 'ssh' && positional(args).length > 1) push('ask', 'Running commands on a remote host; confirm it.', 'remote_exec');
      if (sensitive.some((re) => re.test(raw))) push('ask', 'Matches ai-eos.config.json guards.extra_sensitive_commands.', 'sensitive_command');
    }
  }

  const worst = results.reduce((acc, r) => (SEVERITY[r.decision] > SEVERITY[acc] ? r.decision : acc), null);
  const atWorst = results.filter((r) => r.decision === worst);
  const reasons = [...new Set(atWorst.map((r) => r.reason))];
  // Tags classify ask-level concerns (removal, p2, off_plan, replan, governance, script, other) so a
  // caller can decide which of them may be left to Claude Code's auto-mode classifier.
  // `categories`/`concerns` carry the fine-grained category of each ask (see ASK_CATEGORIES), with the
  // paths and packages the autopilot policy needs to place it inside or outside the envelope.
  const tags = [...new Set(atWorst.map((r) => coarseTag(r.tag)))];
  const concerns = atWorst.map((r) => ({ category: r.tag || 'other', reason: r.reason, paths: r.paths ?? null, packages: r.packages ?? null, ecosystem: r.ecosystem ?? null, manager: r.manager ?? null }));
  const categories = [...new Set(concerns.map((c) => c.category))];
  if (!worst && aieosOnly) return { decision: 'allow', reasons: ['AI-EOS engine command'], claim, aieosOnly, tags: [], categories: [], concerns: [] };
  if (!worst && ctx.autoAllow) {
    if (removals.length) {
      const removalConcern = { category: 'removal', reason: [...new Set(removals)].join(' '), paths: removalPaths.includes(null) ? null : [...new Set(removalPaths)], packages: null, ecosystem: null, manager: null };
      return { decision: 'ask', reasons: [...new Set(removals)], claim, aieosOnly, removal: true, tags: ['removal'], categories: ['removal'], concerns: [removalConcern] };
    }
    return { decision: 'allow', reasons: ['no guard concerns (auto_allow)'], claim, aieosOnly, tags: [], categories: [], concerns: [] };
  }
  return { decision: worst, reasons, claim, aieosOnly, tags: worst ? tags : [], categories: worst ? categories : [], concerns: worst ? concerns : [] };
}
