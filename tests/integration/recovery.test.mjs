// Failure detection and recovery on the Python fixture (second technology stack):
// deliberate failing test -> recorded FAIL -> recovery with retry limit -> escalation ->
// human reopen -> correction -> resolution -> completion.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import { aieos, AIEOS, cleanup, decisionOf, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

let dir;
let py;
const BE = { agent_type: 'ai-eos:backend-engineer', agent_id: 'be-py-1' };
const setDiscount = (value) => write(dir, 'inventory/core.py', read(dir, 'inventory/core.py').replace(/BULK_DISCOUNT = Decimal\("[0-9.]+"\)/, `BULK_DISCOUNT = Decimal("${value}")`));
const state = () => readJson(dir, 'engineering/.ai-eos/state.json');
const recovery = () => readJson(dir, 'engineering/.ai-eos/recovery.json').items;
const run = () => aieos(dir, ['check', 'run', 'CHK-PY-UNIT', '--json']);

function dispatchAndReport(agentId) {
  const actor = { ...BE, agent_id: agentId };
  assert.equal(aieos(dir, ['lock', 'acquire', 'BE-001']).code, 0);
  assert.equal(decisionOf(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: `node "${AIEOS}" claim BE-001` }, ...actor })), 'allow');
  const body = {
    task_id: 'BE-001', agent: 'backend-engineer', status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: ['inventory/core.py'],
    files_created: [], files_modified: ['inventory/core.py'], implementation_summary: 'Adjusted the pricing rule.',
    tests_executed: [{ name: 'unittest', command: `${py} -m unittest`, result: 'passed' }], evidence: [], blockers: [], risks: [], handoff: '',
  };
  const r = hook('subagent-stop', { cwd: dir, stop_hook_active: false, ...actor, last_assistant_message: `\`\`\`json\n${JSON.stringify(body)}\n\`\`\`` });
  assert.match(r.json.systemMessage, /captured BE-001/);
}

before(() => {
  py = ['python3', 'python'].find((c) => spawnSync(c, ['--version'], { encoding: 'utf8' }).status === 0 && /Python 3/.test(spawnSync(c, ['--version'], { encoding: 'utf8' }).stdout));
  dir = tempProject('python-service');
  write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'] });
  write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Bulk pricing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1, plan_id: 'PLAN-001',
    tasks: [{
      task_id: 'BE-001', requirement_ids: ['REQ-001'], title: 'Bulk pricing rule', description: 'Keep the 10% bulk discount rule correct.',
      agent: 'backend-engineer', priority: 'high', depends_on: [], files_owned: ['inventory/**', 'tests/**'],
      acceptance_criteria: ['10+ units get 10% off'], expected_outputs: ['pricing code'], complexity: 'S', status: 'PENDING',
      validation: [{ check_id: 'CHK-PY-UNIT', name: 'python unit tests', command: `${py} -m unittest discover -s tests -t . -v`, category: 'unit' }],
    }],
  });
});
after(() => cleanup(dir));

describe('recovery engine on python-service', () => {
  test('plan without approval requirement goes straight to READY (configurable gate)', () => {
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'test']);
    const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(state().state, 'READY');
    dispatchAndReport('be-py-1');
    aieos(dir, ['state', 'set', 'INTEGRATING', '--reason', 'reported']);
    aieos(dir, ['state', 'set', 'VERIFYING', '--reason', 'verify']);
  });

  test('Scenario D: a deliberately failing test is detected and recorded accurately', () => {
    setDiscount('0.20');
    const r = run();
    assert.equal(r.code, 1);
    const e = r.json.evidence;
    assert.equal(e.verdict, 'FAIL');
    assert.equal(e.exit_code, 1);
    assert.match(e.failure_details, /test_bulk_discount_at_threshold|AssertionError|FAILED/);
    assert.match(read(dir, 'engineering/checks.md'), new RegExp(`${e.evidence_id}.*FAIL`));
  });

  test('an unrecorded failure blocks the session from ending silently', () => {
    const stop = hook('stop', { cwd: dir, stop_hook_active: false });
    assert.equal(stop.json.decision, 'block');
    assert.match(stop.json.reason, /CHK-PY-UNIT FAILED .* no recovery record/);
    assert.equal(hook('stop', { cwd: dir, stop_hook_active: true }).stdout, '', 'never loops');
  });

  test('recovery opens with diagnostics and refuses unchanged retries', () => {
    const open = aieos(dir, ['recovery', 'open', '--check', 'CHK-PY-UNIT', '--category', 'test', '--json']);
    assert.equal(open.code, 0, open.stderr);
    assert.equal(open.json.item.id, 'REC-001');
    assert.deepEqual(open.json.item.agents, ['backend-engineer']);
    assert.equal(state().state, 'RECOVERING');
    assert.equal(aieos(dir, ['recovery', 'note', 'REC-001', '--root-cause', 'Discount constant changed to 20%', '--correction', 'Restore 10%']).code, 0);
    const same = run();
    assert.equal(same.code, 1);
    assert.match(same.stdout + same.stderr, /no code change since/);
    assert.equal(recovery()[0].attempts.length, 0, 'refused retry is not counted');
  });

  test('three failed corrections escalate to BLOCKED; nothing auto-continues', () => {
    for (const [n, v] of [[1, '0.15'], [2, '0.12'], [3, '0.11']]) {
      setDiscount(v);
      const r = run();
      assert.equal(r.json.evidence.verdict, 'FAIL');
      assert.equal(r.json.recovery.attempts.length, n);
    }
    const item = recovery()[0];
    assert.equal(item.status, 'BLOCKED');
    assert.equal(state().state, 'BLOCKED');
    assert.equal(state().tasks['BE-001'].state, 'BLOCKED');
    assert.match(read(dir, 'engineering/recovery-log.md'), /BLOCKED — escalated to developer/);

    setDiscount('0.13');
    const fourth = run();
    assert.equal(fourth.json.recovery, null, 'a BLOCKED item takes no more attempts');
    assert.equal(recovery()[0].attempts.length, 3);
    assert.equal(aieos(dir, ['recovery', 'open', '--check', 'CHK-PY-UNIT']).code, 1, 'cannot reopen to dodge the limit');
    assert.equal(aieos(dir, ['state', 'set', 'RECOVERING', '--reason', 'retry']).code, 1, 'orchestrator cannot unblock');
    assert.equal(decisionOf(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: `node "${AIEOS}" human reopen REC-001 --reason x` } })), 'deny');
    const gate = aieos(dir, ['gate', '--json']);
    assert.equal(gate.code, 1);
    assert.match(gate.json.unmet.join('\n'), /REC-001 \(CHK-PY-UNIT\) is BLOCKED/);
  });

  test('Scenario E: after developer reopen, a real correction resolves the failure', () => {
    // Human-only actions exist only as developer-typed commands (UserPromptExpansion hook).
    assert.equal(aieos(dir, ['human', 'reopen', 'REC-001', '--reason', 'x']).code, 2, 'no CLI path for human actions');
    const typed = (args) => hook('prompt-expansion', { cwd: dir, expansion_type: 'slash_command', command_name: 'ai-eos:verify', command_args: args });
    assert.match(typed('reopen REC-001 no').json.systemMessage, /Usage/, 'a real reason is required');
    assert.match(typed('reopen REC-001 Investigated: constant must stay 0.10').json.systemMessage, /REC-001 reopened by AI-EOS Test/);
    assert.match(typed('unblock RECOVERING reopened REC-001 after investigation').json.systemMessage, /moved to RECOVERING/);
    setDiscount('0.10');
    const r = run();
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.recovery.status, 'RESOLVED');
    assert.equal(state().state, 'VERIFYING');
    assert.match(read(dir, 'engineering/recovery-log.md'), /REC-001 · RESOLVED/);
  });

  test('the blocked task is re-dispatched, re-verified, and the workflow completes', () => {
    assert.equal(aieos(dir, ['task', 'set', 'BE-001', 'READY', '--reason', 'REC-001 resolved']).code, 0);
    aieos(dir, ['state', 'set', 'IN_PROGRESS', '--reason', 're-dispatch BE-001']);
    dispatchAndReport('be-py-2');
    aieos(dir, ['state', 'set', 'INTEGRATING', '--reason', 'reported']);
    aieos(dir, ['state', 'set', 'VERIFYING', '--reason', 'verify']);
    assert.equal(run().code, 0);
    assert.equal(aieos(dir, ['task', 'done', 'BE-001']).code, 0);
    const done = aieos(dir, ['gate', '--complete', '--json']);
    assert.equal(done.code, 0, JSON.stringify(done.json));
    assert.equal(state().state, 'COMPLETED');
    const evidence = readJson(dir, 'engineering/.ai-eos/recovery.json').items[0].attempts.map((a) => a.verdict);
    assert.deepEqual(evidence, ['FAIL', 'FAIL', 'FAIL', 'PASS'], 'full history preserved');
  });
});

test('checks never run stale Python bytecode after a same-size, same-second edit', () => {
  const p = tempProject('python-service');
  try {
    assert.equal(aieos(p, ['check', 'add', 'CHK-PY-UNIT', '--name', 'unit', '--command', `${py} -m unittest discover -s tests -t .`, '--category', 'unit', '--mandatory']).code, 0);
    const file = `${p}/inventory/core.py`;
    // Compile the cache the way a developer's earlier test run would, then break the code without changing the
    // file size or its whole-second mtime: exactly the case where Python trusts __pycache__.
    assert.equal(spawnSync(py, ['-m', 'compileall', '-q', 'inventory'], { cwd: p }).status, 0);
    const { mtime } = fs.statSync(file);
    const source = read(p, 'inventory/core.py');
    write(p, 'inventory/core.py', source.replace('BULK_DISCOUNT = Decimal("0.10")', 'BULK_DISCOUNT = Decimal("0.20")'));
    assert.equal(read(p, 'inventory/core.py').length, source.length);
    fs.utimesSync(file, mtime, mtime);
    const r = aieos(p, ['check', 'run', 'CHK-PY-UNIT', '--json']);
    assert.equal(r.json.evidence.verdict, 'FAIL', 'the edited source is what runs');
  } finally {
    cleanup(p);
  }
});
