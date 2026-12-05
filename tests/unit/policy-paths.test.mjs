// Write/read path policy matrix across actors and workflow states.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { canonicalPath, isUncPath, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, globTouchesSecrets, isSecretPath, readDecision, sensitiveKind, writeDecision } from '../../plugins/ai-eos/scripts/lib/policy.mjs';

const ROOT = '/repo';
const main = actorOf(null, null);
const fe = actorOf('ai-eos:frontend-engineer', 'agent-fe');
const fe2 = actorOf('ai-eos:frontend-engineer', 'agent-fe-2');
const analyst = actorOf('ai-eos:repository-analyst', 'agent-ra');
const other = actorOf('general-purpose', 'agent-x');
const locks = [{ task_id: 'FE-001', files_owned: ['src/frontend/**', 'public/**'], agent_id: 'agent-fe' }];

function decide(rel, actor, extra = {}) {
  return writeDecision({
    rel, abs: rel === null ? '/elsewhere/x.js' : `${ROOT}/${rel}`, actor, hasWorkspace: true,
    config: structuredClone(DEFAULTS), workflowState: 'IN_PROGRESS', planApprovalValid: true, locks, ...extra,
  }).decision;
}

test('secret and engine paths are denied for everyone', () => {
  for (const actor of [main, fe, analyst, other]) {
    // 2.2.0: user decision — Write asks main for secret files, like the shell; agents are denied.
    const secret = actor === main ? 'ask' : 'deny';
    assert.equal(decide('.env', actor), secret);
    assert.equal(decide('config/prod.pem', actor), secret);
    assert.equal(decide('engineering/.ai-eos/approvals.json', actor), 'deny');
    assert.equal(decide('engineering/.ai-eos/evidence/EV-0001.json', actor), 'deny');
    assert.equal(decide('engineering/checks.md', actor), 'deny');
    assert.equal(decide('.git/hooks/pre-commit', actor), 'deny');
  }
  assert.equal(decide('.env.example', main), null);
});

test('implementation agents: approval, claim and ownership', () => {
  assert.equal(decide('src/frontend/badge.js', fe), null);
  assert.equal(decide('src/server/app.js', fe), 'deny');
  assert.equal(decide('src/frontend/badge.js', fe2), 'deny', 'unclaimed instance');
  assert.equal(decide('src/frontend/badge.js', fe, { planApprovalValid: false }), 'deny');
  assert.equal(decide(null, fe), 'deny', 'outside the project');
  const pkgLock = [{ task_id: 'FE-001', files_owned: ['package.json', 'src/**'], agent_id: 'agent-fe' }];
  assert.equal(decide('package.json', fe, { locks: pkgLock }), null, 'P2 inside ownership is covered by the plan approval');
  const noApproval = structuredClone(DEFAULTS);
  noApproval.require_plan_approval = false;
  assert.equal(decide('package.json', fe, { locks: pkgLock, config: noApproval, planApprovalValid: false }), 'ask', 'P2 without a valid plan approval asks');
});

test('auto_allow: in-plan writes are allowed, off-plan and P2 outside the plan ask, denials unchanged', () => {
  const planFiles = ['src/frontend/**', 'public/**', 'src/server/**', 'package.json'];
  const auto = { autoAllow: true, allowMode: 'all', planFiles };
  assert.equal(decide('src/frontend/badge.js', fe, auto), 'allow');
  assert.equal(decide('src/server/app.js', fe, auto), 'deny', 'outside the task ownership');
  assert.equal(decide('engineering/repo-analysis.md', analyst, auto), 'allow');
  assert.equal(decide('src/server/app.js', main, auto), 'allow', 'orchestrator fix inside the plan');
  assert.equal(decide('package.json', main, auto), 'allow', 'P2 file the approved plan owns');
  assert.equal(decide('lib/other.js', main, auto), 'ask', 'off-plan change while the plan runs');
  assert.equal(decide('.github/workflows/ci.yml', main, auto), 'ask', 'P2 outside the plan');
  assert.equal(decide('engineering/ai-eos.config.json', main, auto), 'ask');
  assert.equal(decide('engineering/notes/x.md', main, auto), 'allow');
  assert.equal(decide('lib/other.js', main, { ...auto, workflowState: 'DRAFT' }), 'allow', 'no plan running: nothing to stray from');
  assert.equal(decide('package.json', main, { ...auto, workflowState: 'DRAFT' }), 'ask', 'P2 with no plan asks');
  // 2.2.0: user decision — Write asks main for secret files, like the shell; agents are denied (line 29).
  assert.equal(decide('.env', main, auto), 'ask');
  assert.equal(decide('.env', fe, auto), 'deny', 'agents never write secret files');
  assert.equal(decide('lib/other.js', main, { ...auto, hasWorkspace: false }), null, 'no workspace: normal permissions');
  assert.equal(decide(null, main, auto), null, 'outside the project: normal permissions');
  assert.equal(decide('.claude/settings.json', main, { ...auto, planFiles: ['.claude/**'] }), 'ask', 'Claude config is never pre-approved by a plan');
});

test('read-only agents write only engineering artifacts', () => {
  assert.equal(decide('engineering/repo-analysis.md', analyst), null);
  assert.equal(decide('src/frontend/x.js', analyst), 'deny');
  assert.equal(decide('engineering/.ai-eos/tasks.json', analyst), 'deny');
});

test('main session: paused while awaiting approval, blocked on files an agent is editing', () => {
  assert.equal(decide('src/server/app.js', main, { workflowState: 'AWAITING_APPROVAL' }), 'deny');
  assert.equal(decide('engineering/plan.md', main, { workflowState: 'AWAITING_APPROVAL' }), null);
  assert.equal(decide('src/frontend/x.js', main), 'deny', 'owned by a running bound agent');
  assert.equal(decide('src/server/app.js', main), null);
  assert.equal(decide('package.json', main), 'ask');
  assert.equal(decide('.github/workflows/ci.yml', main), 'ask');
  assert.equal(decide('db/migrations/001.sql', main), 'ask');
  assert.equal(decide('engineering/ai-eos.config.json', main), 'ask');
});

test('non-AI-EOS subagents cannot edit files owned by running tasks', () => {
  assert.equal(decide('public/index.html', other), 'deny');
  assert.equal(decide('README.md', other), null);
});

test('no workspace: only universal protections apply', () => {
  const d = (rel) => writeDecision({ rel, abs: `${ROOT}/${rel}`, actor: main, hasWorkspace: false, config: structuredClone(DEFAULTS) }).decision;
  assert.equal(d('package.json'), null);
  // 2.2.0: user decision — Write asks main for secret files, like the shell; agents are denied.
  assert.equal(d('.env'), 'ask');
});

test('exempt_paths and extra lists from config', () => {
  const config = structuredClone(DEFAULTS);
  config.guards.exempt_paths = ['package.json'];
  config.guards.extra_protected_paths = ['legal/**'];
  assert.equal(decide('package.json', main, { config }), null);
  assert.equal(decide('legal/terms.md', main, { config }), 'deny');
});

test('agents write only their own engineering artifacts', () => {
  const req = actorOf('ai-eos:requirement-analyst', 'r1');
  const sec = actorOf('ai-eos:security-engineer', 's1');
  const rel = actorOf('ai-eos:release-engineer', 'rl1');
  assert.equal(decide('engineering/requirements.md', req), null);
  assert.equal(decide('engineering/plan.md', req), 'deny');
  assert.equal(decide('engineering/review-report.md', sec), 'deny');
  assert.equal(decide('engineering/notes/scratch.md', sec), null);
  assert.equal(decide('engineering/release-notes.md', rel), null);
  assert.equal(decide('engineering/plan.md', fe), 'deny');
  assert.equal(decide('engineering/ai-eos.config.json', fe), 'deny');
  assert.equal(decide('.claude/settings.local.json', other), 'deny');
});

test('UNC/device targets: agents denied, main session asked', () => {
  const d = (actor) => writeDecision({ rel: null, abs: '//server/share/x.js', actor, hasWorkspace: true, config: structuredClone(DEFAULTS), unc: true, locks }).decision;
  assert.equal(d(fe), 'deny');
  assert.equal(d(main), 'ask');
});

test('secrets.* only matches data files, not source named secrets', () => {
  assert.ok(isSecretPath('config/secrets.json'));
  assert.ok(isSecretPath('secrets.yaml'));
  assert.ok(!isSecretPath('src/config/secrets.ts'));
  assert.ok(!isSecretPath('docs/secrets.md'));
  assert.ok(!isSecretPath('app/core/secrets.py'));
  for (const f of ['serviceAccountKey.json', 'client_secret.json', '.envrc', '.pgpass', 'local.settings.json', '.dev.vars']) assert.ok(isSecretPath(f), f);
});

test('Grep globs that can reach secrets are recognized', () => {
  for (const g of ['.env*', '*.env', '**/.env*', '*.{env,pem}', '*.pem', 'id_*', '.e*']) assert.ok(globTouchesSecrets(g), g);
  for (const g of ['*.js', 'src/**/*.ts', '*.md', '.env.example']) assert.ok(!globTouchesSecrets(g), g);
  assert.equal(readDecision({ abs: 'C:/Users/me/.aws', config: DEFAULTS }).decision, 'deny', 'secret directory');
});

test('canonical paths defeat Windows aliases', { skip: process.platform !== 'win32' && 'Windows-only aliases' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aieos-canon-'));
  fs.mkdirSync(path.join(dir, 'engineering', '.ai-eos'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), 'X=1');
  fs.writeFileSync(path.join(dir, 'engineering', '.ai-eos', 'approvals.json'), '{}');
  const real = toPosix(fs.realpathSync.native(dir));
  assert.equal(canonicalPath(`${dir}\\.env::$DATA`), `${real}/.env`);
  assert.equal(canonicalPath(`${dir}\\engineering\\.ai-eos\\approvals.json:hidden`), `${real}/engineering/.ai-eos/approvals.json`);
  assert.equal(canonicalPath(`\\\\?\\${dir}\\.env`), `${real}/.env`);
  const short = spawnSync('cmd', ['/c', 'for', '%I', 'in', `("${path.join(dir, 'engineering')}")`, 'do', '@echo', '%~sI'], { encoding: 'utf8' }).stdout.trim();
  if (short && short !== path.join(dir, 'engineering')) {
    assert.equal(canonicalPath(`${short}\\.ai-eos\\approvals.json`), `${real}/engineering/.ai-eos/approvals.json`);
  }
  assert.ok(isUncPath('\\\\localhost\\C$\\x'));
  assert.ok(isUncPath('//localhost/C$/x'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('read guard and helpers', () => {
  assert.equal(readDecision({ abs: '/repo/.env', config: DEFAULTS }).decision, 'deny');
  assert.equal(readDecision({ abs: 'C:/Users/me/.ssh/id_ed25519', config: DEFAULTS }).decision, 'deny');
  assert.equal(readDecision({ abs: '/repo/.env.example', config: DEFAULTS }).decision, null);
  assert.equal(readDecision({ abs: '/repo/src/app.js', config: DEFAULTS }).decision, null);
  assert.ok(isSecretPath('infra/terraform.tfvars'));
  assert.ok(!isSecretPath('keys/id_rsa.pub'));
  assert.equal(sensitiveKind('src/auth/login.js'), 'authentication/authorization/security code');
  assert.equal(sensitiveKind('src/author.js'), null);
});

test('plan-definition files ask while the plan runs; main-session source edits ask before a plan exists', () => {
  const auto = { autoAllow: true, allowMode: 'all', planFiles: ['src/**'] };
  for (const f of ['engineering/.ai-eos/tasks.json', 'engineering/plan.md']) {
    assert.equal(decide(f, main, auto), 'ask', `${f} during IN_PROGRESS`);
    assert.equal(decide(f, main, { ...auto, autoAllow: false }), 'ask', 'regardless of auto_allow (auto mode would otherwise auto-approve the edit)');
    assert.equal(decide(f, main, { ...auto, workflowState: 'PLANNING' }), 'allow', 'planning writes the plan');
    assert.equal(decide(f, main, { ...auto, workflowState: 'AWAITING_APPROVAL' }), 'allow', 'revising before approval');
  }
  assert.equal(writeDecision({ rel: 'engineering/.ai-eos/tasks.json', abs: `${ROOT}/engineering/.ai-eos/tasks.json`, actor: main, hasWorkspace: true, config: structuredClone(DEFAULTS), workflowState: 'VERIFYING', planApprovalValid: true, locks, planFiles: [], autoAllow: true, allowMode: 'all' }).tag, 'replan');
  assert.equal(decide('src/app.js', main, { ...auto, workflowState: 'ANALYZING' }), 'ask');
  assert.equal(decide('src/app.js', main, { ...auto, workflowState: 'PLANNING' }), 'ask');
  assert.equal(decide('engineering/risks.md', main, { ...auto, workflowState: 'ANALYZING' }), 'allow');
  assert.equal(decide('src/app.js', main, { ...auto, workflowState: 'DRAFT' }), 'allow');
  assert.equal(decide('src/app.js', main, { ...auto, workflowState: 'COMPLETED' }), 'allow');
  const off = writeDecision({ rel: 'lib/x.js', abs: `${ROOT}/lib/x.js`, actor: main, hasWorkspace: true, config: structuredClone(DEFAULTS), workflowState: 'IN_PROGRESS', planApprovalValid: true, locks, planFiles: ['src/**'], autoAllow: true, allowMode: 'all' });
  assert.equal(off.tag, 'off_plan');
  const p2 = writeDecision({ rel: 'package.json', abs: `${ROOT}/package.json`, actor: main, hasWorkspace: true, config: structuredClone(DEFAULTS), workflowState: 'DRAFT', planApprovalValid: false, locks, planFiles: [], autoAllow: true, allowMode: 'all' });
  assert.equal(p2.tag, 'p2');
  const gov = writeDecision({ rel: 'engineering/ai-eos.config.json', abs: `${ROOT}/engineering/ai-eos.config.json`, actor: main, hasWorkspace: true, config: structuredClone(DEFAULTS), workflowState: 'DRAFT', planApprovalValid: false, locks, planFiles: [], autoAllow: true, allowMode: 'all' });
  assert.equal(gov.tag, 'governance');
});
