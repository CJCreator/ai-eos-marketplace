// Unattended use (auto mode) end to end: plan coverage without an approval requirement, the modified-script
// rule, the classifier option, plan-definition protection, dependency handoffs in packets, serial checks,
// stale locks, `guard explain`, and closing a finished workflow with `aieos archive`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { AIEOS, aieos, cleanup, decisionOf, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

const REQS = `\n## REQ-001 — Health endpoint\n\n| Field | Value |\n|---|---|\n| Type | functional |\n| Priority | high |\n| Status | approved |\n| Verification method | test |\n\n## REQ-002 — Status badge\n\n| Field | Value |\n|---|---|\n| Status | approved |\n`;
const unit = { check_id: 'CHK-NODE-UNIT', name: 'node unit tests', command: 'npm test', category: 'unit' };
const task = (id, agent, extra) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.', agent, priority: 'high',
  depends_on: [], acceptance_criteria: ['It works as specified'], validation: [unit], expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...extra,
});
const BE = { agent_type: 'ai-eos:backend-engineer', agent_id: 'be-1' };
const FE = { agent_type: 'ai-eos:frontend-engineer', agent_id: 'fe-1' };

describe('unattended workflow on node-web (approval not required)', () => {
  const dir = tempProject('node-web');
  after(() => cleanup(dir));
  const abs = (rel) => path.join(dir, rel);
  const bash = (command, actor = {}) => hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command }, ...actor });
  const writeGuard = (rel, actor = {}) => decisionOf(hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: abs(rel), content: '' }, ...actor }));
  const config = () => readJson(dir, 'engineering/ai-eos.config.json');
  const setConfig = (patch) => write(dir, 'engineering/ai-eos.config.json', { ...config(), ...patch });

  test('plan without an approval requirement goes READY and still covers its P2 files and deletions', () => {
    write(dir, 'engineering/requirements.md', read(dir, 'engineering/requirements.md') + REQS);
    setConfig({ require_plan_approval: false });
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
      task('BE-001', 'backend-engineer', { files_owned: ['src/server/**', 'package.json', 'test/api*.test.js'], files_deleted: ['src/server/legacy.js'], permission_level: 'P2' }),
      task('FE-001', 'frontend-engineer', { requirement_ids: ['REQ-002'], depends_on: ['BE-001'], files_owned: ['src/frontend/**', 'public/**', 'test/render*.test.js'] }),
    ] });
    aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
    const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').state, 'READY');
    assert.equal(aieos(dir, ['lock', 'acquire', 'BE-001']).code, 0);
    assert.equal(decisionOf(bash(`node "${AIEOS}" claim BE-001`, BE)), 'allow');
    assert.equal(writeGuard('src/server/app.js', BE), 'allow');
    assert.equal(writeGuard('package.json', BE), 'allow', 'P2 file the plan gives this task: no second prompt');
    assert.equal(decisionOf(bash('npm install zod', BE)), 'allow', 'planned dependency change');
    assert.equal(decisionOf(bash('rm src/server/legacy.js', BE)), 'allow', 'planned deletion');
    assert.equal(decisionOf(bash('rm src/server/store.js', BE)), 'ask', 'unplanned deletion');
    assert.equal(writeGuard('.github/workflows/ci.yml'), 'ask', 'P2 outside the plan still asks');
  });

  test('running a file modified during the workflow asks; validation commands and test runners do not', () => {
    write(dir, 'src/server/tool.js', 'process.stdout.write("hi\\n");\n');
    assert.equal(hook('post-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: abs('src/server/tool.js') }, ...BE }).code, 0);
    assert.equal(decisionOf(bash('node src/server/tool.js', BE)), 'ask');
    assert.equal(decisionOf(bash('node src/server/tool.js')), 'ask', 'the orchestrator too');
    assert.equal(decisionOf(bash('node --test src/server/tool.js', BE)), null, 'test runner: no ask, but not on the allowlist either (Claude Code permissions decide; registered checks run through `aieos check run`)');
    assert.equal(decisionOf(bash('node src/server/index.js', BE)), null, 'not modified in this workflow: no ask, no allow');
    assert.equal(decisionOf(bash('npm test', BE)), 'allow', 'validation command');
    const r = aieos(dir, ['guard', 'explain', '--agent', 'backend-engineer', '--task', 'BE-001', 'node', 'src/server/tool.js', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.decision, 'ask');
    assert.deepEqual(r.json.tags, ['script']);
    assert.match(r.json.actor, /bound to BE-001/);
  });

  test('the plan definition is protected while the plan runs; main-session source edits are off-plan', () => {
    assert.equal(writeGuard('engineering/.ai-eos/tasks.json'), 'ask');
    assert.equal(writeGuard('engineering/plan.md'), 'ask');
    assert.equal(writeGuard('engineering/notes/x.md'), 'allow');
    assert.equal(writeGuard('scripts/build.js'), 'ask', 'no task owns it');
    const r = aieos(dir, ['guard', 'explain', '--write', 'engineering/.ai-eos/tasks.json', '--json']);
    assert.equal(r.json.decision, 'ask');
    assert.equal(r.json.tag, 'replan');
  });

  test('guards.concerns = classifier leaves removal/off-plan/P2 concerns to the auto-mode classifier only', () => {
    setConfig({ guards: { ...config().guards, concerns: 'classifier' } });
    const auto = bash('rm src/server/store.js', { ...BE, permission_mode: 'auto' });
    assert.equal(auto.code, 0, auto.stderr);
    assert.equal(auto.json?.hookSpecificOutput?.permissionDecision, undefined, 'no decision: the classifier reviews it');
    assert.match(auto.json?.hookSpecificOutput?.additionalContext || '', /left to the auto-mode classifier/);
    assert.equal(decisionOf(bash('rm src/server/store.js', { ...BE, permission_mode: 'default' })), 'ask', 'other modes still ask');
    assert.equal(decisionOf(bash('node src/server/tool.js', { ...BE, permission_mode: 'auto' })), 'ask', 'modified scripts always ask');
    const w = hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: abs('engineering/.ai-eos/tasks.json') }, permission_mode: 'auto' });
    assert.equal(decisionOf(w), 'ask', 'plan definition always asks');
    const off = hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: abs('scripts/build.js') }, permission_mode: 'auto' });
    assert.equal(decisionOf(off), 'ask', 'edits are never deferred: auto mode would approve them without any review');
    setConfig({ guards: { ...config().guards, concerns: 'ask' } });
  });

  test('a dependent task receives its dependencies handoff in the packet', () => {
    const stop = hook('subagent-stop', { cwd: dir, ...BE, stop_hook_active: false, last_assistant_message: 'done\n```json\n' + JSON.stringify({
      task_id: 'BE-001', agent: 'backend-engineer', status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: ['src/server/app.js'],
      files_created: ['src/server/health.js'], files_modified: ['src/server/app.js'], implementation_summary: 'Added GET /api/health returning {status, version}.',
      tests_executed: [{ name: 'health', command: 'npm test', result: 'passed', output_excerpt: 'pass 7' }], tests_proposed: [], evidence: ['src/server/app.js:12'],
      blockers: [], risks: [], handoff: 'Call GET /api/health; it returns JSON {status:"ok", version}.',
    }) + '\n```' });
    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').tasks['BE-001'].state, 'REPORTED');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-NODE-UNIT']).code, 0);
    assert.equal(aieos(dir, ['task', 'done', 'BE-001']).code, 0);
    const packet = aieos(dir, ['task', 'packet', 'FE-001']).stdout;
    assert.match(packet, /### BE-001 \(backend-engineer, completed\)/);
    assert.match(packet, /Handoff: Call GET \/api\/health/);
    assert.match(packet, /src\/server\/health\.js \(new\)/);
  });

  test('serial checks run alone after the parallel batch', () => {
    assert.equal(aieos(dir, ['check', 'add', 'CHK-BUILD-A', '--name', 'build a', '--command', 'npm run build', '--category', 'build', '--mandatory', '--serial']).code, 0);
    assert.equal(config().checks.find((c) => c.check_id === 'CHK-BUILD-A').serial, true);
    assert.equal(aieos(dir, ['check', 'add', 'CHK-LINT-A', '--name', 'lint a', '--command', 'npm run lint', '--category', 'lint']).code, 0);
    const r = aieos(dir, ['check', 'run-many', 'CHK-BUILD-A', 'CHK-NODE-UNIT', 'CHK-LINT-A', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const ev = Object.fromEntries(r.json.results.map((x) => [x.check_id, readJson(dir, `engineering/.ai-eos/evidence/${x.evidence_id}.json`)]));
    for (const id of ['CHK-NODE-UNIT', 'CHK-LINT-A']) assert.ok(ev['CHK-BUILD-A'].started_at >= ev[id].finished_at, `${id} finished before the serial build started`);
  });

  test('a lock whose agent went silent is reported stale and can be released', () => {
    assert.equal(aieos(dir, ['lock', 'acquire', 'FE-001']).code, 0);
    const locks = readJson(dir, 'engineering/.ai-eos/locks.json');
    locks.locks[0].acquired_at = new Date(Date.now() - 2 * 3600e3).toISOString();
    locks.locks[0].agent_id = 'fe-dead';
    fs.writeFileSync(abs('engineering/.ai-eos/locks.json'), JSON.stringify(locks));
    const list = aieos(dir, ['lock', 'list', '--json']);
    assert.deepEqual(list.json.stale, ['FE-001']);
    assert.match(aieos(dir, ['state', 'get']).stdout + read(dir, 'engineering/progress.md'), /STALE/);
    assert.equal(aieos(dir, ['lock', 'release', '--stale', '--json']).json.released[0], 'FE-001');
    assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').tasks['FE-001'].state, 'READY');
    // a fresh lock is not stale
    assert.equal(aieos(dir, ['lock', 'acquire', 'FE-001']).code, 0);
    assert.deepEqual(aieos(dir, ['lock', 'list', '--json']).json.stale, []);
    aieos(dir, ['lock', 'release', 'FE-001']);
  });

  test('archive closes the finished workflow, marks its requirements implemented and resets the workspace', () => {
    assert.equal(aieos(dir, ['archive']).code, 1, 'not COMPLETED and no --force');
    const st = readJson(dir, 'engineering/.ai-eos/state.json');
    st.state = 'COMPLETED';
    st.tasks['FE-001'] = { state: 'VERIFIED', updated_at: new Date().toISOString(), history: [] };
    fs.writeFileSync(abs('engineering/.ai-eos/state.json'), JSON.stringify(st, null, 2));
    write(dir, 'engineering/notes/be-001.md', 'scratch notes from the agent');
    // The state was set to COMPLETED by hand: the gate (re-run by archive) does not pass, so this archives with --force.
    const r = aieos(dir, ['archive', '--force', '--reason', 'test fabricates the COMPLETED state', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(fs.existsSync(abs(`${r.json.archive_dir}/notes/be-001.md`)), 'agent notes archived');
    assert.ok(!fs.existsSync(abs('engineering/notes/be-001.md')), 'and removed from the live workspace');
    assert.deepEqual(r.json.implemented.sort(), ['REQ-001', 'REQ-002']);
    assert.ok(fs.existsSync(abs(`${r.json.archive_dir}/.ai-eos/reports/BE-001.json`)), 'reports archived');
    assert.ok(fs.existsSync(abs(`${r.json.archive_dir}/plan.md`)));
    assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').state, 'DRAFT');
    assert.ok(!fs.existsSync(abs('engineering/.ai-eos/tasks.json')));
    assert.ok(!fs.existsSync(abs('engineering/.ai-eos/reports/BE-001.json')));
    assert.match(read(dir, 'engineering/requirements.md'), /## REQ-001[\s\S]*?\| Status \| implemented \|/);
    assert.ok(config().checks.some((c) => c.check_id === 'CHK-BUILD-A'), 'project checks kept');
    assert.deepEqual(aieos(dir, ['trace', '--json']).json.verdicts, { 'REQ-001': 'IMPLEMENTED', 'REQ-002': 'IMPLEMENTED' }, 'closed requirements need no new task');
    assert.equal(writeGuard('scripts/build.js'), null, 'no plan running: ordinary edits again (no ask; the hook allows only in-plan writes)');
  });
});
