// Autopilot (1.8.0): the envelope setup derives from the repository analysis, its hash-bound approval,
// the envelope check that auto-approves plans, and the recovery budgets.
//
// The envelope lives in ai-eos.config.json → autopilot. The developer approves it once by typing
// /ai-eos:decide approve autopilot; the UserPromptExpansion hook calls approveAutopilot(). No aieos CLI
// command records that approval. The approval is bound to the canonical JSON of the block without
// proposed_from and summary, so any other edit voids it. Absent, disabled or unapproved: 1.7.0 behaviour.
//
// This module deliberately does not import policy.mjs (policy.mjs imports NEVER_TAGS from here).
import fs from 'node:fs';
import path from 'node:path';
import { activeApproval, addApproval, approvalStatus, loadApprovals, recordAttempt } from './approvals.mjs';
import { AUTOPILOT_UNHASHED, autopilotBlockHash, canonicalJson, loadConfig, rawAutopilot } from './config.mjs';
import { detect } from './detect.mjs';
import { matchAny, matchGlob, staticPrefix } from './glob.mjs';
import { openItem } from './inbox.mjs';
import { nowIso, readJson, readText, sha256Text, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';
import { loadPlan, stripGenerated } from './plan.mjs';
import { validateWith } from './schema.mjs';
import { computeShards, defaultShardCount, sourceFiles } from './shards.mjs';

/**
 * Guard ask tags that keep their 1.7.0 behaviour (ask or deny) even under a valid policy: they are
 * never allowed or parked by autopilot. lib/policy.mjs tags every ask; a tag on this list is untouched.
 */
export const NEVER_TAGS = Object.freeze([
  'secret', 'secrets', 'engine_record', 'policy_file', 'governance', 'git_push', 'git_history', 'deploy',
  'release_approval', 'risk_acceptance', 'unblock', 'outside_project', 'sibling_worktree', 'unresolvable',
  'git_config', 'git_remote', 'replan', 'config_invalid',
]);

export const QUESTION_CATEGORIES = ['security', 'data_loss', 'scope_conflict'];
// A waiver request (a mandatory check category the plan wants waived) is a developer decision: parked and blocking whatever
// `questions.ask` lists, never answered with a default. Not part of the policy's `questions.ask` (the developer cannot opt out).
export const ALWAYS_PARKED_CATEGORIES = ['waiver'];
export const PARKABLE_CATEGORIES = [...QUESTION_CATEGORIES, ...ALWAYS_PARKED_CATEGORIES];
export const RECOVERY_DEFAULTS = Object.freeze({ auto_reopen: 1, auto_replan: 1 });
/** Automatic re-plans of all tasks together in one workflow; more go to the developer. */
export const MAX_AUTO_REPLANS_PER_WORKFLOW = 3;

// Forbidden by default, grouped for the summary. Root-anchored globs.
export const FORBIDDEN_GROUPS = Object.freeze([
  {
    rule: 'CI and infrastructure',
    why: 'pipelines, containers and infrastructure change what runs outside this repository',
    globs: ['.github/**', '.gitlab-ci.yml', '.circleci/**', 'Jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', 'infra/**', 'deploy/**', 'terraform/**', 'k8s/**', 'kubernetes/**', 'helm/**', '**/*.tf', '**/Dockerfile*', '**/docker-compose*.yml', '**/docker-compose*.yaml'],
  },
  {
    rule: 'database migrations',
    why: 'migrations change stored data and are hard to undo',
    globs: ['**/migrations/**', '**/migrate/**', '**/alembic/**', '**/*.sql'],
  },
  {
    rule: 'lockfiles',
    why: 'lockfiles are edited only through the package manager',
    globs: ['**/package-lock.json', '**/npm-shrinkwrap.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/bun.lock', '**/bun.lockb', '**/poetry.lock', '**/Pipfile.lock', '**/uv.lock', '**/Cargo.lock', '**/go.sum', '**/composer.lock', '**/Gemfile.lock', '**/pubspec.lock', '**/Podfile.lock', '**/gradle.lockfile'],
  },
  {
    rule: 'governance files',
    why: 'CLAUDE.md steers the agents themselves, so it changes only with your say-so (root *.md is otherwise allowed)',
    globs: ['CLAUDE.md', '**/CLAUDE.md'],
  },
  {
    rule: 'vendored code',
    why: 'third-party code is updated from upstream, not edited',
    globs: ['vendor/**', '**/vendor/**', 'third_party/**', '**/third_party/**'],
  },
  {
    rule: 'generated code',
    why: 'generated files are rebuilt from their sources',
    globs: ['**/generated/**', '**/__generated__/**', '**/*.generated.*', '**/*.min.js', '**/*.pb.go'],
  },
]);

// Root documentation and tooling config a plan may touch (docs/** and root *.md are always proposed; the
// config globs only when such a file exists at the root). CI, lockfiles, migrations, Dockerfiles and .env* stay forbidden.
const ROOT_CONFIG_GLOBS = ['tsconfig*.json', 'jsconfig*.json', 'jest.config.*', 'vitest.config.*', '.gitignore', '.editorconfig', '.prettierrc*', 'prettier.config.*', '.prettierignore', '.eslintrc*', 'eslint.config.*', '.eslintignore'];

// Engine and governance files no auto-approved plan may own.
const GOVERNANCE_GLOBS = ['engineering/ai-eos.config.json', 'engineering/.ai-eos/**', '**/.claude/**', '.claude/**', '.mcp.json', 'CLAUDE.md'];

// P2 (sensitive) change kinds, mirroring policy.mjs. Only dependency manifests can be inside the envelope.
const MANIFESTS = [
  ['npm', ['package.json']],
  ['pypi', ['requirements*.txt', 'pyproject.toml', 'Pipfile', 'setup.py', 'setup.cfg']],
  ['maven', ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']],
  ['nuget', ['*.csproj', 'packages.config', 'Directory.Packages.props']],
  ['go', ['go.mod']],
  ['cargo', ['Cargo.toml']],
  ['composer', ['composer.json']],
  ['pub', ['pubspec.yaml']],
  ['rubygems', ['Gemfile']],
  ['cocoapods', ['Podfile']],
];
const OTHER_P2 = [
  ['database schema/migration', ['**/migrations/**', '**/migrate/**', '**/alembic/**', '**/db/migrate/**', '**/schema.prisma', '**/*.sql', '**/flyway/**', '**/liquibase/**']],
  ['authentication/authorization/security code', ['**/auth/**', '**/authentication/**', '**/authorization/**', '**/security/**', '**/permissions/**', '**/rbac/**', '**/iam/**']],
  ['CI/CD or infrastructure', ['**/.github/workflows/**', '.gitlab-ci.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', '**/.circleci/**', '**/Dockerfile', '**/Dockerfile.*', '**/*.dockerfile', '**/docker-compose*.yml', '**/docker-compose*.yaml', 'compose.yml', 'compose.yaml', '**/*.tf', '**/terraform/**', '**/k8s/**', '**/kubernetes/**', '**/helm/**', '**/charts/**', 'serverless.yml', 'vercel.json', 'netlify.toml', 'fly.toml', 'app.yaml', 'Procfile', '**/CODEOWNERS']],
];

const CODE_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.py', '.java', '.kt', '.kts', '.cs', '.go', '.php', '.dart',
  '.c', '.h', '.cpp', '.cc', '.hpp', '.rs', '.rb', '.swift', '.ino', '.vue', '.svelte', '.scala', '.ex', '.exs', '.erl',
  '.clj', '.lua', '.r', '.m', '.mm', '.fs', '.css', '.scss', '.sass', '.less', '.html',
]);

const ANCHORED = { anchored: true };
// Envelope limits proposed per repository size (1.10.0: 12/18/25 tasks and 180/270/360 min before). They shape NEW
// proposals only: an approved envelope is hash-bound and keeps the numbers it was approved with.
export const LIMITS = [
  { upTo: 500, size: 'small', max_tasks: 20, max_estimate_minutes: 240 },
  { upTo: 5000, size: 'medium', max_tasks: 30, max_estimate_minutes: 360 },
  { upTo: Infinity, size: 'large', max_tasks: 45, max_estimate_minutes: 480 },
];

// ---------------------------------------------------------------- policy status and approval

/**
 * { present, enabled, approved, valid, reason, message, approval, hash, policy, errors }.
 * valid is true only for an enabled envelope whose active approval matches its current hash.
 * When an approval exists for an older hash: reason 'changed_since_approval', `changed` (field-level diff
 * lines from the approval's stored snapshot to the current block; empty with `snapshot_missing` when the
 * approval predates snapshots) and `approval_id` / `approved_at` of that previous approval.
 * `message` is always the human-readable sentence.
 */
export function autopilotStatus(root) {
  const { block, errors } = rawAutopilot(root);
  const approval = activeApproval(root, 'autopilot');
  const base = { present: Boolean(block), enabled: false, approved: Boolean(approval), valid: false, approval, hash: null, policy: block, errors };
  const done = (o) => ({ ...base, ...o, message: o.message || o.reason });
  if (errors.length) {
    return done({ reason: `ai-eos.config.json is invalid (${errors.slice(0, 3).join('; ')}); autopilot is off` });
  }
  if (!block) return done({ reason: 'No autopilot envelope (run `aieos autopilot propose` during /ai-eos:setup); 1.7.0 behaviour' });
  const hash = autopilotBlockHash(block);
  if (block.enabled === false) return done({ hash, reason: 'autopilot.enabled is false; 1.7.0 behaviour' });
  const s = approvalStatus(root, 'autopilot');
  const on = { enabled: true, approved: Boolean(s.approval), valid: s.valid, hash, approval: s.approval };
  if (s.valid) return done({ ...on, reason: `Envelope approved by ${s.approval.approver} at ${s.approval.approved_at} (${s.approval.id})` });
  if (s.approval) {
    const snapshot = s.approval.snapshot && typeof s.approval.snapshot === 'object' ? s.approval.snapshot : null;
    return done({
      ...on,
      reason: 'changed_since_approval',
      message: `The autopilot envelope changed after approval ${s.approval.id} (${s.approval.approved_at}); review the changes and type ${DECIDE_LINE}`,
      changed: snapshot ? diffEnvelope(snapshot, block) : [],
      snapshot_missing: !snapshot,
      approval_id: s.approval.id,
      approved_at: s.approval.approved_at,
    });
  }
  return done({ ...on, reason: `Envelope not approved: review it and type ${DECIDE_LINE}` });
}

/** The hashed part of an autopilot block (without proposed_from and summary): an approval's snapshot. */
export function hashedEnvelope(block) {
  if (!block || typeof block !== 'object') return null;
  const copy = structuredClone(block);
  for (const k of AUTOPILOT_UNHASHED) delete copy[k];
  return copy;
}

/** Valid policy block or null. */
export function activePolicy(root) {
  const s = autopilotStatus(root);
  return s.valid ? s.policy : null;
}

/**
 * Record the developer's approval of the current envelope. Called ONLY by the UserPromptExpansion hook on a
 * typed `/ai-eos:decide approve autopilot` (no aieos CLI command reaches this). Mirrors preconditions.approve.
 */
export function approveAutopilot(root, { source = 'UserPromptExpansion', sessionId = null } = {}) {
  if (source !== 'UserPromptExpansion') {
    const reason = `The autopilot envelope is approved only by the developer (source ${source} refused)`;
    recordAttempt(root, 'autopilot', false, reason);
    return { ok: false, reason };
  }
  const s = autopilotStatus(root);
  let refusal = null;
  if (s.errors.length) refusal = s.reason;
  else if (!s.present) refusal = 'No autopilot envelope to approve; run /ai-eos:setup (aieos autopilot propose) first';
  else if (s.policy.enabled === false) refusal = 'autopilot.enabled is false; set it to true (or remove it) before approving';
  if (refusal) {
    recordAttempt(root, 'autopilot', false, refusal);
    return { ok: false, reason: refusal };
  }
  if (s.valid) return { ok: true, reason: `Already approved (${s.approval.id})`, record: s.approval, already: true };
  const record = addApproval(root, 'autopilot', { source, sessionId, snapshot: hashedEnvelope(s.policy), note: `${(s.policy.allowed_paths || []).length} allowed, ${(s.policy.forbidden_paths || []).length} forbidden path(s); max ${s.policy.max_tasks} tasks / ${s.policy.max_estimate_minutes} min` });
  return { ok: true, reason: `Approved (${record.id})`, record };
}

// ---------------------------------------------------------------- envelope check

const isPlanObject = (x) => x && typeof x === 'object' && Array.isArray(x.tasks);

/** Ecosystem of a dependency manifest path, or null. */
export function manifestEcosystem(rel) {
  for (const [eco, globs] of MANIFESTS) if (matchAny(rel, globs)) return eco;
  return null;
}

function p2Kind(glob, extraSensitive = []) {
  const probe = glob.replace(/\/\*\*$|\/\*$/, '/x');
  for (const g of [glob, probe]) {
    const eco = manifestEcosystem(g);
    if (eco) return { kind: 'dependency manifest/lockfile', ecosystem: eco };
    for (const [kind, globs] of OTHER_P2) if (matchAny(g, globs)) return { kind };
    if (extraSensitive.length && matchAny(g, extraSensitive)) return { kind: 'project-sensitive path (guards.extra_sensitive_paths)' };
  }
  return null;
}

/** Is every path an owned glob can match inside `allowed`? Conservative: the glob text must match. */
export function globInside(glob, allowed) {
  return allowed.some((a) => matchGlob(glob, a, ANCHORED));
}

/** Could an owned glob reach a forbidden glob? Literal containment either way, or its directory lies inside. */
export function globTouches(glob, forbidden) {
  const dir = staticPrefix(glob);
  return forbidden.find((f) => matchGlob(glob, f, ANCHORED) || matchGlob(f, glob, ANCHORED) || (dir && matchGlob(`${dir}x`, f, ANCHORED))) || null;
}

/** Open questions that always hold the whole plan (a waiver request); other questions park only their tasks. */
function openPlanBlockingQuestions(root) {
  let inbox;
  try {
    inbox = readJson(path.join(workspace(root).dot, 'inbox.json'), null);
  } catch {
    return [];
  }
  return (inbox?.items || []).filter((i) => i.status === 'open' && i.kind === 'question' && ALWAYS_PARKED_CATEGORIES.includes(i.category));
}

/**
 * Is a plan inside the envelope? `planOrRoot` is a plan object or a project root (tasks.json is loaded);
 * `config` is the project config (its .autopilot is used) or the autopilot block itself; `estimate` is the
 * plan estimate from estimate.mjs (rolling_ms) or null.
 *
 * The reasons are split: `plan_reasons` (max_tasks, the estimate, an open waiver question: anything not tied to one
 * task) and `task_reasons` ({ [taskId]: string[] }: a governance, forbidden or P2 glob, outside allowed_paths, a
 * deleted file the task does not own). A plan-level reason parks the whole plan; task-level reasons park only their
 * task, for the developer's permission (plan submit). Other open questions are no reason at all: they park the tasks of
 * their requirements instead. A `waiver` question always holds the whole plan, whatever `questions.ask` lists (it is
 * read from the inbox when a root is known: pass { root } with a plan object). `reasons` is both lists together;
 * `inside` is true when it is empty.
 * @returns {{ inside: boolean, reasons: string[], plan_reasons: string[], task_reasons: Record<string, string[]> }}
 */
export function evaluatePlan(planOrRoot, config, estimate = null, { root = null } = {}) {
  const projectRoot = typeof planOrRoot === 'string' ? planOrRoot : root;
  const plan = isPlanObject(planOrRoot) ? planOrRoot : loadPlan(planOrRoot).plan;
  const policy = config?.autopilot ?? (config && Array.isArray(config.allowed_paths) ? config : null);
  const planReasons = [];
  const taskReasons = {};
  const verdict = (inside, why) => ({ inside, reasons: why, plan_reasons: why, task_reasons: {} });
  if (!policy) return verdict(false, ['No autopilot envelope']);
  if (!isPlanObject(plan)) return verdict(false, ['No plan (tasks.json) to evaluate']);
  const allowed = policy.allowed_paths || [];
  const forbidden = policy.forbidden_paths || [];
  const p2 = policy.p2 || {};
  const extra = config?.guards?.extra_sensitive_paths || [];
  const tasks = plan.tasks.filter((t) => t && typeof t.task_id === 'string');
  const onTask = (id, msg) => { (taskReasons[id] ||= []).push(msg); };

  if (tasks.length > policy.max_tasks) planReasons.push(`${tasks.length} tasks exceed max_tasks ${policy.max_tasks}`);
  if (estimate && Number.isFinite(estimate.rolling_ms)) {
    const minutes = Math.ceil(estimate.rolling_ms / 60000);
    if (minutes > policy.max_estimate_minutes) planReasons.push(`estimate ${minutes} min exceeds max_estimate_minutes ${policy.max_estimate_minutes}`);
  }
  for (const t of tasks) {
    const owned = t.files_owned || [];
    for (const g of owned) {
      const gov = globTouches(g, GOVERNANCE_GLOBS);
      if (gov) { onTask(t.task_id, `${t.task_id} owns ${g}, a governance/engine file (${gov})`); continue; }
      const bad = globTouches(g, forbidden);
      if (bad) { onTask(t.task_id, `${t.task_id} owns ${g}, which overlaps forbidden_paths ${bad}`); continue; }
      const kind = p2Kind(g, extra);
      if (kind?.ecosystem) {
        if (!(p2.allow || []).includes('dependency_add')) onTask(t.task_id, `${t.task_id} changes ${g} (dependency manifest): P2 dependency_add is not allowed`);
        else if (!(p2.ecosystems || []).includes(kind.ecosystem)) onTask(t.task_id, `${t.task_id} changes ${g}: ecosystem ${kind.ecosystem} is not in p2.ecosystems (${(p2.ecosystems || []).join(', ') || 'none'})`);
        continue;
      }
      if (kind) { onTask(t.task_id, `${t.task_id} owns ${g}: P2 kind "${kind.kind}" is not allowed inside the envelope`); continue; }
      if (!globInside(g, allowed)) onTask(t.task_id, `${t.task_id} owns ${g}, outside allowed_paths (${allowed.join(', ') || 'none'})`);
    }
    for (const d of t.files_deleted || []) {
      if (!owned.some((o) => matchGlob(d, o, ANCHORED))) onTask(t.task_id, `${t.task_id} deletes ${d}, which it does not own`);
    }
  }
  if (projectRoot) {
    for (const q of openPlanBlockingQuestions(projectRoot)) planReasons.push(`open blocking question ${q.id}${q.category ? ` (${q.category})` : ''}: ${q.summary}`);
  }
  for (const id of Object.keys(taskReasons)) taskReasons[id] = [...new Set(taskReasons[id])];
  const plan_reasons = [...new Set(planReasons)];
  const reasons = [...new Set([...plan_reasons, ...Object.values(taskReasons).flat()])];
  return { inside: reasons.length === 0, reasons, plan_reasons, task_reasons: taskReasons };
}

/**
 * The recommended answer of a task-level permission item: allow when the task's only reason is "outside
 * allowed_paths"; deny when any reason is forbidden, governance, P2 or a deletion it does not own.
 */
export function taskRecommendation(reasons) {
  const list = Array.isArray(reasons) ? reasons : [];
  return list.length && list.every((r) => /outside allowed_paths/.test(r)) ? 'allow' : 'deny';
}

// ---------------------------------------------------------------- recovery budgets

/** Recovery budgets of a valid policy, or null (no auto reopen / re-plan without one). */
export function recoveryBudget(root) {
  const policy = activePolicy(root);
  if (!policy) return null;
  return { ...RECOVERY_DEFAULTS, ...(policy.recovery || {}) };
}

/** Auto re-plans already used for a task (recorded by recovery.recordAutoReplan). */
export function replansUsed(root, taskId) {
  const data = readJson(workspace(root).recovery, { items: [] });
  return (data.replans || []).filter((r) => r.task_id === taskId).length;
}

/**
 * May the orchestrator re-plan this task without the developer? Only under a valid policy, and only
 * while the task's auto_replan budget is not spent. { allowed, used, budget, reason }
 */
export function autoReplanAllowed(root, taskId) {
  const budget = recoveryBudget(root);
  const used = replansUsed(root, taskId);
  if (!budget) return { allowed: false, used, budget: 0, reason: 'No valid autopilot policy; a re-plan needs the developer' };
  const total = (readJson(workspace(root).recovery, { items: [] }).replans || []).length;
  if (total >= MAX_AUTO_REPLANS_PER_WORKFLOW) return { allowed: false, used, budget: budget.auto_replan, reason: `The workflow used its ${MAX_AUTO_REPLANS_PER_WORKFLOW} automatic re-plans; a further one needs the developer` };
  if (used >= budget.auto_replan) return { allowed: false, used, budget: budget.auto_replan, reason: `${taskId} used its auto re-plan budget (${used}/${budget.auto_replan})` };
  return { allowed: true, used, budget: budget.auto_replan, reason: `${taskId} may be re-planned (${used}/${budget.auto_replan} used)` };
}

/** Park a decision in the inbox (lib/inbox.mjs). Returns the item. */
export function park(root, { kind, summary, detail = null, options, recommended = null, blocks = [], key = null }) {
  return openItem(root, { kind, summary, detail, options, recommended, blocks, key });
}

// ---------------------------------------------------------------- propose

export const LIMIT_FOR = (files) => LIMITS.find((l) => files <= l.upTo);

function isCode(rel) {
  return CODE_EXT.has(path.extname(rel).toLowerCase());
}

/** Ecosystems detected by `aieos detect` (stack evidence files and package managers). */
export function detectedEcosystems(detection) {
  const found = new Map();
  for (const s of detection.stacks || []) {
    for (const ev of s.evidence || []) {
      const eco = manifestEcosystem(ev);
      if (eco && !found.has(eco)) found.set(eco, ev);
    }
  }
  return found;
}

function analysisSha(root, files) {
  const survey = stripGenerated(readText(workspace(root).md('repo-analysis.md'), '') || '');
  return sha256Text(`${survey}\n\u0000\n${files.join('\n')}`);
}

/**
 * Derive the envelope from the repository: source files and shards (the survey), `aieos detect`, and the
 * registered checks. Pure apart from reading the tree. Returns { block, facts }.
 */
export function deriveEnvelope(root, { config, previous = null } = {}) {
  const files = sourceFiles(root);
  const shardCount = defaultShardCount(files.length, config?.max_parallel_agents);
  const { shards } = computeShards(files, shardCount);
  const detection = detect(root);
  const allForbidden = FORBIDDEN_GROUPS.flatMap((g) => g.globs);
  const surveyed = Boolean(readText(workspace(root).md('repo-analysis.md'), null));
  const surveyRef = surveyed ? 'engineering/repo-analysis.md' : 'aieos analyze shards';

  // Allowed: top-level directories holding code (not hidden, not forbidden); root-level code by extension.
  const dirs = new Map();
  const rootExts = new Set();
  for (const f of files) {
    if (!isCode(f) || matchAny(f, allForbidden, ANCHORED) || matchAny(f, GOVERNANCE_GLOBS, ANCHORED)) continue;
    const slash = f.indexOf('/');
    if (slash === -1) {
      if (!manifestEcosystem(f)) rootExts.add(path.extname(f).toLowerCase());
      continue;
    }
    const top = f.slice(0, slash);
    if (top.startsWith('.') || top === 'engineering') continue;
    if (matchAny(`${top}/x`, allForbidden, ANCHORED)) continue;
    dirs.set(top, (dirs.get(top) || 0) + 1);
  }
  const shardOf = (glob) => shards.find((s) => s.globs.some((g) => g === glob || g.startsWith(glob.slice(0, -2))))?.id;
  const allowed = [...dirs.keys()].sort().map((d) => `${d}/**`);
  for (const ext of [...rootExts].sort()) allowed.push(`*${ext}`);
  const codeAllowed = allowed.length;
  // Documentation and root tooling config (1.9.x): docs/**, root *.md and the root config files that exist.
  let rootEntries = [];
  try { rootEntries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name); } catch { /* unreadable root */ }
  const docGlobs = ['docs/**', '*.md'].filter((g) => !allowed.includes(g));
  const configHits = ROOT_CONFIG_GLOBS.filter((g) => rootEntries.some((f) => matchGlob(f, g, ANCHORED)) && !allowed.includes(g));
  allowed.push(...docGlobs, ...configHits);

  const ecosystems = detectedEcosystems(detection);
  const limits = LIMIT_FOR(files.length);
  const prevP2 = previous?.p2 || {};
  const block = {
    enabled: previous?.enabled ?? true,
    proposed_from: analysisSha(root, files),
    allowed_paths: allowed,
    forbidden_paths: allForbidden,
    p2: {
      allow: ecosystems.size ? ['dependency_add'] : [],
      ecosystems: [...ecosystems.keys()].sort(),
      dependency_allowlist: Array.isArray(prevP2.dependency_allowlist) ? prevP2.dependency_allowlist : [],
    },
    max_tasks: limits.max_tasks,
    max_estimate_minutes: limits.max_estimate_minutes,
    recovery: { ...RECOVERY_DEFAULTS },
    commit: true,
    questions: { ask: [...QUESTION_CATEGORIES] },
  };

  const everything = [...new Set([...files, ...(detection.ci || []), ...(detection.containers || [])])];
  const present = (globs) => everything.filter((f) => matchAny(f, globs, ANCHORED));
  const checks = config?.checks || [];
  const summary = [
    ...[...dirs.entries()].sort().map(([d, n]) => `allowed_paths ${d}/**: source/test module with ${n} code file(s) (${surveyRef}${shardOf(`${d}/**`) ? `, shard ${shardOf(`${d}/**`)}` : ''})`),
    ...[...rootExts].sort().map((ext) => `allowed_paths *${ext}: root-level code files (${surveyRef})`),
    `allowed_paths ${docGlobs.join(', ')}: documentation (CLAUDE.md, CI, lockfiles, migrations, Dockerfiles and .env* stay forbidden)`,
    ...(configHits.length ? [`allowed_paths ${configHits.join(', ')}: root tooling config found in the repository`] : []),
    ...(codeAllowed ? [] : ['no source module found: only documentation and config are allowed, so source changes are parked until you add a module']),
    ...FORBIDDEN_GROUPS.map((g) => {
      const hits = present(g.globs);
      return `forbidden_paths ${g.rule}: ${g.why} (${hits.length ? `present: ${hits.slice(0, 3).join(', ')}${hits.length > 3 ? ` +${hits.length - 3}` : ''}` : 'none present; kept as a default'})`;
    }),
    ecosystems.size
      ? `p2.dependency_add: allowed for ${[...ecosystems].map(([e, ev]) => `${e} (${ev})`).join(', ')} from aieos detect; dependency_allowlist ${block.p2.dependency_allowlist.length ? `has ${block.p2.dependency_allowlist.length} pattern(s)` : 'starts empty, so plain registry package names are allowed (git/url/file specifiers, -g and sudo are still parked; each install is noted); add name patterns to restrict it'}`
      : 'p2.dependency_add: not allowed (aieos detect found no dependency manifest)',
    `max_tasks ${limits.max_tasks}, max_estimate_minutes ${limits.max_estimate_minutes} (~${Math.round(limits.max_estimate_minutes / 60)} h): ${limits.size} repository (${files.length} source file(s) in ${shards.length} shard(s)); a plan over either limit is parked for you instead of approved`,
    `recovery: ${RECOVERY_DEFAULTS.auto_reopen} automatic reopen (strongest model) and ${RECOVERY_DEFAULTS.auto_replan} re-plan per task before a failure is parked for you`,
    'commit: a completed run is committed locally; nothing is ever pushed',
    `questions.ask: ${QUESTION_CATEGORIES.join(', ')} questions are parked for you; others proceed with a recorded default`,
    checks.length
      ? `checks: ${checks.length} registered (${checks.slice(0, 5).map((c) => c.check_id).join(', ')}${checks.length > 5 ? ', …' : ''}); ${checks.filter((c) => c.paths).length} with paths for scoped verification`
      : `checks: none registered yet (aieos detect suggests ${detection.candidate_checks?.length || 0}); register them before running unattended`,
  ];
  block.summary = summary;
  return { block, facts: { files: files.length, shards: shards.length, size: limits.size, ecosystems: [...ecosystems.keys()], surveyed } };
}

const fmtValue = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

/**
 * Field-level differences between two autopilot blocks (summary and proposed_from ignored), one line per
 * change: `+ allowed_paths: lib/**`, `- forbidden_paths: vendor/**`, `~ max_tasks: 12 → 18`. Nested fields
 * are dotted (`+ p2.ecosystems: npm`); an array whose items only moved reads `~ <field>: reordered`.
 */
export function diffEnvelope(prev, next) {
  if (!prev) return ['+ new autopilot envelope'];
  if (!next) return ['- autopilot envelope removed'];
  const lines = [];
  const keys = [...new Set([...Object.keys(prev), ...Object.keys(next)])].filter((k) => !AUTOPILOT_UNHASHED.includes(k)).sort();
  const asList = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
  for (const k of keys) {
    const a = prev[k];
    const b = next[k];
    if (canonicalJson(a) === canonicalJson(b)) continue;
    if (Array.isArray(a) || Array.isArray(b)) {
      const A = asList(a);
      const B = asList(b);
      const As = A.map(canonicalJson);
      const Bs = B.map(canonicalJson);
      const added = B.filter((_, i) => !As.includes(Bs[i]));
      const removed = A.filter((_, i) => !Bs.includes(As[i]));
      for (const x of added) lines.push(`+ ${k}: ${fmtValue(x)}`);
      for (const x of removed) lines.push(`- ${k}: ${fmtValue(x)}`);
      if (!added.length && !removed.length) lines.push(`~ ${k}: reordered`);
    } else if (a && b && typeof a === 'object' && typeof b === 'object') {
      for (const sub of diffEnvelope(a, b)) lines.push(sub.replace(/^([~+-]) /, `$1 ${k}.`));
    } else if (a === undefined) {
      lines.push(`+ ${k}: ${fmtValue(b)}`);
    } else if (b === undefined) {
      lines.push(`- ${k}: ${fmtValue(a)}`);
    } else {
      lines.push(`~ ${k}: ${fmtValue(a)} → ${fmtValue(b)}`);
    }
  }
  return lines;
}

/**
 * Derive the envelope and write it to ai-eos.config.json → autopilot, keeping the rest of the config.
 * Idempotent; with `dryRun` nothing is written. Returns { block, previous, dry_run, written, hash_changed,
 * changed (diff lines of the hashed fields), approval_voided, voided_approval, facts, hash }. A change to
 * the hashed fields voids a valid approval (voided_approval names it); a change to summary or
 * proposed_from only keeps it valid.
 */
export function proposeAutopilot(root, { config, dryRun = false }) {
  const { block: previous } = rawAutopilot(root);
  const { block, facts } = deriveEnvelope(root, { config, previous });
  const errors = validateWith('config', { schema_version: 1, autopilot: block });
  if (errors.length) throw new Error(`Derived envelope is invalid: ${errors.join('; ')}`);
  const before = autopilotStatus(root);
  const differs = canonicalJson(previous) !== canonicalJson(block);
  if (differs && !dryRun) {
    updateJson(workspace(root).config, { schema_version: 1 }, (cfg) => {
      cfg.autopilot = block;
    });
  }
  const hashChanged = autopilotBlockHash(previous) !== autopilotBlockHash(block);
  const voided = Boolean(before.valid && hashChanged);
  return {
    block, previous, dry_run: Boolean(dryRun), written: Boolean(differs && !dryRun), hash_changed: hashChanged,
    changed: hashChanged ? diffEnvelope(previous, block) : [],
    approval_voided: voided, voided_approval: voided ? before.approval.id : null,
    facts, hash: autopilotBlockHash(block),
  };
}

export const DECIDE_LINE = '/ai-eos:decide approve autopilot';

// ---------------------------------------------------------------- approval by typed intent (1.9.1)

export const INTENT_TTL_MS = 30 * 60 * 1000;
export const intentPath = (root) => path.join(workspace(root).dot, 'autopilot-intent.json');

/**
 * Record the developer's intent to approve the envelope that the next `aieos autopilot propose` writes.
 * Called ONLY by the UserPromptExpansion hook on a typed `/ai-eos:setup --approve-envelope`; no CLI path.
 */
export function recordApprovalIntent(root, { sessionId = null, now = Date.now() } = {}) {
  const intent = {
    session_id: sessionId, requested_at: new Date(now).toISOString(), expires_at: new Date(now + INTENT_TTL_MS).toISOString(),
    consumed_at: null, source: 'UserPromptExpansion',
  };
  updateJson(intentPath(root), {}, (data) => {
    for (const k of Object.keys(data)) delete data[k];
    Object.assign(data, intent);
  });
  return intent;
}

/** The intent when it exists, is unexpired and unconsumed; else null. */
export function validIntent(root, now = Date.now()) {
  const i = readJson(intentPath(root), null);
  if (!i || typeof i !== 'object' || i.source !== 'UserPromptExpansion' || i.consumed_at) return null;
  const exp = Date.parse(i.expires_at);
  return Number.isFinite(exp) && exp > now ? i : null;
}

const asArr = (v) => (Array.isArray(v) ? v : []);
const gained = (prev, next) => asArr(next).filter((x) => !asArr(prev).includes(x));

/** Why `next` (a hashed envelope) is wider than the approved `prev` snapshot; [] when equal or narrower. */
export function wideningReasons(prev, next) {
  const r = [];
  const p = prev || {};
  const n = next || {};
  for (const x of gained(p.allowed_paths, n.allowed_paths)) r.push(`allowed_paths gains ${x}`);
  for (const x of gained(n.forbidden_paths, p.forbidden_paths)) r.push(`forbidden_paths loses ${x}`);
  for (const x of gained(p.p2?.allow, n.p2?.allow)) r.push(`p2.allow gains ${x}`);
  for (const x of gained(p.p2?.ecosystems, n.p2?.ecosystems)) r.push(`p2.ecosystems gains ${x}`);
  for (const x of gained(p.p2?.dependency_allowlist, n.p2?.dependency_allowlist)) r.push(`p2.dependency_allowlist gains ${x}`);
  for (const k of ['max_tasks', 'max_estimate_minutes']) {
    if (Number(n[k]) > Number(p[k])) r.push(`${k} increases (${p[k]} → ${n[k]})`);
  }
  const pr = { ...RECOVERY_DEFAULTS, ...(p.recovery || {}) };
  for (const [k, v] of Object.entries(n.recovery || {})) {
    if (Number(v) > Number(pr[k] ?? 0)) r.push(`recovery.${k} increases (${pr[k] ?? 0} → ${v})`);
  }
  if (p.commit === false && n.commit === true) r.push('commit false → true');
  for (const x of gained(n.questions?.ask || QUESTION_CATEGORIES, p.questions?.ask || QUESTION_CATEGORIES)) r.push(`questions.ask loses ${x}`);
  return r;
}

/** True when `next` is wider than the approved `prev` snapshot (enabled false→true is not widening). */
export function isWidening(prevSnapshot, next) {
  return wideningReasons(prevSnapshot, next).length > 0;
}

/** The last autopilot approval that stored a snapshot (active or superseded), or null. */
function lastSnapshot(root) {
  const { approvals } = loadApprovals(root);
  for (let i = approvals.length - 1; i >= 0; i--) {
    const a = approvals[i];
    if (a.type === 'autopilot' && a.snapshot && typeof a.snapshot === 'object') return a.snapshot;
  }
  return null;
}

/**
 * Why the proposed `block` may not be taken as is by a typed confirmation, or null when it may: first setup = exactly
 * the envelope derived from the analysis (and no dependency allowlist); re-run = not wider than the last approved one.
 */
function intentRefusal(root, { previous, block, config }) {
  if (!block) return 'no envelope was written';
  const snapshot = lastSnapshot(root);
  if (!snapshot) {
    if ((block.p2?.dependency_allowlist || []).length) return 'p2.dependency_allowlist is not empty; review it and approve it yourself';
    let fresh;
    try {
      fresh = deriveEnvelope(root, { config: config || loadConfig(root).config, previous }).block;
    } catch (err) {
      return `could not re-derive the envelope: ${err.message}`;
    }
    if (canonicalJson(hashedEnvelope(fresh)) !== canonicalJson(hashedEnvelope(block))) return 'the envelope differs from the one derived from the analysis (it was edited)';
    return null;
  }
  const reasons = wideningReasons(snapshot, hashedEnvelope(block));
  return reasons.length ? `the envelope is wider than the approved one: ${reasons.slice(0, 5).join('; ')}` : null;
}

const consumeIntent = (root) => updateJson(intentPath(root), {}, (d) => { d.consumed_at = nowIso(); });

/**
 * After `aieos autopilot propose` wrote the block: with a valid intent (the developer typed
 * `/ai-eos:setup --approve-envelope`) the envelope is NEVER approved in this call, because nothing has been shown yet.
 * The hash of the block that is about to be printed is stored in the intent (`pending`); the approval happens on the
 * developer's next typed command (approveShownEnvelope). Returns null without a valid intent, else
 * { approved_by_intent: false, awaiting_typed_confirmation: true, hash } or { approved_by_intent: false, intent_refused }
 * (a refusal consumes the intent).
 */
export function maybeApproveByIntent(root, { previous = null, block, config = null } = {}) {
  const intent = validIntent(root);
  if (!intent) return null;
  const refusal = intentRefusal(root, { previous, block, config });
  if (refusal) {
    consumeIntent(root);
    return { approved_by_intent: false, intent_refused: refusal };
  }
  const hash = autopilotBlockHash(block);
  updateJson(intentPath(root), {}, (d) => { d.pending = { hash, shown_at: nowIso(), previous: previous ?? null }; });
  return { approved_by_intent: false, awaiting_typed_confirmation: true, hash };
}

/**
 * The developer's next typed command (`/ai-eos:go …`, `/ai-eos:decide …`): approve the envelope that propose showed when
 * the intent is valid, from this session, unexpired, the block on disk still has the shown hash, and the setup checks
 * (derived defaults / not wider) still pass. The intent is consumed by any decision. Returns
 * { status: 'none' } (nothing pending; nothing changed), { status: 'approved', approval, summary } or { status: 'refused', reason }.
 */
export function approveShownEnvelope(root, sessionId = null, { now = Date.now() } = {}) {
  const intent = validIntent(root, now);
  if (!intent?.pending?.hash) return { status: 'none' };
  const refuse = (reason) => {
    consumeIntent(root);
    return { status: 'refused', reason };
  };
  if (intent.session_id && sessionId && intent.session_id !== sessionId) return refuse('the confirmation came from a different session than the setup request');
  const { block } = rawAutopilot(root);
  if (!block) return refuse('there is no envelope any more');
  if (autopilotBlockHash(block) !== intent.pending.hash) return refuse('the envelope changed after it was shown; review the new one and type /ai-eos:decide approve autopilot');
  const { errors } = loadConfig(root);
  if (errors.length) return refuse('ai-eos.config.json is invalid');
  const refusal = intentRefusal(root, { previous: intent.pending.previous ?? null, block, config: null });
  if (refusal) return refuse(refusal);
  const result = approveAutopilot(root, { source: 'UserPromptExpansion', sessionId: intent.session_id });
  if (!result.ok) return refuse(result.reason);
  consumeIntent(root);
  return { status: 'approved', approval: result.record, summary: Array.isArray(block.summary) ? block.summary : [], hash: intent.pending.hash };
}
