// Guard policy, paths: secret/engine/governance/P2 path classification and the Write/Edit/Read decisions.
// Part of lib/policy.mjs (split in 1.9.0; pure move). Imports nothing from the other policy modules.
import { spawnSync } from 'node:child_process';
import { globsMayOverlap, matchAny, matchGlob } from '../glob.mjs';
import { IMPLEMENTATION_AGENTS, PLUGIN_PREFIX, READ_ONLY_AGENTS } from '../agents.mjs';
import { toPosix } from '../paths.mjs';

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
  'engineering/.ai-eos/session.json', 'engineering/.ai-eos/run.json', 'engineering/.ai-eos/autopilot-intent.json',
  'engineering/.ai-eos/replan-allowance.json',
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
export const GOVERNANCE_FILES = ['engineering/ai-eos.config.json', '**/.claude/**', '.mcp.json', 'engineering/.ai-eos/tasks.json'];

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

export const opts = (extra = {}) => ({ nocase: NOCASE, ...extra });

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
export function targetTouchesEngine(rel) {
  if (isEngineProtected(rel)) return true;
  if (/[*?[{]/.test(rel)) {
    // A shell target names an entry and a recursive command (rm -r *, mv, cp -r) reaches everything below it, so a target
    // that could be an ancestor of engine records counts: prefix-compatible, not the segment-precise ownership test.
    const touch = opts({ anchored: true, prefixOnly: true });
    return ENGINE_PROTECTED.some((g) => globsMayOverlap(rel, g, touch)) || globsMayOverlap(rel, 'engineering/.ai-eos/**', touch);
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

// Build outputs and caches: owned by no task (kept in step with ARTIFACT_DIRS in commands.mjs).
const ARTIFACT_SEGMENTS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', 'target', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.cache', 'tmp', '.tmp', '.turbo', '.parcel-cache', '.svelte-kit', 'obj', '.gradle', '.dart_tool',
]);

/** Is a project-relative path a build output / cache / log (dist/, coverage/, node_modules/, *.log)? */
export function isBuildArtifactPath(rel) {
  const p = toPosix(String(rel ?? '')).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p.startsWith('/') || p.split('/').includes('..')) return false;
  if (/\.log$/i.test(p)) return true;
  return p.split('/').some((seg) => ARTIFACT_SEGMENTS.has(seg));
}

/** Is a project path matched by .gitignore? Tracked files are never "ignored" here. ctx.isIgnored overrides (tests). */
function gitIgnored(ctx) {
  if (typeof ctx.isIgnored === 'function') return Boolean(ctx.isIgnored(ctx.rel));
  const abs = toPosix(String(ctx.abs ?? ''));
  if (!ctx.rel || !abs.endsWith(`/${ctx.rel}`)) return false;
  const root = abs.slice(0, abs.length - ctx.rel.length - 1);
  try {
    const r = spawnSync('git', ['check-ignore', '-q', '--', ctx.rel], { cwd: root, timeout: 3000, windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies', 'bundleDependencies', 'overrides', 'resolutions'];

/** Does a package.json change (content before -> after) touch a dependency section? Unparseable content counts as touching. */
export function manifestChangeTouchesDependencies(before, after) {
  let a;
  let b;
  try {
    a = JSON.parse(before);
    b = JSON.parse(after);
  } catch {
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return true;
  return DEPENDENCY_KEYS.some((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null));
}

// The autopilot envelope's path rules, read from the config block (validity is checked later by applyAutopilot).
function envelopePaths(config) {
  const ap = config?.autopilot;
  if (!ap || typeof ap !== 'object' || ap.enabled === false) return null;
  const allowed = Array.isArray(ap.allowed_paths) ? ap.allowed_paths : [];
  return allowed.length ? { allowed, forbidden: Array.isArray(ap.forbidden_paths) ? ap.forbidden_paths : [] } : null;
}
function inEnvelopePaths(config, rel) {
  const e = envelopePaths(config);
  return Boolean(e && matchAny(rel, e.allowed, opts({ anchored: true })) && !(e.forbidden.length && matchAny(rel, e.forbidden, opts({ anchored: true }))));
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
 * With ctx.allowMode 'listed' (default) a write inside the approved plan, the actor's claimed task or the
 * engineering records is returned as 'allow' (no permission prompt); 'all' allows every write without objection.
 * Asks (ctx.autoAllow = workspace present) always apply, e.g. an off-plan change: the main session (or a non-AI-EOS subagent) editing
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
    // `aieos autopilot replan <TASK>` granted a scoped allowance (guardctx.replanAllowance checks the workflow, the
    // RECOVERING state, the valid policy and the main session): the plan files are not asked about until plan check --submit.
    if (ctx.replanAllowance?.task_id && state === 'RECOVERING') {
      return { decision: 'allow', reason: `re-plan of ${ctx.replanAllowance.task_id} (autopilot replan): ${rel} may change until plan check --submit` };
    }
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
    // plan_first: under a valid autopilot policy the write hook turns this into a plain deny (no inbox item).
    return { decision: 'ask', tag: 'off_plan', category: 'off_plan', plan_first: true, reason: `${rel}: the workflow is ${state} and there is no plan yet; source changes belong to planned tasks. Confirm this change.` };
  }
  // The hook allows only what a positive rule covers (allowMode "listed", the default; "all" allows everything the
  // guard has no objection to; "engine" nothing). Anything else is left to Claude Code's own permissions.
  const mode = ctx.allowMode || 'listed';
  if (mode === 'engine') return d;
  if (mode === 'all') return { decision: 'allow', reason: 'within policy and the approved plan (auto_allow)' };
  const guards = ctx.config?.guards || {};
  const ownLock = actor.kind === 'aieos-impl' ? (ctx.locks || []).find((l) => l.agent_id === actor.agentId) : null;
  const covered = inEngineering
    || (guards.exempt_paths || []).length > 0 && matchAny(rel, guards.exempt_paths, opts({ anchored: true }))
    || (actor.kind === 'aieos-impl' && Boolean(ownLock?.files_owned?.length) && matchAny(rel, ownLock.files_owned, opts({ anchored: true })))
    || (actor.kind !== 'aieos-impl' && inPlan(rel, ctx.planFiles));
  return covered ? { decision: 'allow', reason: 'inside the approved plan, the claimed task or the AI-EOS records (auto_allow: listed)' } : d;
}

// Files whose content the plan approval hash covers.
export const PLAN_DEFINITION_FILES = ['engineering/.ai-eos/tasks.json', 'engineering/plan.md'];
const GOVERNANCE_KINDS = new Set(['Claude Code configuration', 'AI-EOS governance configuration']);
// Coarse tag (governance / p2, used by guards.concerns) and fine category (used by the autopilot policy) of a P2 path.
function p2Tag(kind) {
  if (GOVERNANCE_KINDS.has(kind)) return { tag: 'governance', category: 'governance' };
  return { tag: 'p2', category: `p2:${String(kind).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}` };
}

// P2 kind of the write target; a package.json change that leaves every dependency section alone
// (ctx.edit.touchesDependencies === false) has none.
function p2KindOf(ctx, exempt) {
  if (exempt) return null;
  const kind = sensitiveKind(ctx.rel, ctx.config?.guards?.extra_sensitive_paths || []);
  if (kind === 'dependency manifest/lockfile' && /(^|\/)package\.json$/.test(ctx.rel) && ctx.edit?.touchesDependencies === false) return null;
  return kind;
}

// A P2 path an approved task owns and the envelope may judge is reported as an off_plan concern (tag stays p2,
// p2_kind keeps the fine category), so insideEnvelope allows it only inside allowed_paths and outside forbidden_paths.
// CI/CD or infrastructure, governance/Claude configuration and lockfiles stay plain P2 asks.
function p2Ask(ctx, kind, reason) {
  const { rel } = ctx;
  const base = { decision: 'ask', ...p2Tag(kind), reason, paths: [rel] };
  const owned = ctx.ownedFiles || ctx.planFiles;
  const lockfile = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|Cargo\.lock|composer\.lock|pubspec\.lock|Gemfile\.lock|Podfile\.lock|gradle\.lockfile)$/.test(rel);
  if (ctx.planApprovalValid && inPlan(rel, owned) && !GOVERNANCE_KINDS.has(kind) && kind !== 'CI/CD or infrastructure' && !lockfile && inEnvelopePaths(ctx.config, rel)) {
    return { ...base, category: 'off_plan', p2_kind: base.category };
  }
  return base;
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
  // A secret file (also reached through a symlink or junction, since abs is the resolved path): agents are denied; the
  // main session is asked, as a shell write to it is (commands.mjs write targets). 2.2.0: user decision.
  if (!exempt && isSecretPath(abs, guards.extra_secret_paths || [])) {
    if (sub) return { decision: 'deny', reason: `${rel ?? abs} looks like a secret/credential file; AI-EOS never writes secrets. Edit it yourself if needed.` };
    return { decision: 'ask', tag: 'secret', category: 'secret', reason: `${rel ?? abs} looks like a secret/credential file; confirm the change.` };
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
      return { decision: 'deny', reason: 'The plan is not approved (or changed after approval). Implementation is blocked until the developer types /ai-eos:decide approve plan.' };
    }
    const own = (ctx.locks || []).find((l) => l.agent_id === actor.agentId);
    if (!own) {
      return { decision: 'deny', reason: `This ${actor.agentType} instance has not claimed a task. Run \`node <aieos> claim <TASK>\` first (see your task packet).` };
    }
    if (!matchAny(rel, own.files_owned, opts({ anchored: true }))) {
      const otherLock = (ctx.locks || []).find((l) => l !== own && matchAny(rel, l.files_owned, opts({ anchored: true })));
      // Build outputs, caches, logs and gitignored files belong to no task (secret, engine and governance
      // checks above have already run); a file another task owns never does.
      if (!otherLock && (isBuildArtifactPath(rel) || gitIgnored(ctx))) return { decision: null };
      // Unowned, unlocked and inside the autopilot envelope: an off-plan change the envelope can allow.
      if (!otherLock && inEnvelopePaths(config, rel)) {
        return {
          decision: 'ask', tag: 'off_plan', category: 'off_plan', paths: [rel],
          reason: `${rel} is outside ${own.task_id}'s file ownership (${own.files_owned.join(', ')}); confirm this off-plan change.`,
        };
      }
      return {
        decision: 'deny',
        reason: `${rel} is outside ${own.task_id}'s file ownership (${own.files_owned.join(', ')}). Report the need as a blocker instead of editing it.`,
      };
    }
    // The developer already approved this task's ownership of the file in the plan (plan approval
    // is bound to the plan hash), so a P2 file the task owns needs no second confirmation.
    const kind = p2KindOf(ctx, exempt);
    if (kind && !ctx.planApprovalValid) return p2Ask(ctx, kind, `P2 sensitive change (${kind}) by ${own.task_id}: ${rel}. Requires your approval.`);
    return { decision: null };
  }

  if (actor.kind === 'other-subagent' && RUNNING.includes(ctx.workflowState) && lockOwning) {
    return { decision: 'deny', reason: `${rel} is owned by running task ${lockOwning.task_id}; only its AI-EOS agent may modify it.` };
  }

  if (actor.kind === 'main') {
    if (config.require_plan_approval && ctx.workflowState === 'AWAITING_APPROVAL' && !inEngineering) {
      return {
        decision: 'deny',
        reason: 'An AI-EOS plan is awaiting approval, so source edits are paused. Ask the developer to type /ai-eos:decide approve plan (or revise the plan in engineering/).',
      };
    }
    if (lockOwning && lockOwning.agent_id) {
      return { decision: 'deny', reason: `${rel} is being modified by the agent running ${lockOwning.task_id}; wait for its report to avoid conflicting edits.` };
    }
  }

  const kind = p2KindOf(ctx, exempt);
  const plannedP2 = kind !== 'Claude Code configuration' && ctx.planApprovalValid && PLAN_ACTIVE.includes(ctx.workflowState) && inPlan(rel, ctx.planFiles);
  if (kind && !plannedP2 && !(kind === 'Claude Code configuration' && rel === 'CLAUDE.md' && actor.kind === 'main')) {
    return p2Ask(ctx, kind, `P2 sensitive change (${kind}): ${rel}. Requires your approval.`);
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
