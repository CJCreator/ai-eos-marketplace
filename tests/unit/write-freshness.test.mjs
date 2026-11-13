// Write-time freshness (1.12.0): a PASS counts for a task when it started after the task's last write, not after its
// report was captured. lastWriteAt is the rule; `task done` and the reuse of a PASS (`check run --if-stale`) apply it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { lastWriteAt, lastWriteInfo, MAX_ENTRIES } from '../../plugins/ai-eos/scripts/lib/touched.mjs';
import { aieos, cleanup, readJson, tempDir, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

describe('lastWriteAt: the latest write of a task', () => {
  const root = tempDir('aieos-lastwrite-');
  dirs.push(root);
  const setMtime = (rel, iso) => {
    const file = write(root, rel, 'x\n');
    fs.utimesSync(file, new Date(iso), new Date(iso));
  };
  const none = { entries: [], state: { tasks: {} }, report: null };

  test('the latest touched entry of the task, by task id or by its agent id', () => {
    const entries = [
      { at: '2026-01-02T00:00:00.000Z', path: 'x/a.js', task_id: 'T-1', agent_id: null },
      { at: '2026-01-05T00:00:00.000Z', path: 'x/b.js', task_id: null, agent_id: 'AG-1' },
      { at: '2026-01-09T00:00:00.000Z', path: 'x/c.js', task_id: 'T-2', agent_id: 'AG-2' },
    ];
    const report = { _captured: { agent_id: 'AG-1', at: '2026-01-01T00:00:00.000Z' } };
    assert.equal(lastWriteAt(root, 'T-1', [], { entries, state: { tasks: {} }, report }), '2026-01-05T00:00:00.000Z');
  });

  test('a touched entry for one of the files counts whichever task wrote it', () => {
    const entries = [{ at: '2026-01-07T00:00:00.000Z', path: 'src/a.js', task_id: 'T-2', agent_id: null }];
    assert.equal(lastWriteAt(root, 'T-1', ['src/a.js'], { ...none, entries }), '2026-01-07T00:00:00.000Z');
    assert.equal(lastWriteAt(root, 'T-1', ['src/other.js'], { ...none, entries }), null, 'nothing known: no capture time either');
  });

  test('the mtime of a file that exists', () => {
    setMtime('f/mtime.js', '2026-01-03T00:00:00.000Z');
    assert.equal(lastWriteAt(root, 'T-1', ['f/mtime.js'], none), '2026-01-03T00:00:00.000Z');
  });

  test('the latest IN_PROGRESS transition of the task', () => {
    const state = { tasks: { 'T-1': { state: 'REPORTED', history: [
      { at: '2026-01-02T00:00:00.000Z', from: 'PENDING', to: 'IN_PROGRESS' },
      { at: '2026-01-04T00:00:00.000Z', from: 'IN_PROGRESS', to: 'REPORTED' },
      { at: '2026-01-06T00:00:00.000Z', from: 'REPORTED', to: 'IN_PROGRESS' },
    ] } } };
    assert.equal(lastWriteAt(root, 'T-1', [], { entries: [], state, report: null }), '2026-01-06T00:00:00.000Z');
  });

  test('a file that is missing falls back to the report capture time', () => {
    const state = { tasks: { 'T-1': { state: 'REPORTED', report_captured_at: '2026-01-08T00:00:00.000Z', history: [] } } };
    assert.equal(lastWriteAt(root, 'T-1', ['gone/missing.js'], { entries: [], state, report: null }), '2026-01-08T00:00:00.000Z');
    const later = [{ at: '2026-01-09T00:00:00.000Z', path: 'x', task_id: 'T-1', agent_id: null }];
    assert.equal(lastWriteAt(root, 'T-1', ['gone/missing.js'], { entries: later, state, report: null }), '2026-01-09T00:00:00.000Z');
    const earlier = [{ at: '2026-01-01T00:00:00.000Z', path: 'x', task_id: 'T-1', agent_id: null }];
    assert.equal(lastWriteAt(root, 'T-1', ['gone/missing.js'], { entries: earlier, state, report: null }), '2026-01-08T00:00:00.000Z');
  });

  test('nothing known: the report capture time, or null when there is none', () => {
    const state = { tasks: { 'T-1': { state: 'REPORTED', report_captured_at: '2026-01-08T00:00:00.000Z', history: [] } } };
    assert.equal(lastWriteAt(root, 'T-1', [], { entries: [], state, report: null }), '2026-01-08T00:00:00.000Z');
    assert.equal(lastWriteAt(root, 'T-9', [], none), null);
  });

  test('a check command touch is not a write of the task, by entry or by mtime', () => {
    const entries = [
      { at: '2026-01-02T00:00:00.000Z', path: 'src/a.js', task_id: 'T-1', agent_id: null, agent_type: 'backend-engineer' },
      { at: '2026-01-09T00:00:00.000Z', path: 'src/a.js', task_id: null, agent_id: null, agent_type: 'check', tool: 'CHK-FMT' },
    ];
    assert.equal(lastWriteAt(root, 'T-1', [], { ...none, entries }), '2026-01-02T00:00:00.000Z', 'the check touch is ignored');
    setMtime('f/fmt.js', '2026-03-01T00:00:00.000Z');
    const formatted = [{ at: '2026-03-01T00:00:01.000Z', path: 'f/fmt.js', task_id: null, agent_id: null, agent_type: 'check', tool: 'CHK-FMT' }];
    assert.equal(lastWriteAt(root, 'T-1', ['f/fmt.js'], { ...none, entries: formatted }), null, 'an mtime the check explains is not the task\'s write');
    const edited = [{ at: '2026-02-01T00:00:01.000Z', path: 'f/fmt.js', task_id: null, agent_id: null, agent_type: 'check', tool: 'CHK-FMT' }];
    assert.equal(lastWriteAt(root, 'T-1', ['f/fmt.js'], { ...none, entries: edited }), '2026-03-01T00:00:00.000Z', 'a later edit still counts');
  });

  test('a removal recorded for the task needs no report-time fallback; an unrecorded one does', () => {
    const state = { tasks: { 'T-1': { state: 'REPORTED', report_captured_at: '2026-01-08T00:00:00.000Z', history: [] } } };
    const removal = [{ at: '2026-01-03T00:00:00.000Z', path: 'gone/x.js', task_id: 'T-1', agent_id: null, agent_type: 'backend-engineer', tool: 'Bash' }];
    assert.deepEqual(lastWriteInfo(root, 'T-1', ['gone/x.js'], { entries: removal, state, report: null }), { at: '2026-01-03T00:00:00.000Z', fallback: null });
    assert.deepEqual(lastWriteInfo(root, 'T-1', ['gone/x.js'], { entries: [], state, report: null }), { at: '2026-01-08T00:00:00.000Z', fallback: 'missing' });
  });

  test('a touched log at its cap that may have lost the task\'s entries falls back to the report time and says so', () => {
    const state = { tasks: { 'T-1': { state: 'REPORTED', report_captured_at: '2026-01-08T00:00:00.000Z', history: [{ at: '2026-01-02T00:00:00.000Z', to: 'IN_PROGRESS' }] } } };
    const filler = (at) => ({ at, path: 'z', task_id: 'T-9', agent_id: null, agent_type: 'main' });
    const full = (first) => Array.from({ length: MAX_ENTRIES }, (_, i) => filler(i === 0 ? first : '2026-01-07T00:00:00.000Z'));
    assert.deepEqual(lastWriteInfo(root, 'T-1', [], { entries: full('2026-01-05T00:00:00.000Z'), state, report: null }), { at: '2026-01-08T00:00:00.000Z', fallback: 'cap' });
    assert.equal(lastWriteInfo(root, 'T-1', [], { entries: full('2026-01-01T00:00:00.000Z'), state, report: null }).fallback, null, 'the log reaches back past the task start: nothing was lost');
  });

  test('the newest source wins, and an unreadable timestamp is ignored', () => {
    const entries = [{ at: 'not-a-date', path: 'x', task_id: 'T-1', agent_id: null }];
    assert.equal(lastWriteAt(root, 'T-1', [], { ...none, entries }), null);
    setMtime('f/newest.js', '2026-02-01T00:00:00.000Z');
    const state = { tasks: { 'T-1': { state: 'REPORTED', history: [{ at: '2026-01-20T00:00:00.000Z', to: 'IN_PROGRESS' }] } } };
    assert.equal(lastWriteAt(root, 'T-1', ['f/newest.js'], { entries, state, report: null }), '2026-02-01T00:00:00.000Z');
  });
});

describe('task done and the reuse of a PASS: the write-time rule', () => {
  const CHECKER = "const fs = require('fs'); process.exit(process.argv.slice(2).every((f) => fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes('BAD')) ? 0 : 1);\n";
  const CHK = 'CHK-W-UNIT';
  const TASK = 'BE-001';
  const HOUR = 3600 * 1000;

  /** A project (git, or not) with one task owning src/w/** and a unit check on src/w/f.js. */
  function project({ git = true } = {}) {
    const dir = tempProject(null, { git });
    dirs.push(dir);
    write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'] });
    write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [{
      task_id: TASK, requirement_ids: ['REQ-001'], title: 'W work', description: 'Implement W.', agent: 'backend-engineer', priority: 'high',
      depends_on: [], files_owned: ['src/w/**'], acceptance_criteria: ['It works'], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
      validation: [{ check_id: CHK, name: 'Write unit', command: 'node chk.cjs src/w/f.js', category: 'unit', paths: ['src/w/**'] }],
    }] });
    write(dir, 'chk.cjs', CHECKER);
    return dir;
  }
  const evidence = (dir) => fs.readdirSync(path.join(dir, 'engineering/.ai-eos/evidence')).filter((f) => /^EV-\d+\.json$/.test(f)).sort().map((f) => readJson(dir, `engineering/.ai-eos/evidence/${f}`));
  const run = (dir, ...args) => aieos(dir, ['check', 'run', CHK, ...args, '--json']);
  const passAt = (dir) => evidence(dir).at(-1).started_at;
  /** Mark the task REPORTED: its report, and its capture time (as given). */
  function reported(dir, files, capturedAt) {
    write(dir, `engineering/.ai-eos/reports/${TASK}.json`, {
      task_id: TASK, agent: 'backend-engineer', status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: files,
      files_created: files, files_modified: [], implementation_summary: 'Implemented.', tests_executed: [{ name: 'chk', command: 'node chk.cjs', result: 'passed' }],
      evidence: [], blockers: [], risks: [], handoff: '', _captured: { at: capturedAt, agent_id: null, agent_type: 'ai-eos:backend-engineer' },
    });
    const file = path.join(dir, 'engineering/.ai-eos/state.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.state = 'IN_PROGRESS';
    state.tasks[TASK] = { state: 'REPORTED', updated_at: capturedAt, report_captured_at: capturedAt, history: [] };
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
  }
  const touch = (dir, entry) => {
    const file = path.join(dir, 'engineering/.ai-eos/touched.json');
    const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { entries: [] };
    data.entries.push({ agent_type: 'backend-engineer', agent_id: null, tool: 'Edit', task_id: TASK, path: 'src/w/f.js', ...entry });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  };
  const done = (dir) => aieos(dir, ['task', 'done', TASK, '--json']);
  const ms = (iso, delta) => new Date(Date.parse(iso) + delta).toISOString();

  test('a write before the PASS is accepted, though the report was captured after the PASS', () => {
    const dir = project();
    write(dir, 'src/w/f.js', 'export const w = 1;\n');
    fs.utimesSync(path.join(dir, 'src/w/f.js'), new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
    assert.equal(run(dir).code, 0);
    reported(dir, ['src/w/f.js'], new Date().toISOString());
    const r = done(dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.ok, true);
    assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').tasks[TASK].state, 'VERIFIED');
  });

  test('a write after the PASS (recorded by the hook) is rejected, though the report was captured later', () => {
    const dir = project();
    write(dir, 'src/w/f.js', 'export const w = 1;\n');
    assert.equal(run(dir).code, 0);
    touch(dir, { at: ms(passAt(dir), 1) });
    reported(dir, ['src/w/f.js'], new Date(Date.now() + 1000).toISOString());
    const r = done(dir);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /started before the last change to BE-001's files/);
    assert.notEqual(readJson(dir, 'engineering/.ai-eos/state.json').tasks[TASK].state, 'VERIFIED');
  });

  test('a file written after the PASS (mtime) is rejected', () => {
    const dir = project();
    write(dir, 'src/w/f.js', 'export const w = 1;\n');
    assert.equal(run(dir).code, 0);
    fs.utimesSync(path.join(dir, 'src/w/f.js'), new Date(Date.now() + HOUR), new Date(Date.now() + HOUR));
    reported(dir, ['src/w/f.js'], new Date().toISOString());
    assert.equal(done(dir).code, 1);
  });

  test('no touched record and no file known: the report capture time decides, as before', () => {
    // Without git, the task's changed files are only those its report lists; this report lists none.
    const dir = project({ git: false });
    write(dir, 'src/w/f.js', 'export const w = 1;\n');
    assert.equal(run(dir).code, 0);
    reported(dir, [], ms(passAt(dir), 1));
    const early = done(dir);
    assert.equal(early.code, 1, early.stdout + early.stderr);
    assert.match(early.stdout + early.stderr, /started before the report of BE-001/, 'only the report time is known: the message says so');
    assert.equal(run(dir).code, 0, 'a PASS started after the capture time');
    assert.equal(done(dir).code, 0);
  });

  test('check run --if-stale reuses a PASS only when no task write postdates its start', () => {
    const before = project();
    write(before, 'src/w/f.js', 'export const w = 1;\n');
    assert.equal(run(before).code, 0);
    reported(before, ['src/w/f.js'], new Date().toISOString());
    touch(before, { at: ms(passAt(before), -1) });
    assert.equal(run(before, '--if-stale').json.reused, true, 'a write before the PASS does not stop reuse');

    const after = project();
    write(after, 'src/w/f.js', 'export const w = 1;\n');
    assert.equal(run(after).code, 0);
    reported(after, ['src/w/f.js'], new Date().toISOString());
    touch(after, { at: ms(passAt(after), 1) });
    const rerun = run(after, '--if-stale');
    assert.notEqual(rerun.json.reused, true, 'a write after the PASS: the check runs again');
    assert.equal(evidence(after).length, 2);
    assert.equal(run(after, '--if-stale').json.reused, true, 'the re-run starts after the write: reusable');
  });
});
