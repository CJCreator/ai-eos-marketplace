// Speed features end to end: parallel check runs, reuse of fresh PASS evidence (and every case where
// reuse must be refused), the timing report and permission-prompt logging.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { aieos, cleanup, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dir = tempProject('node-web');
after(() => cleanup(dir));
const evidenceCount = () => fs.readdirSync(path.join(dir, 'engineering/.ai-eos/evidence')).filter((f) => /^EV-\d+\.json$/.test(f)).length;

describe('speed features on node-web', () => {
  test('run-many runs checks in parallel, one evidence record each', () => {
    for (const [id, cmd, cat] of [['CHK-NODE-UNIT', 'npm test', 'unit'], ['CHK-NODE-LINT', 'npm run lint', 'lint'], ['CHK-NODE-BUILD', 'npm run build', 'build']]) {
      assert.equal(aieos(dir, ['check', 'add', id, '--name', id, '--command', cmd, '--category', cat, '--mandatory']).code, 0);
    }
    const r = aieos(dir, ['check', 'run-many', 'CHK-NODE-UNIT', 'CHK-NODE-LINT', 'CHK-NODE-BUILD', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.ok, true);
    assert.deepEqual(r.json.results.map((x) => x.verdict), ['PASS', 'PASS', 'PASS']);
    assert.equal(new Set(r.json.results.map((x) => x.evidence_id)).size, 3);
    assert.equal(evidenceCount(), 3);
  });

  test('--if-stale reuses a fresh PASS and records nothing new', () => {
    const r = aieos(dir, ['check', 'run-many', 'CHK-NODE-UNIT', 'CHK-NODE-LINT', '--if-stale', '--json']);
    assert.equal(r.code, 0);
    assert.ok(r.json.results.every((x) => x.reused && x.verdict === 'PASS'));
    assert.equal(evidenceCount(), 3);
  });

  test('a code change makes the PASS stale: --if-stale runs it again', () => {
    write(dir, 'src/server/app.js', `${read(dir, 'src/server/app.js')}\n// touched\n`);
    const r = aieos(dir, ['check', 'run', 'CHK-NODE-UNIT', '--if-stale', '--json']);
    assert.equal(r.code, 0);
    assert.notEqual(r.json.reused, true);
    assert.equal(evidenceCount(), 4);
  });

  test('no reuse when a task reported after the PASS, or the check has an open recovery item', () => {
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [{
      task_id: 'BE-001', requirement_ids: ['REQ-001'], title: 'x', description: 'Implement the thing.', agent: 'backend-engineer',
      priority: 'high', depends_on: [], files_owned: ['src/server/**'], acceptance_criteria: ['It works'],
      validation: [{ check_id: 'CHK-NODE-UNIT', name: 'unit', command: 'npm test', category: 'unit' }], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
    }] });
    // The report is captured 1 ms after the latest PASS started. 1.12.0 judges freshness by the task's last write, not
    // by when its report was captured: that write (recorded 1 ms after the PASS started) postdates the PASS, so it
    // cannot be reused; the re-run that follows starts later than the write, so it can.
    const latestUnit = fs.readdirSync(path.join(dir, 'engineering/.ai-eos/evidence')).filter((f) => /^EV-\d+\.json$/.test(f)).map((f) => readJson(dir, `engineering/.ai-eos/evidence/${f}`)).filter((e) => e.check_id === 'CHK-NODE-UNIT').at(-1);
    const state = readJson(dir, 'engineering/.ai-eos/state.json');
    const capturedAt = new Date(Date.parse(latestUnit.started_at) + 1).toISOString();
    state.tasks['BE-001'] = { state: 'REPORTED', updated_at: new Date().toISOString(), report_captured_at: capturedAt, history: [] };
    fs.writeFileSync(path.join(dir, 'engineering/.ai-eos/state.json'), JSON.stringify(state, null, 2));
    const touchedFile = path.join(dir, 'engineering/.ai-eos/touched.json');
    const touched = fs.existsSync(touchedFile) ? JSON.parse(fs.readFileSync(touchedFile, 'utf8')) : { entries: [] };
    touched.entries.push({ at: capturedAt, path: 'src/server/app.js', agent_type: 'backend-engineer', agent_id: null, task_id: 'BE-001', tool: 'Edit' });
    fs.writeFileSync(touchedFile, JSON.stringify(touched, null, 2));
    let r = aieos(dir, ['check', 'run', 'CHK-NODE-UNIT', '--if-stale', '--json']);
    assert.notEqual(r.json.reused, true, 'a write by the task after the PASS: must re-run');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-NODE-UNIT', '--if-stale', '--json']).json.reused, true, 'the re-run postdates the report: reusable');
    assert.notEqual(aieos(dir, ['check', 'run', 'CHK-NODE-LINT', '--if-stale', '--json']).json.reused, true, 'stale since app.js changed');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-NODE-LINT', '--if-stale', '--json']).json.reused, true, 'unrelated check: reused once fresh');

    write(dir, 'test/fail.test.js', "import { test } from 'node:test';\ntest('x', () => { throw new Error('boom'); });\n");
    r = aieos(dir, ['check', 'run', 'CHK-NODE-UNIT', '--json']);
    assert.equal(r.json.evidence.verdict, 'FAIL');
    assert.equal(aieos(dir, ['recovery', 'open', '--check', 'CHK-NODE-UNIT', '--category', 'test']).code, 0);
    fs.rmSync(path.join(dir, 'test/fail.test.js'));
    r = aieos(dir, ['check', 'run', 'CHK-NODE-UNIT', '--json']);
    assert.equal(r.json.evidence.verdict, 'PASS', 'the fix resolves the recovery item');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-NODE-UNIT', '--if-stale', '--json']).json.reused, true, 'resolved item: reuse allowed again');
  });

  test('permission prompts are logged and the timing report shows checks and prompts', () => {
    const n = hook('notification', { cwd: dir, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    assert.equal(n.code, 0, n.stderr);
    const r = aieos(dir, ['report', 'timing', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.prompts.count, 1);
    const unit = r.json.checks.find((c) => c.check_id === 'CHK-NODE-UNIT');
    assert.ok(unit.runs >= 3 && unit.fails >= 1, JSON.stringify(unit));
    assert.ok('DRAFT' in r.json.stages);
    const text = aieos(dir, ['report', 'timing']).stdout;
    assert.match(text, /Permission prompts: 1/);
    assert.match(text, /CHK-NODE-UNIT/);
  });
});
