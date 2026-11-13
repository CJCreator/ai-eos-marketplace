// Failure attribution: the pure rules (real, concurrent, environment, flaky), the record mapping for older
// evidence, the dispatch hold written, cleared and released from evidence, and recovery accepting only a real failure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  ATTRIBUTIONS, attributionOf, classifyFailure, concurrentStreak, environmentReason, failingFiles, signatureOf,
} from '../../plugins/ai-eos/scripts/lib/attribution.mjs';
import { activeHold, concurrentCanExplain, readHold, updateDispatchHold } from '../../plugins/ai-eos/scripts/lib/checks.mjs';
import { failureSignature as failsig } from '../../plugins/ai-eos/scripts/lib/failsig.mjs';
import { approveAutopilot } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { openItem } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { openRecovery } from '../../plugins/ai-eos/scripts/lib/recovery.mjs';
import { selectDispatchable } from '../../plugins/ai-eos/scripts/lib/schedule.mjs';
import { aieos, cleanup, readJson, tempDir, tempProject, write } from '../helpers/env.mjs';

const failureSignature = (text) => failsig(text).hash;
const dirs = [];
after(() => dirs.forEach(cleanup));

// ---------------------------------------------------------------- pure rules

/** Facts for classifyFailure with every rule's inputs neutral (no running tasks, no history, rolling). */
function facts(over = {}) {
  return {
    check: {},
    exec: { spawnFailed: false, timedOut: false, output: 'boom' },
    signature: failureSignature('boom'),
    running: { tasks: [], entries: [] },
    owners: () => [],
    stateOf: () => 'IN_PROGRESS',
    tree: 'T1',
    scopedFor: () => 'S-NOW',
    previous: null,
    rolling: true,
    ...over,
  };
}
const running = (...entries) => ({ tasks: entries.map(([id]) => id), entries: entries.map(([task_id, files_owned]) => ({ task_id, files_owned })) });

describe('environment: outside the code, never an attempt', () => {
  const busy = running(['BE-002', ['src/b/**']]);
  test('a command that could not start and known tooling messages', () => {
    const spawn = classifyFailure(facts({ running: busy, exec: { spawnFailed: true, timedOut: false, output: '' } }));
    assert.equal(spawn.attribution, 'environment');
    assert.equal(spawn.reason, 'the command could not start');
    const tool = classifyFailure(facts({ exec: { spawnFailed: false, timedOut: false, output: 'bash: tsc: command not found' } }));
    assert.equal(tool.attribution, 'environment');
    assert.equal(tool.reason, 'output matched "command not found"');
  });
  test('a timeout is not an environment signal: a hang can be the code', () => {
    const c = classifyFailure(facts({ exec: { spawnFailed: false, timedOut: true, output: '' } }));
    assert.equal(c.attribution, 'real');
    assert.equal(environmentReason({ timedOut: true, output: '' }), null);
  });
  test('only explicit signals count: a missing fixture, a missing module or an assertion is the code', () => {
    assert.equal(environmentReason({ output: "Error: ENOENT: no such file or directory, open 'test/fixtures/a.json'" }), null);
    assert.equal(environmentReason({ output: "ModuleNotFoundError: No module named 'app.util'" }), null);
    assert.equal(environmentReason({ output: 'FATAL ERROR: JavaScript heap out of memory' }), null);
    assert.match(environmentReason({ output: 'Error: spawn tsc ENOENT' }), /spawn tsc ENOENT/);
    assert.match(environmentReason({ output: 'getaddrinfo ENOTFOUND registry.example.org' }), /ENOTFOUND/);
    assert.match(environmentReason({ output: "EACCES: permission denied, open '/etc/x'" }), /EACCES|permission denied/i);
  });
  test('an environment result is never retried and never real, whatever else is running', () => {
    const c = classifyFailure(facts({ retry: true, previous: { evidence_id: 'EV-0001', tree_fingerprint: 'T1', failure_details: 'x' }, exec: { spawnFailed: false, output: 'ECONNREFUSED' } }));
    assert.equal(c.attribution, 'environment');
  });
  test('the message patterns are matched case-insensitively', () => {
    assert.match(environmentReason({ output: 'Error: connect ECONNREFUSED 127.0.0.1:5432' }), /ECONNREFUSED/);
    assert.match(environmentReason({ output: 'Permission Denied' }), /permission denied/i);
    assert.equal(environmentReason({ output: 'AssertionError: expected 3 to equal 4' }), null);
  });
});

describe('real: the failure is the code under test', () => {
  test('no task is running', () => {
    const c = classifyFailure(facts());
    assert.equal(c.attribution, 'real');
    assert.equal(c.reason, 'no task is running');
  });
  test('a running task whose ownership does not overlap the check paths does not explain it', () => {
    const c = classifyFailure(facts({ check: { paths: ['src/b/**'] }, running: running(['FE-001', ['src/a/**']]) }));
    assert.equal(c.attribution, 'real');
  });
  test('failing files owned only by reported or verified tasks, with no running lock on them', () => {
    const c = classifyFailure(facts({
      exec: { spawnFailed: false, timedOut: false, output: 'FAIL src/b/y.js:3:1 expected 2' },
      running: running(['FE-001', ['src/a/**']]),
      owners: (f) => (f === 'src/b/y.js' ? ['BE-002'] : []),
      stateOf: (t) => (t === 'BE-002' ? 'REPORTED' : 'IN_PROGRESS'),
    }));
    assert.equal(c.attribution, 'real');
    assert.deepEqual(c.attributed_tasks, ['BE-002']);
  });
  test('but not when the failing file is still owned by a running task', () => {
    const c = classifyFailure(facts({
      exec: { spawnFailed: false, timedOut: false, output: 'FAIL src/b/y.js:3:1' },
      running: running(['BE-002', ['src/b/**']]),
      owners: () => ['BE-002'],
      stateOf: () => 'REPORTED',
    }));
    assert.equal(c.attribution, 'concurrent');
  });
  test('the same failure, a then-running task has reported, and the tree outside its ownership is unchanged', () => {
    const previous = {
      evidence_id: 'EV-0001', failure_details: 'boom', concurrent_tasks: ['BE-002'],
      scoped_fingerprint: 'S-NOW', excluded_owned: ['src/b/**'], tree_fingerprint: 'T0',
    };
    const busy = running(['FE-001', ['src/a/**']]);
    const real = classifyFailure(facts({ previous, running: busy, stateOf: (t) => (t === 'BE-002' ? 'VERIFIED' : 'IN_PROGRESS') }));
    assert.equal(real.attribution, 'real');
    assert.deepEqual(real.attributed_tasks, ['BE-002']);
    assert.match(real.reason, /EV-0001/);
    // The tree outside the then-running ownership changed: not settled, so still concurrent.
    const changed = classifyFailure(facts({ previous, running: busy, scopedFor: () => 'S-OTHER', stateOf: () => 'REPORTED' }));
    assert.equal(changed.attribution, 'concurrent');
    // The then-running task has not reported yet.
    const still = classifyFailure(facts({ previous, running: busy, stateOf: () => 'IN_PROGRESS' }));
    assert.equal(still.attribution, 'concurrent');
    // A different failure does not inherit the settled verdict.
    const other = classifyFailure(facts({ previous: { ...previous, failure_details: 'other' }, running: busy, stateOf: () => 'REPORTED' }));
    assert.equal(other.attribution, 'concurrent');
  });
});

describe('concurrent: running tasks may explain the failure', () => {
  test('a check without paths: any running task can', () => {
    const c = classifyFailure(facts({ running: running(['FE-001', ['src/a/**']]) }));
    assert.equal(c.attribution, 'concurrent');
    assert.equal(c.attributed_tasks, undefined);
  });
  test('a check with paths overlapping a running task', () => {
    const c = classifyFailure(facts({ check: { paths: ['src/b/**'] }, running: running(['BE-002', ['src/b/**']]) }));
    assert.equal(c.attribution, 'concurrent');
  });
  test('wave verification never tolerates a running task: the failure is real', () => {
    const c = classifyFailure(facts({ rolling: false, running: running(['FE-001', ['src/a/**']]) }));
    assert.equal(c.attribution, 'real');
  });
});

describe('flaky: same tree, a different failure', () => {
  const previous = { evidence_id: 'EV-0002', failure_details: 'other text', tree_fingerprint: 'T1', concurrent_tasks: [] };
  test('a different signature with the tree unchanged is flaky (while tasks run)', () => {
    const c = classifyFailure(facts({ previous, running: running(['FE-001', ['src/a/**']]) }));
    assert.equal(c.attribution, 'flaky');
    assert.match(c.reason, /EV-0002/);
  });
  test('the same signature is not flaky', () => {
    const c = classifyFailure(facts({ previous: { ...previous, failure_details: 'boom' }, running: running(['FE-001', ['src/a/**']]) }));
    assert.equal(c.attribution, 'concurrent');
  });
  test('a changed tree is not flaky', () => {
    const c = classifyFailure(facts({ previous: { ...previous, tree_fingerprint: 'T0' }, running: running(['FE-001', ['src/a/**']]) }));
    assert.equal(c.attribution, 'concurrent');
  });
  test('wave verification has no flaky label', () => {
    const c = classifyFailure(facts({ previous, rolling: false, running: running(['FE-001', ['src/a/**']]) }));
    assert.equal(c.attribution, 'real');
  });
  test('the free retry is bounded: a retry that fails again on the same tree is real, never flaky twice', () => {
    const busy = running(['FE-001', ['src/a/**']]);
    const again = classifyFailure(facts({ retry: true, previous, running: busy, signature: failureSignature('yet another text') }));
    assert.equal(again.attribution, 'real');
    assert.match(again.reason, /free retry of EV-0002 failed too/);
    // The tree moved during the retry: the ordinary rules apply, still without a second flaky label.
    const moved = classifyFailure(facts({ retry: true, previous, tree: 'T9', running: busy, signature: failureSignature('yet another text') }));
    assert.equal(moved.attribution, 'concurrent');
  });
});

describe('signatures and file mapping', () => {
  test('a signature ignores durations and colour codes, and tells messages apart', () => {
    assert.equal(failureSignature('FAIL a.js took 340ms'), failureSignature('FAIL a.js took 912ms'));
    assert.notEqual(failureSignature('expected 3 to equal 4'), failureSignature('Error: boom'));
    assert.equal(failureSignature('\u001b[31mFAIL\u001b[0m x'), failureSignature('FAIL x'));
  });
  test('signatureOf prefers the recorded failure_signature and falls back to the failure text', () => {
    assert.equal(signatureOf({ failure_signature: { hash: 'abc' }, failure_details: 'boom' }), 'abc');
    assert.equal(signatureOf({ failure_details: 'boom' }), failureSignature('boom'));
  });
  test('failingFiles names source paths in the output, once each, in order', () => {
    assert.deepEqual(failingFiles('at src/b/y.js:12:3\n  ./src/a/x.js\nagain src/b/y.js'), ['src/b/y.js', 'src/a/x.js']);
    assert.deepEqual(failingFiles('no paths here'), []);
  });
  test('the rule set is the four labels', () => {
    assert.deepEqual(ATTRIBUTIONS, ['real', 'concurrent', 'environment', 'flaky']);
  });
});

describe('attributionOf: recorded label, else the 1.5.0 mapping', () => {
  test('a recorded attribution wins', () => {
    assert.equal(attributionOf({ verdict: 'FAIL', attribution: 'flaky', concurrent: false }), 'flaky');
    assert.equal(attributionOf({ verdict: 'BLOCKED', attribution: 'environment' }), 'environment');
  });
  test('old records: concurrent flag -> concurrent, any other failure -> real, PASS and non-failures -> null', () => {
    assert.equal(attributionOf({ verdict: 'FAIL', concurrent: true }), 'concurrent');
    assert.equal(attributionOf({ verdict: 'FAIL' }), 'real');
    assert.equal(attributionOf({ verdict: 'BLOCKED' }), 'real');
    assert.equal(attributionOf({ verdict: 'PASS' }), null);
    assert.equal(attributionOf({ verdict: 'SKIPPED' }), null);
    assert.equal(attributionOf(null), null);
  });
});

describe('concurrentStreak: consecutive concurrent FAILs since the last PASS', () => {
  const ev = (n, check_id, verdict, extra = {}) => ({ evidence_id: `EV-${n}`, check_id, verdict, finished_at: `2026-01-0${n}T00:00:00Z`, ...extra });
  const conc = { attribution: 'concurrent', concurrent: true };
  test('counts from the newest back to a PASS, reporting the oldest counted time', () => {
    const list = [ev(1, 'CHK-A', 'PASS'), ev(2, 'CHK-A', 'FAIL', conc), ev(3, 'CHK-A', 'FAIL', conc), ev(4, 'CHK-A', 'FAIL', conc)];
    assert.deepEqual(concurrentStreak(list, 'CHK-A'), { count: 3, since: '2026-01-02T00:00:00Z' });
  });
  test('a real result ends the streak; other checks and skipped verdicts do not count', () => {
    const list = [ev(1, 'CHK-A', 'FAIL', conc), ev(2, 'CHK-A', 'FAIL', { attribution: 'real' }), ev(3, 'CHK-B', 'FAIL', conc),
      ev(4, 'CHK-A', 'SKIPPED'), ev(5, 'CHK-A', 'FAIL', conc)];
    assert.deepEqual(concurrentStreak(list, 'CHK-A').count, 1);
    assert.equal(concurrentStreak([ev(1, 'CHK-A', 'PASS')], 'CHK-A').count, 0);
  });
});

describe('the environment inbox kind', () => {
  test('is a kind with the fixed / leave options by default', () => {
    const dir = tempProject(null);
    dirs.push(dir);
    const item = openItem(dir, { kind: 'environment', summary: 'CHK-A failed for an environment reason' });
    assert.equal(item.kind, 'environment');
    assert.deepEqual(item.options, ['fixed', 'leave']);
  });
});

// ---------------------------------------------------------------- projects on disk

/** Two tasks: FE-001 owns src/a/**, BE-002 owns src/b/**; CHK-AA and CHK-BB run the checker on their file. */
function project({ paths = false, bbCommand = 'node chk.cjs src/b/y.js' } = {}) {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'] });
  write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
  const task = (id, agent, owned, check) => ({
    task_id: id, requirement_ids: ['REQ-001'], title: `${id} work`, description: `Implement ${id}.`, agent, priority: 'high',
    depends_on: [], files_owned: owned, acceptance_criteria: ['It works'], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
    validation: [{ ...check, category: 'unit', ...(paths ? { paths: owned } : {}) }],
  });
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1, plan_id: 'PLAN-001',
    tasks: [
      task('FE-001', 'frontend-engineer', ['src/a/**'], { check_id: 'CHK-AA', name: 'CHK-AA', command: 'node chk.cjs src/a/x.js' }),
      task('BE-002', 'backend-engineer', ['src/b/**'], { check_id: 'CHK-BB', name: 'CHK-BB', command: bbCommand }),
    ],
  });
  write(dir, 'chk.cjs', "const fs = require('fs'); process.exit(fs.readFileSync(process.argv[2], 'utf8').includes('BAD') ? 1 : 0);\n");
  write(dir, 'src/a/x.js', 'export const a = 1;\n');
  write(dir, 'src/b/y.js', 'export const b = 1;\n');
  write(dir, 'README.md', '# demo\n');
  return dir;
}

/** Write an evidence record by hand (the reader does not validate; runCheck would). */
function evidence(dir, n, fields) {
  const id = `EV-${String(n).padStart(4, '0')}`;
  const record = {
    evidence_id: id, check_id: 'CHK-BB', name: 'CHK-BB', category: 'unit', requirement_ids: ['REQ-001'], task_ids: ['BE-002'],
    command: 'node chk.cjs src/b/y.js', cwd: dir, verdict: 'FAIL', exit_code: 1, timed_out: false, actual_result: 'exit code 1',
    failure_details: 'boom', recorded_by: 'aieos check run', finished_at: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
    tree_fingerprint: null, ...fields,
  };
  write(dir, `engineering/.ai-eos/evidence/${id}.json`, record);
  return record;
}
const CONC = { attribution: 'concurrent', concurrent: true, concurrent_tasks: ['FE-001'] };

describe('settle dispatch hold: written by concurrent FAILs, cleared by a PASS or a real result', () => {
  test('three concurrent FAILs in a row hold the check; two do not', () => {
    const dir = project({ paths: true });
    const a = evidence(dir, 1, CONC);
    updateDispatchHold(dir, a);
    assert.equal(readHold(dir), null, 'one concurrent FAIL');
    const b = evidence(dir, 2, CONC);
    updateDispatchHold(dir, b);
    assert.equal(readHold(dir), null, 'two concurrent FAILs');
    const c = evidence(dir, 3, CONC);
    updateDispatchHold(dir, c);
    const hold = readHold(dir);
    assert.equal(hold.check_id, 'CHK-BB');
    assert.equal(hold.evidence_id, 'EV-0003');
    assert.equal(hold.since, a.finished_at, 'since = the first concurrent FAIL of the streak');
    assert.deepEqual(hold.paths, ['src/b/**']);
    assert.ok(fs.existsSync(path.join(dir, 'engineering/.ai-eos/dispatch-hold.json')));
  });
  test('the hold releases itself once nothing running can explain the check: it cannot deadlock dispatch', () => {
    const dir = project({ paths: true });
    for (let n = 1; n <= 3; n++) updateDispatchHold(dir, evidence(dir, n, CONC));
    assert.ok(readHold(dir));
    const lock = (id, owned) => ({ task_id: id, agent: 'x', agent_type: 'ai-eos:x', files_owned: owned, acquired_at: new Date().toISOString(), agent_id: null, bound_at: null });
    // A running task whose ownership overlaps the held check's paths keeps the hold.
    assert.equal(activeHold(dir, { locks: [lock('BE-009', ['src/b/**'])] })?.check_id, 'CHK-BB');
    // An unrelated running task cannot explain the check: released, and the file is gone.
    assert.equal(activeHold(dir, { locks: [lock('FE-001', ['src/a/**'])] }), null);
    assert.equal(readHold(dir), null);
    // The same with every task finished, for a hold on a check without paths.
    const noPaths = project();
    for (let n = 1; n <= 3; n++) updateDispatchHold(noPaths, evidence(noPaths, n, CONC));
    assert.ok(activeHold(noPaths, { locks: [lock('FE-001', ['src/a/**'])] }), 'a running task may explain a check without paths');
    assert.equal(activeHold(noPaths, { locks: [] }), null);
    const tasks = readJson(noPaths, 'engineering/.ai-eos/tasks.json').tasks;
    const sel = selectDispatchable({ plan: { tasks }, state: { tasks: {} }, locks: { locks: [] }, config: { max_parallel_agents: 4 }, settleHold: activeHold(noPaths, { locks: [] }) });
    assert.deepEqual([...sel.dispatchable].sort(), ['BE-002', 'FE-001'], 'nothing held once released');
  });
  test('the concurrent_fail_limit config key moves the threshold', () => {
    const dir = project({ paths: true });
    write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'], settle: { concurrent_fail_limit: 1 } });
    updateDispatchHold(dir, evidence(dir, 1, CONC));
    assert.equal(readHold(dir)?.check_id, 'CHK-BB');
  });
  test('an environment or flaky result neither writes nor clears the hold', () => {
    const dir = project({ paths: true });
    for (let n = 1; n <= 3; n++) updateDispatchHold(dir, evidence(dir, n, CONC));
    updateDispatchHold(dir, evidence(dir, 4, { attribution: 'environment', concurrent: undefined }));
    updateDispatchHold(dir, evidence(dir, 5, { attribution: 'flaky', concurrent: undefined }));
    assert.ok(readHold(dir));
  });
  test('a PASS clears it; so does a real result', () => {
    const dir = project({ paths: true });
    for (let n = 1; n <= 3; n++) updateDispatchHold(dir, evidence(dir, n, CONC));
    assert.ok(readHold(dir));
    const pass = evidence(dir, 4, { verdict: 'PASS', attribution: undefined, concurrent: undefined, failure_details: null });
    updateDispatchHold(dir, pass);
    assert.equal(readHold(dir), null);
    for (let n = 5; n <= 7; n++) updateDispatchHold(dir, evidence(dir, n, CONC));
    assert.ok(readHold(dir));
    const real = evidence(dir, 8, { attribution: 'real', concurrent: undefined });
    updateDispatchHold(dir, real);
    assert.equal(readHold(dir), null);
  });
  test('the hold reaches dispatch: selectDispatchable stops only the tasks whose ownership overlaps the paths', () => {
    const dir = project({ paths: true });
    for (let n = 1; n <= 3; n++) updateDispatchHold(dir, evidence(dir, n, CONC));
    const hold = readHold(dir);
    const tasks = readJson(dir, 'engineering/.ai-eos/tasks.json').tasks;
    const sel = selectDispatchable({ plan: { tasks }, state: { tasks: {} }, locks: { locks: [] }, config: { max_parallel_agents: 4 }, settleHold: hold });
    assert.deepEqual(sel.dispatchable, ['FE-001']);
    assert.deepEqual(sel.held_by_settle, [{ task_id: 'BE-002', check_id: 'CHK-BB' }]);
    const free = selectDispatchable({ plan: { tasks }, state: { tasks: {} }, locks: { locks: [] }, config: { max_parallel_agents: 4 } });
    assert.deepEqual([...free.dispatchable].sort(), ['BE-002', 'FE-001'], 'no hold: nothing held');
    assert.deepEqual(free.held_by_settle, []);
  });
  test('a held check without paths holds every task', () => {
    const tasks = [
      { task_id: 'FE-001', depends_on: [], files_owned: ['src/a/**'], complexity: 'S', priority: 'high' },
      { task_id: 'BE-002', depends_on: [], files_owned: ['src/b/**'], complexity: 'S', priority: 'high' },
    ];
    const sel = selectDispatchable({ plan: { tasks }, state: { tasks: {} }, locks: { locks: [] }, config: { max_parallel_agents: 4 }, settleHold: { check_id: 'CHK-X', paths: [] } });
    assert.deepEqual(sel.dispatchable, []);
    assert.equal(sel.held_by_settle.length, 2);
  });
});

describe('recovery: only a real failure opens an item, and it is attributed to its tasks', () => {
  test('an environment or flaky FAIL is refused', () => {
    const dir = project();
    evidence(dir, 1, { attribution: 'environment', attribution_reason: 'output matched "command not found"', concurrent: undefined });
    assert.throws(() => openRecovery(dir, { checkId: 'CHK-BB' }), /environment .*Only a real failure opens a recovery item/);
    evidence(dir, 2, { attribution: 'flaky', attribution_reason: 'failure differs', concurrent: undefined });
    assert.throws(() => openRecovery(dir, { checkId: 'CHK-BB' }), /flaky/);
  });
  test('a concurrent FAIL is still refused, with the 1.6.0 message', () => {
    const dir = project();
    evidence(dir, 1, CONC);
    assert.throws(() => openRecovery(dir, { checkId: 'CHK-BB' }), /A concurrent failure opens no recovery item/);
  });
  test('a real FAIL opens an item on the tasks it was attributed to', () => {
    const dir = project();
    evidence(dir, 1, { attribution: 'real', attributed_tasks: ['FE-001'], attribution_reason: 'failing files belong only to REPORTED or VERIFIED tasks (FE-001)' });
    const { item, created } = openRecovery(dir, { checkId: 'CHK-BB' });
    assert.equal(created, true);
    assert.deepEqual(item.task_ids, ['FE-001']);
  });
  test('a real FAIL without attributed_tasks keeps the check tasks', () => {
    const dir = project();
    evidence(dir, 1, { attribution: 'real' });
    assert.deepEqual(openRecovery(dir, { checkId: 'CHK-BB' }).item.task_ids, ['BE-002']);
  });
});

describe('concurrentCanExplain (kept for 1.6.0 callers)', () => {
  test('a check without paths is explained by any running task', () => {
    assert.equal(concurrentCanExplain({}, running(['A-001', ['x/**']])), true);
    assert.equal(concurrentCanExplain({ paths: ['src/b/**'] }, running(['A-001', ['src/a/**']])), false);
  });
});

// ---------------------------------------------------------------- end to end (needs the evidence schema)

// runCheck validates each record against schemas/evidence.schema.json; the attribution fields must be in it.
describe('end to end: aieos check run', () => {
  const lockFE = (dir) => write(dir, 'engineering/.ai-eos/locks.json', {
    locks: [{ task_id: 'FE-001', agent: 'frontend-engineer', agent_type: 'ai-eos:frontend-engineer', files_owned: ['src/a/**'], acquired_at: new Date().toISOString(), agent_id: null, bound_at: null }],
  });

  test('a command that is not installed is environment: FAIL, no attempt, and opens no recovery item', () => {
    const dir = project({ bbCommand: 'definitely-missing-tool-xyz --run' });
    const e = aieos(dir, ['check', 'run', 'CHK-BB', '--json']).json.evidence;
    assert.equal(e.verdict, 'FAIL');
    assert.equal(e.attribution, 'environment');
    assert.equal(e.attempt, null);
    assert.equal(e.concurrent, undefined);
    assert.notEqual(aieos(dir, ['recovery', 'open', '--check', 'CHK-BB', '--category', 'other']).code, 0);
  });

  test('an environment FAIL parks one inbox item under autopilot (not retried), and none without a policy', () => {
    const dir = project({ bbCommand: 'definitely-missing-tool-xyz --run' });
    assert.equal(aieos(dir, ['check', 'run', 'CHK-BB', '--json']).json.evidence.attribution, 'environment');
    assert.equal(fs.existsSync(path.join(dir, 'engineering/.ai-eos/inbox.json')), false, 'no policy: nothing parked');
    assert.equal(aieos(dir, ['autopilot', 'propose', '--json']).code, 0);
    assert.equal(approveAutopilot(dir, { source: 'UserPromptExpansion', sessionId: 's1' }).ok, true);
    aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
    aieos(dir, ['check', 'run', 'CHK-BB', '--json']);
    const items = readJson(dir, 'engineering/.ai-eos/inbox.json').items.filter((i) => i.kind === 'environment');
    assert.equal(items.length, 1, 'repeated environment failures share one item (keyed by check)');
    assert.deepEqual(items[0].options, ['fixed', 'leave']);
    assert.equal(items[0].detail.check_id, 'CHK-BB');
    // The evidence is still a FAIL: no label turns it into a pass or satisfies a gate.
    const latest = aieos(dir, ['check', 'run', 'CHK-BB', '--json']).json.evidence;
    assert.equal(latest.verdict, 'FAIL');
  });

  test('a flaky first result whose retry PASSES leaves both records, the retry marked', () => {
    const dir = project();
    const state = path.join(tempDir('aieos-flaky2-'), 'state');
    dirs.push(path.dirname(state));
    write(dir, 'flaky.cjs', "const fs = require('fs'); const f = process.env.FLAKY_STATE; const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; fs.writeFileSync(f, String(n + 1));\nif (n >= 2) process.exit(0); console.log(n === 0 ? 'first failure text' : 'second failure text'); process.exit(1);\n");
    const tasks = readJson(dir, 'engineering/.ai-eos/tasks.json');
    tasks.tasks[1].validation = [{ check_id: 'CHK-BB', name: 'CHK-BB', command: 'node flaky.cjs', category: 'unit' }];
    write(dir, 'engineering/.ai-eos/tasks.json', tasks);
    lockFE(dir);
    const saved = process.env.FLAKY_STATE;
    process.env.FLAKY_STATE = state;
    try {
      assert.equal(aieos(dir, ['check', 'run', 'CHK-BB', '--json']).json.evidence.attribution, 'concurrent');
      const second = aieos(dir, ['check', 'run', 'CHK-BB', '--json']).json.evidence;
      assert.equal(second.verdict, 'PASS', 'run 2 fails differently (flaky), its free retry passes');
      assert.equal(second.flaky_retry, true);
      const all = fs.readdirSync(path.join(dir, 'engineering/.ai-eos/evidence')).filter((f) => /^EV-\d+\.json$/.test(f)).map((f) => readJson(dir, `engineering/.ai-eos/evidence/${f}`));
      assert.deepEqual(all.map((e) => e.attribution ?? 'pass'), ['concurrent', 'flaky', 'pass']);
      assert.equal(all.filter((e) => e.flaky_retry).length, 1, 'exactly one retry');
      assert.equal(all[2].retry_of, all[1].evidence_id);
    } finally {
      if (saved === undefined) delete process.env.FLAKY_STATE; else process.env.FLAKY_STATE = saved;
    }
  });

  test('a repeat of the same tree with a different failure is flaky, retried once, and the retry is not an attempt', () => {
    const dir = project();
    const state = path.join(tempDir('aieos-flaky-'), 'state');
    dirs.push(path.dirname(state));
    write(dir, 'flaky.cjs', "const fs = require('fs'); const f = process.env.FLAKY_STATE; const again = fs.existsSync(f); fs.writeFileSync(f, 'x');\nconsole.log(again ? 'second failure text' : 'first failure text'); process.exit(1);\n");
    write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'] });
    const tasks = readJson(dir, 'engineering/.ai-eos/tasks.json');
    tasks.tasks[1].validation = [{ check_id: 'CHK-BB', name: 'CHK-BB', command: 'node flaky.cjs', category: 'unit' }];
    write(dir, 'engineering/.ai-eos/tasks.json', tasks);
    lockFE(dir);
    const saved = process.env.FLAKY_STATE;
    process.env.FLAKY_STATE = state;
    try {
      const first = aieos(dir, ['check', 'run', 'CHK-BB', '--json']).json.evidence;
      assert.equal(first.attribution, 'concurrent', 'no earlier failure to compare with');
      const second = aieos(dir, ['check', 'run', 'CHK-BB', '--json']).json.evidence;
      assert.equal(second.flaky_retry, true, 'the second run is the retry');
      assert.match(second.retry_of, /^EV-\d{4}$/);
      assert.equal(second.attribution, 'real', 'a retry that fails again is real, not hidden');
      const flaky = fs.readdirSync(path.join(dir, 'engineering/.ai-eos/evidence'))
        .filter((f) => /^EV-\d+\.json$/.test(f)).map((f) => readJson(dir, `engineering/.ai-eos/evidence/${f}`))
        .filter((e) => e.attribution === 'flaky');
      assert.equal(flaky.length, 1, 'the first result of that run is recorded as flaky');
      assert.equal(flaky[0].flaky_retry, undefined);
    } finally {
      if (saved === undefined) delete process.env.FLAKY_STATE; else process.env.FLAKY_STATE = saved;
    }
  });
});
