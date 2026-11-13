// Unit tests: the limits of an automatic re-plan (lib/replanscope.mjs, MAX_AUTO_REPLANS_PER_WORKFLOW). The workflow stays
// RECOVERING; the re-submitted plan may change only the replanned task and tasks split out of it, else it is parked.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { approveAutopilot, autoReplanAllowed, MAX_AUTO_REPLANS_PER_WORKFLOW } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { captureReplanScope, replanScopeViolations } from '../../plugins/ai-eos/scripts/lib/replanscope.mjs';
import { grantReplanAllowance } from '../../plugins/ai-eos/scripts/lib/guardctx.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const WS = 'engineering/.ai-eos';
const dirs = [];
after(() => dirs.forEach(cleanup));

const task = (id, files, extra = {}) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: id, description: 'Implement the endpoint as specified.', agent: 'backend-engineer',
  priority: 'high', depends_on: [], files_owned: files, acceptance_criteria: ['It works'],
  validation: [{ check_id: 'CHK-UNIT', name: 'unit', command: 'npm test', category: 'unit' }], expected_outputs: ['code'], complexity: 'S', status: 'PENDING', ...extra,
});
const writePlan = (dir, tasks) => write(dir, `${WS}/tasks.json`, { schema_version: 1, plan_id: 'PLAN-001', tasks });

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  writePlan(dir, [task('BE-001', ['src/a/**']), task('BE-002', ['src/b/**'])]);
  return dir;
}
const allowance = (dir) => ({ task_id: 'BE-001', scope: captureReplanScope(dir, 'BE-001') });

describe('re-plan scope', () => {
  test('a split of the replanned task is inside the limits', () => {
    const dir = project();
    const a = allowance(dir);
    writePlan(dir, [task('BE-001', ['src/a/x/**'], { title: 'narrowed' }), task('BE-003', ['src/a/y/**']), task('BE-002', ['src/b/**'])]);
    assert.deepEqual(replanScopeViolations(dir, a), []);
  });

  test('changing or removing another task is outside the limits', () => {
    const dir = project();
    const a = allowance(dir);
    writePlan(dir, [task('BE-001', ['src/a/**']), task('BE-002', ['src/b/**'], { title: 'changed' })]);
    assert.match(replanScopeViolations(dir, a).join('\n'), /changed BE-002/);
    writePlan(dir, [task('BE-001', ['src/a/**'])]);
    assert.match(replanScopeViolations(dir, a).join('\n'), /removed BE-002/);
  });

  test('a new task owning files outside the original task is outside the limits', () => {
    const dir = project();
    const a = allowance(dir);
    writePlan(dir, [task('BE-001', ['src/a/**']), task('BE-002', ['src/b/**']), task('BE-009', ['src/other/**'])]);
    assert.match(replanScopeViolations(dir, a).join('\n'), /added BE-009 owning files outside/);
  });

  test('a higher permission level is outside the limits', () => {
    const dir = project();
    const a = allowance(dir);
    writePlan(dir, [task('BE-001', ['src/a/**'], { permission_level: 'P2' }), task('BE-002', ['src/b/**'])]);
    assert.match(replanScopeViolations(dir, a).join('\n'), /raised its permission level/);
  });

  test('an allowance without a recorded scope has no scope limits', () => {
    const dir = project();
    assert.deepEqual(replanScopeViolations(dir, { task_id: 'BE-001' }), []);
  });
});

describe('re-plan cap per workflow', () => {
  test('after the workflow cap no automatic re-plan is allowed, whatever the per-task budget', () => {
    const dir = project();
    assert.equal(aieos(dir, ['autopilot', 'propose', '--json']).code, 0);
    assert.equal(approveAutopilot(dir, { source: 'UserPromptExpansion', sessionId: 's1' }).ok, true);
    assert.equal(autoReplanAllowed(dir, 'BE-001').allowed, true);
    const replans = Array.from({ length: MAX_AUTO_REPLANS_PER_WORKFLOW }, (_, i) => ({ task_id: `BE-00${i + 5}`, at: '2026-03-01T10:00:00.000Z', reason: 'x', recovery_ids: [], actor: 'autopilot' }));
    write(dir, `${WS}/recovery.json`, { items: [], replans });
    const r = autoReplanAllowed(dir, 'BE-001');
    assert.equal(r.allowed, false);
    assert.match(r.reason, /automatic re-plans/);
  });
});

describe('plan check --submit after an automatic re-plan', () => {
  const setup = () => {
    const dir = project();
    assert.equal(aieos(dir, ['autopilot', 'propose', '--json']).code, 0);
    assert.equal(approveAutopilot(dir, { source: 'UserPromptExpansion', sessionId: 's1' }).ok, true);
    write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Health\n| Field | Value |\n|---|---|\n| Status | approved |\n');
    const st = readJson(dir, `${WS}/state.json`);
    st.state = 'RECOVERING';
    write(dir, `${WS}/state.json`, st);
    grantReplanAllowance(dir, { taskId: 'BE-001', reason: 'split the failing task', scope: captureReplanScope(dir, 'BE-001') });
    return dir;
  };

  test('inside the limits it is auto-approved; outside them it is parked for the developer', () => {
    const ok = setup();
    writePlan(ok, [task('BE-001', ['src/a/x/**']), task('BE-003', ['src/a/y/**']), task('BE-002', ['src/b/**'])]);
    const r = aieos(ok, ['plan', 'check', '--submit', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.json.next, /^READY: auto-approved/);

    const bad = setup();
    writePlan(bad, [task('BE-001', ['src/a/**']), task('BE-002', ['src/b/**'], { title: 'changed' })]);
    const p = aieos(bad, ['plan', 'check', '--submit', '--json']);
    assert.equal(p.code, 0, p.stdout + p.stderr);
    assert.match(p.json.next, /^AWAITING_APPROVAL: parked as/);
    assert.match(p.json.autopilot.reasons.join('\n'), /changed BE-002/);
  });
});
