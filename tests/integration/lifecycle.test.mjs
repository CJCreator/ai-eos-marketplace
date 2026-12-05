// Full deterministic lifecycle on the Node.js fixture, driving the real CLI and hook scripts:
// requirements -> plan -> human approval gate -> parallel claimed tasks with ownership ->
// report capture -> real quality gates -> completion -> release gating -> invalidation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { recordHumanWaiver } from '../../plugins/ai-eos/scripts/lib/checks.mjs';
import { recordIntegrationBase } from '../../plugins/ai-eos/scripts/lib/integration.mjs';
import { validate, loadSchema } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
// "The real CLI and hook scripts": every call in this file is a real child process, not the in-process runner.
import { aieosSpawn as aieos, AIEOS, cleanup, decisionOf, hookSpawn as hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

let dir;
const abs = (rel) => path.join(dir, rel);
const as = (agentType, agentId) => ({ agent_type: agentType, agent_id: agentId });
const BE = as('ai-eos:backend-engineer', 'be-agent-1');
const FE = as('ai-eos:frontend-engineer', 'fe-agent-1');

function bash(command, actor = {}) {
  return hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command }, ...actor });
}
function writeGuard(rel, actor = {}) {
  return decisionOf(hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: abs(rel), content: '' }, ...actor }));
}
function postWrite(rel, actor = {}) {
  return hook('post-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: abs(rel) }, ...actor });
}
function state() {
  return readJson(dir, 'engineering/.ai-eos/state.json');
}
function report(taskId, agent, files, extra = {}) {
  return {
    task_id: taskId, agent, status: 'completed', requirements_addressed: [taskId === 'BE-001' ? 'REQ-001' : 'REQ-002'],
    files_inspected: [], files_created: files.created || [], files_modified: files.modified || [],
    implementation_summary: `Implemented ${taskId} within its ownership.`, tests_executed: [{ name: 'unit', command: 'npm test', result: 'passed' }],
    evidence: ['npm test'], blockers: [], risks: [], handoff: 'none', ...extra,
  };
}
function subagentStop(actor, body) {
  return hook('subagent-stop', {
    cwd: dir, hook_event_name: 'SubagentStop', stop_hook_active: false, ...actor,
    last_assistant_message: `Work complete.\n\n\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\``,
  });
}

before(() => {
  dir = tempProject('node-web');
  write(dir, 'engineering/requirements.md', `${read(dir, 'engineering/requirements.md')}
## REQ-001 — Health endpoint

| Field | Value |
|---|---|
| Type | functional |
| Priority | high |
| Status | approved |
| Verification method | test |

**Acceptance criteria:**
- AC-1: GET /api/health returns 200 and { status: "ok", version }.

## REQ-002 — Status badge

| Field | Value |
|---|---|
| Type | functional |
| Priority | medium |
| Status | approved |
| Verification method | test |
`);
  const unit = { check_id: 'CHK-NODE-UNIT', name: 'node unit tests', command: 'npm test', category: 'unit' };
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1,
    plan_id: 'PLAN-001',
    tasks: [
      {
        task_id: 'BE-001', requirement_ids: ['REQ-001'], title: 'Add GET /api/health', description: 'Add a health endpoint returning status and version.',
        agent: 'backend-engineer', priority: 'high', depends_on: [], files_owned: ['src/server/**', 'test/api*.test.js'], files_deleted: ['src/server/legacy.js'],
        acceptance_criteria: ['GET /api/health returns 200 with status ok and the package version'], validation: [unit],
        expected_outputs: ['route', 'unit test'], complexity: 'S', status: 'PENDING',
      },
      {
        task_id: 'FE-001', requirement_ids: ['REQ-002'], title: 'Add status badge', description: 'Render an accessible service status badge.',
        agent: 'frontend-engineer', priority: 'medium', depends_on: [], files_owned: ['src/frontend/**', 'public/**', 'test/render*.test.js'],
        acceptance_criteria: ['Badge reads Service: ok or Service: unavailable with role=status'], validation: [unit],
        expected_outputs: ['badge renderer', 'unit test'], complexity: 'S', status: 'PENDING',
      },
    ],
  });
  // The integration baseline (`lock acquire` records it too, idempotently) needs a commit to diff against.
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['commit', '-q', '-m', 'baseline', '--no-gpg-sign'], { cwd: dir });
  recordIntegrationBase(dir);
});
after(() => cleanup(dir));

describe('AI-EOS lifecycle on node-web', () => {
  test('analysis -> planning -> plan submitted for approval', () => {
    assert.equal(aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'start']).code, 0);
    assert.equal(aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'analysis done']).code, 0);
    assert.equal(aieos(dir, ['check', 'add', 'CHK-NODE-LINT', '--name', 'lint', '--command', 'npm run lint', '--category', 'lint', '--mandatory']).code, 0);
    assert.equal(aieos(dir, ['check', 'add', 'CHK-NODE-BUILD', '--name', 'build', '--command', 'npm run build', '--category', 'build', '--mandatory']).code, 0);
    const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.waves, [['BE-001', 'FE-001']], 'independent tasks share a wave');
    assert.equal(state().state, 'AWAITING_APPROVAL');
    assert.match(read(dir, 'engineering/plan.md'), /NOT APPROVED/);
  });

  test('implementation is impossible before the human approves', () => {
    assert.equal(writeGuard('src/server/app.js'), 'deny', 'main session source edits paused');
    assert.equal(writeGuard('src/server/app.js', BE), 'deny', 'agents blocked without approval');
    assert.equal(aieos(dir, ['lock', 'acquire', 'BE-001']).code, 1);
    assert.equal(decisionOf(bash(`node "${AIEOS}" human approve plan`)), 'deny', 'model cannot run human-only approval');
    assert.equal(aieos(dir, ['state', 'set', 'READY', '--reason', 'self-approve']).code, 1, 'orchestrator cannot self-approve');
  });

  test('typed /ai-eos:decide approve plan records a hash-bound approval', () => {
    const r = hook('prompt-expansion', {
      cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command',
      command_name: 'ai-eos:decide', command_args: 'approve plan', command_source: 'plugin', session_id: 's-1',
    });
    assert.match(r.json.systemMessage, /plan approved: APR-001/);
    const approvals = readJson(dir, 'engineering/.ai-eos/approvals.json');
    assert.deepEqual(validate(loadSchema('approval'), approvals), []);
    assert.equal(approvals.approvals[0].source, 'UserPromptExpansion');
    assert.equal(approvals.approvals[0].approver, 'AI-EOS Test');
    assert.equal(state().state, 'READY');
    assert.equal(writeGuard('engineering/.ai-eos/approvals.json'), 'deny', 'approval record is write-protected');
  });

  test('independent tasks are locked in parallel and claimed by their own agents', () => {
    const ready = aieos(dir, ['tasks', 'ready', '--json']).json;
    assert.deepEqual(Object.fromEntries(Object.entries(ready.models).map(([k, v]) => [k, v.model])), { 'BE-001': 'sonnet', 'FE-001': 'sonnet' }, 'complexity S routes to sonnet');
    assert.equal(aieos(dir, ['task', 'packet', 'BE-001', '--json']).json.model, 'sonnet');
    assert.equal(aieos(dir, ['lock', 'acquire', 'BE-001']).code, 0);
    assert.equal(aieos(dir, ['lock', 'acquire', 'FE-001']).code, 0);
    assert.equal(aieos(dir, ['lock', 'acquire', 'BE-001']).code, 1, 'no double lock');
    assert.equal(state().state, 'IN_PROGRESS');
    assert.equal(decisionOf(bash(`node "${AIEOS}" claim BE-001`, FE)), 'deny', 'wrong agent type cannot claim');
    assert.equal(decisionOf(bash(`node "${AIEOS}" claim BE-001`, BE)), 'allow');
    assert.equal(decisionOf(bash(`node "${AIEOS}" claim FE-001`, FE)), 'allow');
    assert.equal(decisionOf(bash(`node "${AIEOS}" claim FE-001`, as('ai-eos:frontend-engineer', 'fe-agent-2'))), 'deny', 'one instance per task');
    assert.equal(aieos(dir, ['claim', 'BE-001']).code, 0);
  });

  test('file ownership prevents uncontrolled concurrent edits', () => {
    assert.equal(writeGuard('src/server/app.js', BE), 'allow', 'in-plan edit: auto_allow');
    assert.equal(writeGuard('test/api-health.test.js', BE), 'allow');
    assert.equal(writeGuard('src/frontend/render.js', BE), 'deny', 'backend cannot touch frontend files');
    assert.equal(writeGuard('public/index.html', FE), 'allow');
    assert.equal(writeGuard('src/server/app.js', FE), 'deny');
    assert.equal(writeGuard('src/server/app.js'), 'deny', 'main session cannot edit a file a running agent owns');
    assert.equal(writeGuard('src/server/app.js', as('general-purpose', 'gp-1')), 'deny', 'non-AI-EOS subagents blocked too');
    assert.equal(writeGuard('package.json', BE), 'deny', 'outside ownership even if P2');
  });

  test('auto_allow during the run: in-plan work flows, deletions and off-plan changes ask', () => {
    assert.equal(writeGuard('scripts/build.js'), 'ask', 'main session edit outside every task: off-plan');
    assert.equal(writeGuard('engineering/notes/run.md'), 'allow');
    assert.equal(decisionOf(bash(`node "${AIEOS}" check run CHK-NODE-UNIT`)), 'allow', 'planned check runs without a prompt');
    assert.equal(decisionOf(bash(`node "${AIEOS}" tasks ready --json | head -40`)), 'allow');
    assert.equal(decisionOf(bash('npm test', BE)), 'allow');
    assert.equal(decisionOf(bash('git diff --stat', FE)), 'allow');
    assert.equal(decisionOf(bash('rm src/server/store.js', BE)), 'ask', 'deleting a file the plan does not list asks');
    assert.equal(decisionOf(bash('rm src/server/legacy.js', BE)), 'allow', 'deletion listed in files_deleted of the approved plan');
    assert.equal(decisionOf(bash('rm src/server/legacy.js', FE)), 'deny', 'outside FE-001 ownership');
    assert.equal(decisionOf(bash('npm install zod', BE)), 'ask', 'BE-001 does not own package.json: unplanned dependency');
    assert.equal(decisionOf(bash('echo x > src/frontend/x.js', BE)), 'deny', 'shell writes respect ownership');
  });

  test('agents implement, post-write tracks changes, reports are validated and captured', () => {
    const app = read(dir, 'src/server/app.js').replace(
      "      if (req.method === 'GET' && url.pathname === '/api/items') {",
      "      if (req.method === 'GET' && url.pathname === '/api/health') {\n        return send(res, 200, { status: 'ok', version: '0.3.0' });\n      }\n      if (req.method === 'GET' && url.pathname === '/api/items') {",
    );
    write(dir, 'src/server/app.js', app);
    write(dir, 'test/api-health.test.js', `import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createApp } from '../src/server/app.js';

test('GET /api/health reports ok', async () => {
  const server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  const res = await fetch(\`http://127.0.0.1:\${server.address().port}/api/health\`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'ok');
  await new Promise((r) => server.close(r));
});
`);
    write(dir, 'src/frontend/badge.js', "export function renderBadge(ok) {\n  return `<span role=\"status\">Service: ${ok ? 'ok' : 'unavailable'}</span>`;\n}\n");
    write(dir, 'test/render-badge.test.js', "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { renderBadge } from '../src/frontend/badge.js';\n\ntest('badge is accessible', () => {\n  assert.match(renderBadge(true), /role=\"status\">Service: ok/);\n  assert.match(renderBadge(false), /unavailable/);\n});\n");
    for (const f of ['src/server/app.js', 'test/api-health.test.js']) assert.equal(postWrite(f, BE).code, 0);
    for (const f of ['src/frontend/badge.js', 'test/render-badge.test.js']) assert.equal(postWrite(f, FE).code, 0);

    const invalid = subagentStop(BE, { task_id: 'BE-001', agent: 'backend-engineer', status: 'done' });
    assert.equal(invalid.json.decision, 'block', 'invalid report sends the agent back');
    const mislabeled = subagentStop(BE, report('BE-001', 'frontend-engineer', {}));
    assert.equal(mislabeled.json.decision, 'block', 'report agent must match agent_type');

    const be = subagentStop(BE, report('BE-001', 'backend-engineer', { modified: ['src/server/app.js'], created: ['test/api-health.test.js'] }));
    assert.match(be.json.systemMessage, /captured BE-001 report .*IN_PROGRESS -> REPORTED/);
    const fe = subagentStop(FE, report('FE-001', 'frontend-engineer', { created: ['src/frontend/badge.js', 'test/render-badge.test.js'] }));
    assert.match(fe.json.systemMessage, /FE-001 report/);
    assert.equal(readJson(dir, 'engineering/.ai-eos/locks.json').locks.length, 0, 'locks released on report');
    assert.equal(state().tasks['BE-001'].state, 'REPORTED');
  });

  test('a reported task is not verified without fresh passing evidence', () => {
    const r = aieos(dir, ['task', 'done', 'BE-001']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /has not been run/);
  });

  test('quality gates execute real commands and record evidence', () => {
    const r = aieos(dir, ['check', 'run', 'CHK-NODE-UNIT', '--json']);
    assert.equal(r.code, 0, r.stdout);
    const ev = r.json.evidence;
    assert.equal(ev.verdict, 'PASS');
    assert.equal(ev.exit_code, 0);
    assert.match(ev.actual_result, /pass 9/);
    assert.deepEqual(validate(loadSchema('evidence'), readJson(dir, `engineering/.ai-eos/evidence/${ev.evidence_id}.json`)), []);
    const log = fs.readFileSync(abs(ev.log_path));
    assert.equal(require_sha(log), ev.log_sha256, 'log hash binds the evidence');
    assert.match(read(dir, 'engineering/checks.md'), new RegExp(`${ev.evidence_id}.*REQ-001, REQ-002.*npm test.*PASS`));
    assert.equal(aieos(dir, ['check', 'record', 'CHK-NODE-UNIT', '--verdict', 'PASS', '--reason', 'trust me']).code, 2, 'PASS cannot be recorded by hand');
    assert.equal(writeGuard(`engineering/.ai-eos/evidence/${ev.evidence_id}.json`), 'deny');
    assert.equal(decisionOf(bash(`sed -i s/FAIL/PASS/ engineering/checks.md`)), 'deny');
  });

  test('tasks verify with evidence; integration check finds no violations', () => {
    assert.equal(aieos(dir, ['task', 'done', 'BE-001']).code, 0);
    assert.equal(aieos(dir, ['task', 'done', 'FE-001']).code, 0);
    const r = aieos(dir, ['integrate', 'check', '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.violations, []);
    assert.deepEqual(r.json.conflicts, []);
    assert.equal(r.json.applicable, true, 'a git project with a commit is integration-checked');
    assert.deepEqual(r.json.unreported, [], 'every changed file is in a report or hook record');
    assert.equal(aieos(dir, ['state', 'set', 'INTEGRATING', '--reason', 'all tasks reported']).code, 0);
    assert.equal(aieos(dir, ['state', 'set', 'VERIFYING', '--reason', 'integration ok']).code, 0);
  });

  test('mandatory gates block completion until every category has evidence', () => {
    const first = aieos(dir, ['gate', '--complete', '--json']);
    assert.equal(first.code, 1);
    const unmet = first.json.unmet.join('\n');
    assert.match(unmet, /CHK-NODE-LINT .* never run/);
    assert.match(unmet, /CHK-NODE-BUILD .* never run/);
    assert.match(unmet, /category "typecheck"/);
    assert.equal(hook('stop', { cwd: dir, stop_hook_active: false }).stdout, '', 'nothing hidden yet');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-NODE-LINT']).code, 0);
    assert.equal(aieos(dir, ['check', 'run', 'CHK-NODE-BUILD']).code, 0);
    // The model cannot waive a mandatory category; only the developer's /ai-eos:decide waive can.
    const refused = aieos(dir, ['check', 'record', 'CHK-NODE-TYPECHECK', '--verdict', 'NOT APPLICABLE', '--category', 'typecheck', '--reason', 'Plain JavaScript; no type checker configured']);
    assert.equal(refused.code, 1);
    assert.match(refused.stdout + refused.stderr, /\/ai-eos:decide waive typecheck/);
    recordHumanWaiver(dir, 'typecheck', 'Plain JavaScript; no type checker configured', { approver: 'developer' });
    // commit_on_ship: the shipped work is committed before the final gate; integration still passes (content-based).
    spawnSync('git', ['add', '-A'], { cwd: dir });
    spawnSync('git', ['commit', '-q', '-m', 'ship', '--no-gpg-sign'], { cwd: dir });
    const done = aieos(dir, ['gate', '--complete', '--json']);
    assert.equal(done.code, 0, done.stdout);
    assert.equal(state().state, 'COMPLETED');
  });

  test('traceability maps every requirement to tasks, agents, files, checks and evidence', () => {
    const r = aieos(dir, ['trace', '--json']);
    assert.deepEqual(r.json.verdicts, { 'REQ-001': 'VERIFIED', 'REQ-002': 'VERIFIED' });
    const row = r.json.rows.find((x) => x.task === 'BE-001');
    assert.equal(row.agent, 'backend-engineer');
    assert.ok(row.files.includes('src/server/app.js'));
    assert.ok(row.evidence.some((e) => /^EV-\d{4}:PASS$/.test(e)));
    assert.equal(aieos(dir, ['completion-report']).code, 0);
    assert.match(read(dir, 'engineering/progress.md'), /Overall: COMPLETED/);
  });

  test('release requires explicit human approval; deploys stay gated', () => {
    assert.equal(decisionOf(bash('vercel --prod')), 'deny');
    assert.equal(decisionOf(bash('npm publish')), 'deny');
    const prep = aieos(dir, ['release', 'prepare', '--version', '0.4.0']);
    assert.equal(prep.code, 0, prep.stderr);
    assert.equal(aieos(dir, ['release', 'mark-deployed']).code, 1, 'cannot record a deploy without approval');
    assert.equal(decisionOf(bash('vercel --prod')), 'deny', 'still denied while awaiting approval');
    const r = hook('prompt-expansion', { cwd: dir, expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: 'approve release' });
    assert.match(r.json.systemMessage, /release approved: APR-002/);
    assert.equal(decisionOf(bash('vercel --prod')), 'ask', 'approved: a human still confirms the exact command');
    assert.equal(aieos(dir, ['release', 'mark-deployed']).code, 0);
  });

  test('changing approved artifacts invalidates approvals; stale evidence reopens the gate', () => {
    write(dir, 'src/server/app.js', `${read(dir, 'src/server/app.js')}\n// late change\n`);
    const gate = aieos(dir, ['gate', '--json']);
    assert.equal(gate.code, 1);
    assert.match(gate.json.unmet.join('\n'), /stale/);
    const stop = hook('stop', { cwd: dir, stop_hook_active: false });
    assert.equal(stop.json.decision, 'block', 'COMPLETED with failing gates is not allowed to end silently');

    const tasks = readJson(dir, 'engineering/.ai-eos/tasks.json');
    tasks.tasks[0].description += ' Also log requests.';
    write(dir, 'engineering/.ai-eos/tasks.json', tasks);
    const status = aieos(dir, ['approval', 'status', 'plan', '--json']);
    assert.equal(status.json.statuses[0].valid, false);
    assert.equal(state().state, 'AWAITING_APPROVAL');
  });
});

import crypto from 'node:crypto';
function require_sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
