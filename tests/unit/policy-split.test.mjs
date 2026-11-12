// H-1 (1.9.0): lib/policy.mjs was split into lib/policy/{paths,commands,git,aieos,args}.mjs as a pure move.
// This test replays a fixed corpus (every command, write and read the suite evaluated before the split,
// plus hand-written cases for each ask/deny/allow category) through the public policy functions under
// several actors and contexts, and compares the output byte for byte with the snapshot taken before
// the split. A deliberate guard change regenerates the snapshot:
//   AIEOS_POLICY_SNAPSHOT_WRITE=1 node --test tests/unit/policy-split.test.mjs
// The snapshot was recorded on Linux (case-sensitive paths); elsewhere only the export surface is checked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

process.env.HOME = '/home/snapshot-user';
process.env.TMPDIR = '/tmp';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(here, '..', 'fixtures', 'policy-split');
const { DEFAULTS } = await import('../../plugins/ai-eos/scripts/lib/config.mjs');
const { aieosScript, toPosix } = await import('../../plugins/ai-eos/scripts/lib/paths.mjs');
const policy = await import('../../plugins/ai-eos/scripts/lib/policy.mjs');
const { actorOf, evaluateCommand, writeDecision, readDecision, shellWriteTargets } = policy;

// The public surface of policy.mjs before the split; every name must still be exported.
const EXPORTS = [
  'ASK_CATEGORIES', 'ENGINE_PROTECTED', 'NOCASE', 'PLAN_ACTIVE', 'PLAN_DEFINITION_FILES', 'SECRET_EXCEPTIONS', 'SECRET_PATHS',
  'actorOf', 'coarseTag', 'dependencyInfo', 'evaluateCommand', 'fragmentIdOf', 'globTouchesSecrets', 'inPlan', 'isEngineProtected',
  'isOwnFragment', 'isRootish', 'isSecretPath', 'isVcsInternal', 'mcpDecision', 'ownsSensitiveKind', 'readDecision', 'sensitiveKind',
  'shellWriteTargets', 'writeDecision',
];

const AIEOS = aieosScript();
const ROOT = '/repo-under-test';
const corpus = JSON.parse(fs.readFileSync(path.join(FIX, 'corpus.json'), 'utf8'));
const fill = (s) => (typeof s === 'string' ? s.split('{{AIEOS_WIN}}').join(AIEOS.replace(/\//g, '\\')).split('{{AIEOS}}').join(AIEOS) : s);
const scrub = (s) => s.split(AIEOS.replace(/\//g, '\\\\')).join('{{AIEOS_WIN}}').split(AIEOS).join('{{AIEOS}}');

const relToRoot = (abs) => {
  const a = toPosix(abs);
  return a === ROOT ? '' : a.startsWith(`${ROOT}/`) ? a.slice(ROOT.length + 1) : null;
};
const ACTORS = {
  main: actorOf(null, null),
  engineer: actorOf('ai-eos:backend-engineer', 'b1'),
  unbound: actorOf('ai-eos:frontend-engineer', 'f9'),
  reviewer: actorOf('ai-eos:code-reviewer', 'r1'),
  analyst: actorOf('ai-eos:repository-analyst', 'a1'),
  other: actorOf('general-purpose', 'g1'),
};
const locks = [
  { task_id: 'BE-001', files_owned: ['src/server/**', 'package.json'], agent_id: 'b1' },
  { task_id: 'FE-001', files_owned: ['src/frontend/**'], agent_id: 'f1' },
];
const reservations = [{ id: 'REPO-001', agent_id: 'a1' }, { id: 'PLANDR-001', agent_id: 'p1' }];
const planFiles = ['src/server/**', 'src/frontend/**', 'package.json'];
const CHECKS = { 'CHK-1': 'npm test', 'CHK-BAD': 'rm -rf /', 'CHK-NODE-UNIT': 'node --test' };

// Every project-level guard knob, so the config-driven branches are covered too.
function customConfig() {
  const config = structuredClone(DEFAULTS);
  config.guards = {
    ...config.guards,
    extra_blocked_commands: ['^danger-tool\\b', '[invalid('], extra_sensitive_commands: ['^mytool\\b'], extra_deploy_commands: ['^ship-it\\b'],
    allow_commands: ['^allowed-tool\\b', '^npm install lodash'], extra_secret_paths: ['**/*.secret.yaml'], extra_protected_paths: ['generated/**'],
    exempt_paths: ['vendor/**'], extra_sensitive_paths: ['infra/payments/**'], protected_branches: ['trunk', 'release/*'],
  };
  config.deploy = { ...(config.deploy || {}), commands: ['terraform-wrapper prod'] };
  return config;
}

// The pre-1.11 variants (autoAllow true) keep the old allow-everything behaviour as allowMode "all"; the *-listed ones run the new default.
const modeOf = (v) => v.allowMode ?? (v.autoAllow ? 'all' : 'engine');

function commandCtx(variant, tool) {
  const config = variant.custom ? customConfig() : structuredClone(DEFAULTS);
  const actor = ACTORS[variant.actor];
  const write = (rel) => writeDecision({
    rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config, workflowState: variant.state, planApprovalValid: variant.state !== 'AWAITING_APPROVAL',
    locks, reservations, planFiles, autoAllow: variant.autoAllow, allowMode: modeOf(variant),
  });
  return {
    actor, config, toolName: tool || 'Bash', aieosPath: AIEOS, root: ROOT, relToRoot, autoAllow: variant.autoAllow, allowMode: modeOf(variant), locksHeld: Boolean(variant.locksHeld),
    releaseApproved: Boolean(variant.release), currentBranch: () => variant.branch || 'feature/x', writeCheck: write,
    checkCommand: (id, rec) => (id ? CHECKS[id] : rec === 'REC-001' ? 'npm run lint' : null) || null,
    secretFilesPresent: true,
    touched: variant.touched ? () => new Set(['tools/gen.js', 'scripts/build.js', 'tools/run.sh']) : undefined,
    validationCommands: new Set(['npm test', 'node scripts/build.js --check']),
    plannedDeletion: (rel) => rel === 'src/legacy.js',
    plannedChange: (kind) => Boolean(variant.planned) && ['dependency manifest/lockfile', 'database schema/migration'].includes(kind),
    siblingWorktree: (abs) => toPosix(abs).startsWith('/work/sibling/') ? { name: 'sibling', path: '/work/sibling' } : null,
  };
}
const COMMAND_VARIANTS = [
  { name: 'main', actor: 'main', state: 'IN_PROGRESS', autoAllow: false },
  { name: 'main-auto', actor: 'main', state: 'IN_PROGRESS', autoAllow: true, touched: true },
  { name: 'main-auto-planned', actor: 'main', state: 'IN_PROGRESS', autoAllow: true, planned: true, release: true, branch: 'main' },
  { name: 'engineer', actor: 'engineer', state: 'IN_PROGRESS', autoAllow: true, touched: true },
  { name: 'reviewer', actor: 'reviewer', state: 'VERIFYING', autoAllow: true },
  { name: 'other', actor: 'other', state: 'IN_PROGRESS', autoAllow: true, touched: true },
  { name: 'main-custom', actor: 'main', state: 'IN_PROGRESS', autoAllow: true, custom: true },
  { name: 'main-listed', actor: 'main', state: 'IN_PROGRESS', autoAllow: true, allowMode: 'listed', touched: true, locksHeld: true },
  { name: 'engineer-listed', actor: 'engineer', state: 'IN_PROGRESS', autoAllow: true, allowMode: 'listed', touched: true, locksHeld: true },
  { name: 'main-off', actor: 'main', state: 'IN_PROGRESS', autoAllow: true, allowMode: 'engine' },
];
const WRITE_VARIANTS = [];
for (const actor of Object.keys(ACTORS)) {
  for (const [state, valid, autoAllow, ws] of [['IN_PROGRESS', true, true, true], ['AWAITING_APPROVAL', false, false, true], ['PLANNING', true, true, true], [null, false, false, false]]) {
    WRITE_VARIANTS.push({ actor, state, valid, autoAllow, ws });
  }
}
WRITE_VARIANTS.push({ actor: 'main', state: 'IN_PROGRESS', valid: true, autoAllow: true, ws: true, custom: true });
WRITE_VARIANTS.push({ actor: 'main', state: 'IN_PROGRESS', valid: true, autoAllow: true, allowMode: 'listed', ws: true });
WRITE_VARIANTS.push({ actor: 'engineer', state: 'IN_PROGRESS', valid: true, autoAllow: true, allowMode: 'listed', ws: true });
WRITE_VARIANTS.push({ actor: 'analyst', state: 'IN_PROGRESS', valid: true, autoAllow: true, allowMode: 'listed', ws: true });
WRITE_VARIANTS.push({ actor: 'main', state: 'IN_PROGRESS', valid: true, autoAllow: true, ws: true, unc: true });
WRITE_VARIANTS.push({ actor: 'engineer', state: 'IN_PROGRESS', valid: true, autoAllow: true, ws: true, unc: true });

function compute() {
  const out = [];
  const line = (kind, input, variant, result) => out.push(scrub(JSON.stringify({ kind, input, variant, result })));
  for (const { cmd, tool } of corpus.commands) {
    const command = fill(cmd);
    for (const v of COMMAND_VARIANTS) line('command', tool ? `${tool}: ${cmd}` : cmd, v.name, evaluateCommand(command, commandCtx(v, tool)));
    line('shellWriteTargets', cmd, tool || 'Bash', shellWriteTargets(command, { toolName: tool || 'Bash', root: ROOT, relToRoot }));
  }
  for (const rel of corpus.writes) {
    for (const v of WRITE_VARIANTS) {
      const config = v.custom ? customConfig() : structuredClone(DEFAULTS);
      const r = writeDecision({
        rel, abs: rel === null ? '/elsewhere/file.txt' : `${ROOT}/${rel}`, actor: ACTORS[v.actor], hasWorkspace: v.ws, config, workflowState: v.state,
        planApprovalValid: v.valid, locks, reservations, planFiles, autoAllow: v.autoAllow, allowMode: modeOf(v), sibling: rel === null && v.actor === 'other' ? { name: 'sib', path: '/elsewhere' } : null, unc: Boolean(v.unc),
      });
      line('write', rel, `${v.actor}/${v.state}/${v.autoAllow}/${v.ws}${v.allowMode ? `/${v.allowMode}` : ''}${v.custom ? '/custom' : ''}${v.unc ? '/unc' : ''}`, r);
    }
    for (const fn of ['isSecretPath', 'globTouchesSecrets', 'sensitiveKind', 'isEngineProtected', 'isVcsInternal', 'isOwnFragment', 'fragmentIdOf', 'inPlan', 'isRootish']) {
      if (rel === null && ['isSecretPath', 'globTouchesSecrets', 'isVcsInternal', 'isRootish'].includes(fn)) continue;
      const args = { isOwnFragment: ['repository-analyst', rel], inPlan: [rel, planFiles], isRootish: [rel, { root: ROOT }] }[fn] || [rel];
      line(fn, rel, null, policy[fn](...args));
    }
  }
  for (const abs of corpus.reads) {
    line('read', abs, null, readDecision({ abs, config: structuredClone(DEFAULTS) }));
    line('read', abs, 'custom', readDecision({ abs, config: customConfig() }));
  }
  for (const c of [...policy.ASK_CATEGORIES, 'p2:migration', 'script', null, 'x']) line('coarseTag', c, null, policy.coarseTag(c));
  for (const [head, args, dep] of [['npm', ['install', 'lodash@4', '@s/p@1'], 'npm install lodash'], ['pip', ['uninstall', 'x'], 'pip uninstall'], ['go', ['mod', 'tidy'], 'go mod'], ['dotnet', ['add', 'package', 'X'], 'dotnet add package'], ['cargo', ['install', 'rg'], 'cargo install'], ['uv', ['pip', 'install', 'a[b]>=1'], 'uv install']]) {
    line('dependencyInfo', [head, args, dep], null, policy.dependencyInfo(head, args, dep));
  }
  for (const [files, kind] of [[['package.json'], 'dependency manifest/lockfile'], [['db/migrations/**'], 'database schema/migration'], [['src/**'], 'CI/CD or infrastructure']]) {
    line('ownsSensitiveKind', [files, kind], null, policy.ownsSensitiveKind(files, kind));
  }
  line('actorOf', 'all', null, ACTORS);
  for (const k of ['SECRET_PATHS', 'SECRET_EXCEPTIONS', 'ENGINE_PROTECTED', 'PLAN_ACTIVE', 'PLAN_DEFINITION_FILES', 'ASK_CATEGORIES']) line('const', k, null, policy[k]);
  return `${out.join('\n')}\n`;
}

test('policy.mjs still exports every pre-split name', () => {
  for (const name of EXPORTS) assert.ok(name in policy, `policy.mjs no longer exports ${name}`);
  assert.deepEqual(Object.keys(policy).sort(), [...EXPORTS].sort());
});

test('H-1: the split policy decides byte-identically to the pre-split snapshot', { skip: process.platform !== 'linux' && 'snapshot recorded on Linux (case-sensitive paths)' }, () => {
  const file = path.join(FIX, 'snapshot.jsonl.gz');
  const actual = compute();
  if (process.env.AIEOS_POLICY_SNAPSHOT_WRITE === '1') {
    fs.writeFileSync(file, zlib.gzipSync(actual, { level: 9 }));
    return;
  }
  const expected = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  if (actual === expected) return;
  const a = actual.split('\n');
  const e = expected.split('\n');
  const diffs = [];
  for (let i = 0; i < Math.max(a.length, e.length) && diffs.length < 5; i++) if (a[i] !== e[i]) diffs.push(`#${i}\n  expected ${e[i]}\n  actual   ${a[i]}`);
  assert.fail(`${diffs.length}+ snapshot lines differ (of ${e.length}):\n${diffs.join('\n')}`);
});
