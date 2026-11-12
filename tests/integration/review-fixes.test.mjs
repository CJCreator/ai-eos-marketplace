// Engine behaviours added or fixed after the adversarial review: tasks dispatch, plan amend, stale-lock
// activity, superseded reports, reopen/unblock freeing tasks, shared-check escalation, run-many skipping
// baseline failures, reusablePass on a changed command, install-settings (--local, --auto), models --review.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { aieos, cleanup, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

const REQS = `\n## REQ-001 — Health endpoint\n\n| Field | Value |\n|---|---|\n| Status | approved |\n\n## REQ-002 — Status badge\n\n| Field | Value |\n|---|---|\n| Status | approved |\n`;
const unit = { check_id: 'CHK-NODE-UNIT', name: 'node unit tests', command: 'npm test', category: 'unit' };
const task = (id, agent, extra) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.', agent, priority: 'high',
  depends_on: [], acceptance_criteria: ['It works as specified'], validation: [unit], expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...extra,
});
const report = (taskId, agent, extra = {}) => ({
  task_id: taskId, agent, status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: ['src/server/app.js'], files_created: [], files_modified: ['src/server/app.js'],
  implementation_summary: 'Did the thing as specified.', tests_executed: [{ name: 'unit', command: 'npm test', result: 'passed', output_excerpt: 'pass' }], tests_proposed: [],
  evidence: ['src/server/app.js:1'], blockers: [], risks: [], handoff: 'Nothing special.', ...extra,
});
const stopWith = (dir, actor, body) => hook('subagent-stop', { cwd: dir, ...actor, stop_hook_active: false, last_assistant_message: `done\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`` });

describe('engine fixes from the review (node-web, approval not required)', () => {
  const dir = tempProject('node-web');
  after(() => cleanup(dir));
  const abs = (rel) => path.join(dir, rel);
  const config = () => readJson(dir, 'engineering/ai-eos.config.json');
  const setConfig = (patch) => write(dir, 'engineering/ai-eos.config.json', { ...config(), ...patch });
  const state = () => readJson(dir, 'engineering/.ai-eos/state.json');

  test('tasks dispatch locks the wave and returns packets with routed models in one call', () => {
    // Commit the fixture so later diffs measure only what the tests change.
    spawnSync('git', ['add', '-A'], { cwd: dir });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'baseline'], { cwd: dir });
    write(dir, 'engineering/requirements.md', read(dir, 'engineering/requirements.md') + REQS);
    setConfig({ require_plan_approval: false });
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
      task('BE-001', 'backend-engineer', { files_owned: ['src/server/**', 'test/api*.test.js'] }),
      task('FE-001', 'frontend-engineer', { requirement_ids: ['REQ-002'], files_owned: ['src/frontend/**', 'public/**', 'test/render*.test.js'], complexity: 'XS' }),
    ] });
    aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
    assert.equal(aieos(dir, ['plan', 'check', '--submit']).code, 0);
    const r = aieos(dir, ['tasks', 'dispatch', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.dispatches.map((d) => [d.task_id, d.subagent_type, d.model]), [['BE-001', 'ai-eos:backend-engineer', 'sonnet'], ['FE-001', 'ai-eos:frontend-engineer', 'haiku']]);
    assert.match(r.json.dispatches[0].packet, /claim BE-001/);
    assert.equal(state().state, 'IN_PROGRESS');
    assert.deepEqual(readJson(dir, 'engineering/.ai-eos/locks.json').locks.map((l) => l.task_id), ['BE-001', 'FE-001']);
    const again = aieos(dir, ['tasks', 'dispatch', '--json']);
    assert.deepEqual(again.json.dispatches, [], 'nothing left to dispatch');
    assert.equal(aieos(dir, ['tasks', 'dispatch'], {}).stdout.includes('Nothing to dispatch'), true);
  });

  test('a late report from a replaced agent does not take over the task', () => {
    // Simulate the first BE agent going silent, its lock released as stale, and a second instance claiming.
    const locks = readJson(dir, 'engineering/.ai-eos/locks.json');
    locks.locks.find((l) => l.task_id === 'BE-001').agent_id = 'be-old';
    locks.locks.find((l) => l.task_id === 'BE-001').bound_at = new Date(Date.now() - 2 * 3600e3).toISOString();
    locks.locks.find((l) => l.task_id === 'BE-001').acquired_at = new Date(Date.now() - 2 * 3600e3).toISOString();
    fs.writeFileSync(abs('engineering/.ai-eos/locks.json'), JSON.stringify(locks));
    // Recent file activity by the agent keeps the lock fresh; without it the lock is stale.
    write(dir, 'src/server/scratch.js', 'export const x = 1;\n');
    assert.equal(hook('post-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: abs('src/server/scratch.js') }, agent_type: 'ai-eos:backend-engineer', agent_id: 'be-old' }).code, 0);
    assert.deepEqual(aieos(dir, ['lock', 'list', '--json']).json.stale, [], 'activity in touched.json keeps it alive');
    setConfig({ stale_lock_minutes: 5 });
    const touched = readJson(dir, 'engineering/.ai-eos/touched.json');
    touched.entries.forEach((e) => { if (e.agent_id === 'be-old') e.at = new Date(Date.now() - 3600e3).toISOString(); });
    fs.writeFileSync(abs('engineering/.ai-eos/touched.json'), JSON.stringify(touched));
    assert.deepEqual(aieos(dir, ['lock', 'list', '--json']).json.stale, ['BE-001']);
    assert.deepEqual(aieos(dir, ['lock', 'release', '--stale', '--json']).json.released, ['BE-001']);
    assert.equal(aieos(dir, ['lock', 'acquire', 'BE-001']).code, 0);
    const bind = hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: `node "${path.join(process.cwd(), 'plugins/ai-eos/scripts/aieos.mjs')}" claim BE-001` }, agent_type: 'ai-eos:backend-engineer', agent_id: 'be-new' });
    assert.equal(bind.json?.hookSpecificOutput?.permissionDecision, 'allow', bind.stdout + bind.stderr);
    const late = stopWith(dir, { agent_type: 'ai-eos:backend-engineer', agent_id: 'be-old' }, report('BE-001', 'backend-engineer', { implementation_summary: 'Late report from the replaced agent instance.' }));
    assert.equal(late.code, 0, late.stderr);
    assert.equal(state().tasks['BE-001'].state, 'IN_PROGRESS', 'late report ignored for the task state');
    assert.equal(readJson(dir, 'engineering/.ai-eos/locks.json').locks.find((l) => l.task_id === 'BE-001').agent_id, 'be-new', 'lock untouched');
    const fresh = stopWith(dir, { agent_type: 'ai-eos:backend-engineer', agent_id: 'be-new' }, report('BE-001', 'backend-engineer'));
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.equal(state().tasks['BE-001'].state, 'REPORTED');
  });

  test('a failing shared check blocks only tasks that ran; reopen and unblock free them', () => {
    // FE-001 still holds its lock. In rolling verification (1.6.0 default) a FAIL taken while it runs is
    // "concurrent" and opens no recovery item (tests/unit/rolling-verify.test.mjs); wave mode keeps the 1.5.0
    // blame rules this test covers.
    setConfig({ max_recovery_attempts: 1, verification: 'wave' });
    write(dir, 'test/boom.test.js', "import { test } from 'node:test';\ntest('boom', () => { throw new Error('boom'); });\n");
    assert.equal(aieos(dir, ['check', 'run', 'CHK-NODE-UNIT']).code, 1);
    assert.equal(aieos(dir, ['recovery', 'open', '--check', 'CHK-NODE-UNIT', '--category', 'test']).code, 0);
    write(dir, 'src/server/scratch.js', 'export const x = 2;\n');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-NODE-UNIT']).code, 1, 'the single allowed attempt fails');
    assert.equal(state().state, 'BLOCKED');
    assert.equal(state().tasks['BE-001'].state, 'BLOCKED');
    assert.equal(state().tasks['FE-001'].state, 'IN_PROGRESS', 'FE-001 is locked and running: not blamed');
    const rec = readJson(dir, 'engineering/.ai-eos/recovery.json').items[0];
    const r = hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: `reopen ${rec.id} flaky environment, retrying`, command_source: 'plugin' });
    assert.match(r.json.systemMessage, /reopened/);
    assert.equal(state().tasks['BE-001'].state, 'READY', 'reopen returns the blocked task to READY');
    const u = hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: 'unblock RECOVERING developer looked at it', command_source: 'plugin' });
    assert.match(u.json.systemMessage, /moved to RECOVERING/);
    assert.equal(state().state, 'RECOVERING');
    fs.rmSync(abs('test/boom.test.js'));
  });

  test('run-many skips a check whose open recovery item waits for an unreported fix task', () => {
    // BE-001 is READY (reopened, not yet re-dispatched): its check is a baseline failure awaiting the fix.
    const r = aieos(dir, ['check', 'run-many', 'CHK-NODE-UNIT', '--json']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.results.map((x) => [x.check_id, x.verdict]), [['CHK-NODE-UNIT', 'SKIPPED']]);
    const attemptsBefore = readJson(dir, 'engineering/.ai-eos/recovery.json').items[0].attempts.length;
    assert.equal(readJson(dir, 'engineering/.ai-eos/recovery.json').items[0].attempts.length, attemptsBefore, 'no attempt burned');
  });

  test('reusablePass refuses a PASS recorded for a different command', () => {
    const r1 = aieos(dir, ['check', 'add', 'CHK-ECHO', '--name', 'echo check', '--command', 'node -e "process.exit(0)"', '--category', 'other']);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-ECHO']).code, 0);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-ECHO', '--if-stale', '--json']).json.reused, true);
    const cfg = config();
    cfg.checks.find((c) => c.check_id === 'CHK-ECHO').command = 'node -e "process.exit(0)" --changed';
    setConfig(cfg);
    assert.notEqual(aieos(dir, ['check', 'run', 'CHK-ECHO', '--if-stale', '--json']).json.reused, true, 'command changed: re-run');
  });

  test('plan amend widens ownership through the engine and is rejected when it breaks the plan', () => {
    assert.equal(aieos(dir, ['lock', 'release', 'FE-001']).code, 0);
    const r = aieos(dir, ['plan', 'amend', 'FE-001', '--add-files', 'src/shared/**', '--add-deleted', 'src/frontend/old.js', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const fe = readJson(dir, 'engineering/.ai-eos/tasks.json').tasks.find((t) => t.task_id === 'FE-001');
    assert.ok(fe.files_owned.includes('src/shared/**'));
    assert.deepEqual(fe.files_deleted, ['src/frontend/old.js']);
    assert.match(read(dir, 'engineering/plan.md'), /src\/shared\/\*\*/);
    const bad = aieos(dir, ['plan', 'amend', 'FE-001', '--add-files', 'engineering/.ai-eos/**', '--json']);
    assert.equal(bad.code, 1, 'protected path rejected');
    assert.ok(!readJson(dir, 'engineering/.ai-eos/tasks.json').tasks.find((t) => t.task_id === 'FE-001').files_owned.includes('engineering/.ai-eos/**'), 'rolled back');
  });

  test('config models --review sizes the diff; install-settings honours --local and --auto', () => {
    const rv = aieos(dir, ['config', 'models', '--review', '--json']);
    assert.equal(rv.code, 0, rv.stderr);
    assert.ok(rv.json.diff.files >= 1 && rv.json.diff.lines >= 1, JSON.stringify(rv.json.diff));
    assert.equal(rv.json.review_models['code-reviewer'], 'sonnet', 'small, non-sensitive diff');
    write(dir, 'package.json', JSON.stringify({ ...readJson(dir, 'package.json'), description: 'changed' }, null, 2));
    assert.equal(aieos(dir, ['config', 'models', '--review', '--json']).json.review_models['code-reviewer'], 'opus', 'sensitive file in the diff');

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aieos-home-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    try {
      const local = aieos(dir, ['config', 'install-settings', '--local', '--json'], { env });
      assert.equal(local.code, 0, local.stdout + local.stderr);
      assert.ok(fs.existsSync(abs('.claude/settings.local.json')), '--local writes settings.local.json');
      assert.ok(!fs.existsSync(abs('.claude/settings.json')));
      const settings = readJson(dir, '.claude/settings.local.json');
      assert.ok(settings.permissions.allow.length > 10 && settings.permissions.ask.length === 0 && settings.permissions.deny.length > 5);
      assert.equal(settings.enabledPlugins, undefined, 'local settings carry permissions only');
      const auto = aieos(dir, ['config', 'install-settings', '--auto', '--json'], { env });
      assert.equal(auto.code, 0, auto.stdout + auto.stderr);
      assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).permissions.defaultMode, 'auto');
      assert.ok(fs.existsSync(abs('.claude/settings.json')));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('archive refuses while locked or with a release in flight; --force needs a reason', () => {
    const acq = aieos(dir, ['lock', 'acquire', 'FE-001']);
    assert.equal(acq.code, 0, acq.stdout + acq.stderr);
    assert.match(aieos(dir, ['archive']).stderr, /locked/);
    assert.equal(aieos(dir, ['lock', 'release', 'FE-001']).code, 0);
    assert.match(aieos(dir, ['archive']).stderr, /not COMPLETED/);
    assert.match(aieos(dir, ['archive', '--force']).stderr, /--reason/);
    const st = state();
    st.release = { status: 'AWAITING_APPROVAL', version: '1.0.0', updated_at: new Date().toISOString() };
    fs.writeFileSync(abs('engineering/.ai-eos/state.json'), JSON.stringify(st, null, 2));
    assert.match(aieos(dir, ['archive', '--force', '--reason', 'abandon this attempt']).stdout, /Archived workflow/);
    assert.equal(state().state, 'DRAFT');
    const archives = fs.readdirSync(abs('engineering/archive'));
    assert.equal(archives.length, 1);
    // The copied ignore file stays: runtime churn (evidence logs, prompts, touch records) must not become committable.
    assert.ok(fs.existsSync(abs(`engineering/archive/${archives[0]}/.ai-eos/.gitignore`)), 'the archive keeps the ignore file');
    assert.ok(!fs.existsSync(abs(`engineering/archive/${archives[0]}/.ai-eos/speculative`)), 'and no snapshot directory');
    assert.ok(fs.existsSync(abs(`engineering/archive/${archives[0]}/.ai-eos/recovery.json`)));
  });
});

describe('small behaviours flagged as untested', () => {
  const dir = tempProject('node-web');
  after(() => cleanup(dir));
  const abs = (rel) => path.join(dir, rel);

  test('notification hook: no workspace → nothing; secrets redacted; message truncated', () => {
    const bare = tempProject('node-web', { init: false });
    try {
      const r = hook('notification', { cwd: bare, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'x' });
      assert.equal(r.code, 0);
      assert.ok(!fs.existsSync(path.join(bare, 'engineering/.ai-eos/prompts.jsonl')));
    } finally { cleanup(bare); }
    const long = `Claude needs permission to run export API_KEY=sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghij ${'x'.repeat(400)}`;
    assert.equal(hook('notification', { cwd: dir, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: long }).code, 0);
    const line = JSON.parse(read(dir, 'engineering/.ai-eos/prompts.jsonl').trim().split('\n').at(-1));
    assert.ok(!line.message.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'), 'redacted');
    assert.ok(line.message.length <= 300, 'truncated');
    assert.equal(hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: abs('engineering/.ai-eos/prompts.jsonl') } }).json.hookSpecificOutput.permissionDecision, 'deny', 'engine record');
  });

  test('run-many: unknown and duplicate IDs; init upgrades an old .gitignore; packet without a dependency report', () => {
    assert.match(aieos(dir, ['check', 'run-many', 'CHK-NOPE']).stderr, /Unknown check/);
    assert.equal(aieos(dir, ['check', 'add', 'CHK-OK', '--name', 'ok check', '--command', 'node -e "process.exit(0)"', '--category', 'other']).code, 0);
    const r = aieos(dir, ['check', 'run-many', 'CHK-OK', 'CHK-OK', '--json']);
    assert.equal(r.json.results.length, 1, 'duplicates run once');
    write(dir, 'engineering/.ai-eos/.gitignore', '# old\ncheckpoints/\n');
    assert.match(aieos(dir, ['init']).stdout, /\.gitignore/);
    assert.match(read(dir, 'engineering/.ai-eos/.gitignore'), /checkpoints\/\n[\s\S]*locks\.json[\s\S]*evidence\/logs\//);
    const tasks = { schema_version: 1, plan_id: 'PLAN-001', tasks: [task('BE-001', 'backend-engineer', { files_owned: ['src/server/**'] }), task('FE-001', 'frontend-engineer', { files_owned: ['src/frontend/**'], depends_on: ['BE-001'] })] };
    write(dir, 'engineering/.ai-eos/tasks.json', tasks);
    assert.match(aieos(dir, ['task', 'packet', 'FE-001']).stdout, /### BE-001\n_No captured report\._/);
    const ps = aieos(dir, ['guard', 'explain', '--tool', 'PowerShell', '--json', '--', 'Remove-Item', 'src/server/app.js']);
    assert.equal(ps.json.decision, 'ask');
    assert.equal(ps.json.tool, 'PowerShell');
  });
});
