// G2: fewer autopilot parks on writes. Implementer artifact exemption, off_plan ask for unowned-but-in-envelope
// files, plan-first deny, and p2 asks that the envelope can judge.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { insideEnvelope } from '../../plugins/ai-eos/scripts/lib/guardctx.mjs';
import { actorOf, writeDecision } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { isBuildArtifactPath, manifestChangeTouchesDependencies } from '../../plugins/ai-eos/scripts/lib/policy/paths.mjs';

const ROOT = '/repo';
const main = actorOf(null, null);
const be = actorOf('ai-eos:backend-engineer', 'agent-be');
const locks = [
  { task_id: 'BE-001', files_owned: ['src/server/**'], agent_id: 'agent-be' },
  { task_id: 'FE-001', files_owned: ['src/frontend/**'], agent_id: 'agent-fe' },
];
const AP = { enabled: true, allowed_paths: ['src/**', 'docs/**', '*.md', 'package.json'], forbidden_paths: ['.github/**', 'migrations/**'] };

function decide(rel, actor, extra = {}) {
  const config = structuredClone(DEFAULTS);
  if (extra.autopilot !== false) config.autopilot = AP;
  return writeDecision({
    rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config, workflowState: 'IN_PROGRESS', planApprovalValid: true,
    locks, isIgnored: (r) => r === 'generated/out.txt', ...extra,
  });
}

test('implementer: build outputs, logs and gitignored paths need no ownership', () => {
  for (const rel of ['dist/app.js', 'build/x.o', 'coverage/lcov.info', 'node_modules/a/b.js', 'test.log', 'logs/run.log', 'generated/out.txt', 'dist']) {
    assert.equal(decide(rel, be).decision, null, rel);
  }
  assert.equal(isBuildArtifactPath('src/dist.js'), false);
});

test('implementer: secrets, engine files and governance stay denied before the exemption', () => {
  for (const rel of ['.env', 'dist/.env', 'engineering/.ai-eos/state.json', 'engineering/ai-eos.config.json', '.claude/settings.json', 'node_modules/x/key.pem']) {
    assert.equal(decide(rel, be).decision, 'deny', rel);
  }
});

test('implementer: tracked unowned source is denied without an envelope, and when another task owns it', () => {
  assert.equal(decide('src/other/x.js', be, { autopilot: false }).decision, 'deny');
  assert.equal(decide('README.md', be, { autopilot: false }).decision, 'deny');
  assert.equal(decide('src/frontend/a.js', be).decision, 'deny', 'locked by FE-001');
  assert.equal(decide('.github/workflows/x.yml', be).decision, 'deny', 'forbidden path is not an ask');
  assert.equal(decide('lib/x.js', be).decision, 'deny', 'outside allowed_paths');
});

test('implementer: unowned, unlocked, inside the envelope becomes an off_plan ask carrying its path', () => {
  const d = decide('docs/guide.md', be);
  assert.equal(d.decision, 'ask');
  assert.equal(d.category, 'off_plan');
  assert.deepEqual(d.paths, ['docs/guide.md']);
  assert.equal(insideEnvelope(d, AP), true);
  assert.equal(decide('src/other/x.js', be).category, 'off_plan');
});

test('plan first: ANALYZING/PLANNING source edits by main are tagged plan_first', () => {
  const d = decide('src/a.js', main, { workflowState: 'PLANNING', autoAllow: true, allowMode: 'all' });
  assert.equal(d.decision, 'ask');
  assert.equal(d.plan_first, true);
  assert.equal(d.category, 'off_plan');
  assert.notEqual(decide('src/a.js', main, { workflowState: 'IN_PROGRESS', autoAllow: true, allowMode: 'all', planFiles: [] }).plan_first, true);
});

test('p2: package.json edits that leave dependency keys alone raise no p2 ask', () => {
  const edit = { touchesDependencies: false };
  assert.equal(decide('package.json', main, { edit }).decision, null);
  assert.equal(decide('package.json', main).decision, 'ask');
  assert.equal(decide('package.json', main).category, 'p2:dependency_manifest_lockfile');
  const before = '{"name":"a","scripts":{"t":"x"},"dependencies":{"a":"1"}}';
  assert.equal(manifestChangeTouchesDependencies(before, before.replace('"t":"x"', '"t":"y","b":"z"')), false);
  assert.equal(manifestChangeTouchesDependencies(before, before.replace('"a":"1"', '"a":"1","lodash":"4"')), true);
  assert.equal(manifestChangeTouchesDependencies(before, 'not json'), true);
});

test('p2: a planned file inside the envelope is an off_plan concern the envelope allows; others stay p2 asks', () => {
  const ownedFiles = ['src/auth/**', 'package.json', 'migrations/**', '.github/**', 'package-lock.json'];
  const common = { ownedFiles, planFiles: [], workflowState: 'COMPLETED' };
  const auth = decide('src/auth/login.ts', main, common);
  assert.equal(auth.decision, 'ask');
  assert.equal(auth.tag, 'p2');
  assert.equal(auth.category, 'off_plan');
  assert.equal(auth.p2_kind, 'p2:authentication_authorization_security_code');
  assert.equal(insideEnvelope(auth, AP), true);
  assert.equal(decide('package.json', main, common).category, 'off_plan');
  for (const rel of ['migrations/001.sql', '.github/workflows/ci.yml', 'package-lock.json']) {
    const d = decide(rel, main, common);
    assert.equal(d.decision, 'ask', rel);
    assert.match(d.category, /^p2:/, rel);
  }
  // not owned by any approved task: unchanged p2 ask
  assert.match(decide('src/auth/login.ts', main, { ...common, ownedFiles: [] }).category, /^p2:/);
});
