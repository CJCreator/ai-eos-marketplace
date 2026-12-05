// Workflow x tasks and the completion gate (docs/invariants.md, INV-30 .. INV-35).
//
// One real fixture (tests/helpers/engine-model.mjs gateProject): a git project taken through the shipped commands to
// a passing gate. Each case then breaks exactly ONE condition and asks the real evaluateGate. That is a bounded check
// (the single faults listed here), not a proof: combinations of faults and other ways to reach a condition are not
// enumerated. COMPLETED-only-via-the-gate is proved in invariant-state-machines (INV-04).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { run as archiveCmd } from '../../plugins/ai-eos/scripts/cmd/archive.mjs';
import { run as taskCmd } from '../../plugins/ai-eos/scripts/cmd/task.mjs';
import { addFinding } from '../../plugins/ai-eos/scripts/lib/findings.mjs';
import { completeIfPassing, evaluateGate } from '../../plugins/ai-eos/scripts/lib/gate.mjs';
import { answerItem, openItem } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { TASK_STATES, loadState } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { cleanup } from '../helpers/env.mjs';
import { T1, gateProject, restoreTree, snapshotTree } from '../helpers/engine-model.mjs';

let dir;
let base;
before(async () => { dir = await gateProject(); base = snapshotTree(dir); });
after(() => cleanup(dir));

const dot = (rel) => path.join(dir, 'engineering', '.ai-eos', rel);
const readJson = (rel) => JSON.parse(fs.readFileSync(dot(rel), 'utf8'));
const writeJson = (rel, value) => { fs.mkdirSync(path.dirname(dot(rel)), { recursive: true }); fs.writeFileSync(dot(rel), JSON.stringify(value, null, 2)); };
const edit = (rel, mutate) => { const j = readJson(rel); mutate(j); writeJson(rel, j); };
/** The gate result after one fault applied to the passing fixture. */
function withFault(apply) {
  restoreTree(dir, base);
  apply();
  return evaluateGate(dir);
}
const batch = (status, pid) => ({ id: 'SB-0001', status, pid, tasks: [T1], created_at: new Date().toISOString(), workflow_id: readJson('state.json').workflow_id });

describe('the fixture', () => {
  test('the gate passes on the untouched fixture (so every failure below is caused by its single fault)', () => {
    restoreTree(dir, base);
    assert.deepEqual(evaluateGate(dir), { ok: true, unmet: [], notes: [], state: 'VERIFYING' });
  });
});

describe('INV-30 the gate fails while a planned task is not VERIFIED (all 6 other task states)', () => {
  for (const s of TASK_STATES.filter((x) => x !== 'VERIFIED')) {
    test(`task ${s}`, () => {
      const g = withFault(() => edit('state.json', (j) => { j.tasks[T1].state = s; }));
      assert.equal(g.ok, false);
      assert.ok(g.unmet.includes(`${T1} is ${s}, not VERIFIED`), g.unmet.join(' | '));
    });
  }
});

describe('INV-31 the gate fails when a mandatory check lacks a fresh, genuine PASS (10 single faults)', () => {
  const faults = {
    'the evidence record is gone (never run)': [() => fs.rmSync(dot('evidence/EV-0001.json')), /has never run/],
    'verdict FAIL': [() => edit('evidence/EV-0001.json', (j) => { j.verdict = 'FAIL'; }), /latest verdict is FAIL/],
    'verdict BLOCKED': [() => edit('evidence/EV-0001.json', (j) => { j.verdict = 'BLOCKED'; }), /latest verdict is BLOCKED/],
    'verdict SKIPPED': [() => edit('evidence/EV-0001.json', (j) => { j.verdict = 'SKIPPED'; }), /latest verdict is SKIPPED/],
    'verdict NOT APPLICABLE written by the model (no developer waiver)': [() => edit('evidence/EV-0001.json', (j) => { j.verdict = 'NOT APPLICABLE'; }), /latest verdict is NOT APPLICABLE/],
    'a PASS not written by `aieos check run`': [() => edit('evidence/EV-0001.json', (j) => { j.recorded_by = 'aieos check record'; }), /not accepted: it was not recorded by/],
    'a PASS without a tree fingerprint': [() => edit('evidence/EV-0001.json', (j) => { delete j.tree_fingerprint; }), /no tree fingerprint/],
    'a PASS whose log was modified': [() => fs.appendFileSync(path.join(dir, readJson('evidence/EV-0001.json').log_path), 'x'), /does not match the recorded sha256/],
    'stale: a file inside the check paths changed': [() => fs.writeFileSync(path.join(dir, 'src/x.js'), 'export const a = 2;\n'), /is stale/],
    'stale: a file OUTSIDE the check paths changed (the gate needs the whole tree)': [() => fs.writeFileSync(path.join(dir, 'chk.cjs'), 'process.exit(0); // edited\n'), /is stale/],
  };
  for (const [name, [apply, expected]] of Object.entries(faults)) {
    test(name, () => {
      const g = withFault(apply);
      assert.equal(g.ok, false);
      assert.ok(g.unmet.some((u) => expected.test(u)), g.unmet.join(' | '));
    });
  }
});

describe('INV-32 the gate fails on unresolved recovery, an open blocker, a missing review, a broken plan or config (8 single faults)', () => {
  const faults = {
    'an OPEN recovery item': [() => writeJson('recovery.json', { items: [{ id: 'REC-001', check_id: 'CHK-AA', status: 'OPEN', category: 'test', attempts: [], max_attempts: 3, task_ids: [T1] }] }), /REC-001 \(CHK-AA\) is OPEN/],
    'a BLOCKED recovery item': [() => writeJson('recovery.json', { items: [{ id: 'REC-001', check_id: 'CHK-AA', status: 'BLOCKED', category: 'test', attempts: [], max_attempts: 3, task_ids: [T1] }] }), /REC-001 \(CHK-AA\) is BLOCKED/],
    'an open blocker finding': [() => addFinding(dir, { severity: 'blocker', title: 'Broken thing', source: 'test' }), /Blocker finding F-001 is open/],
    'the required code review is missing': [() => fs.rmSync(dot('review.json')), /needs a code review before the gate passes \(never reviewed\)/],
    'the required code review is a skip record': [() => edit('review.json', (j) => { j.tasks[T1].code.reason = 'skipped-low-risk'; }), /needs a code review/],
    'the config is invalid': [() => fs.writeFileSync(path.join(dir, 'engineering/ai-eos.config.json'), '{"schema_version":1,"nope":true}'), /ai-eos\.config\.json invalid/],
    'plan approval is required and not recorded': [() => fs.writeFileSync(path.join(dir, 'engineering/ai-eos.config.json'), JSON.stringify({ schema_version: 1, require_plan_approval: true, mandatory_categories: ['unit'] })), /Plan approval:/],
    'the plan no longer checks': [() => edit('tasks.json', (j) => { j.tasks[0].depends_on = ['ZZ-999']; }), /Plan check fails/],
  };
  for (const [name, [apply, expected]] of Object.entries(faults)) {
    test(name, () => {
      const g = withFault(apply);
      assert.equal(g.ok, false);
      assert.ok(g.unmet.some((u) => expected.test(u)), g.unmet.join(' | '));
    });
  }
});

describe('INV-33 the gate fails while a settle batch is queued or running', () => {
  test('a running batch whose worker is alive', () => {
    const g = withFault(() => writeJson('settle/SB-0001.json', batch('running', process.pid)));
    assert.equal(g.ok, false);
    assert.ok(g.unmet.some((u) => /Settle batch SB-0001 is running/.test(u)), g.unmet.join(' | '));
  });
  test('a freshly queued batch (no worker yet)', () => {
    const g = withFault(() => writeJson('settle/SB-0001.json', batch('queued', null)));
    assert.equal(g.ok, false);
    assert.ok(g.unmet.some((u) => /Settle batch SB-0001 is queued/.test(u)), g.unmet.join(' | '));
  });
  test('a batch whose worker died is reaped and does not hold the gate', () => {
    const g = withFault(() => writeJson('settle/SB-0001.json', batch('running', 2 ** 22 + 12345)));
    assert.equal(g.ok, true);
    assert.equal(readJson('settle/SB-0001.json').status, 'failed');
  });
});

describe('INV-34 what the gate does NOT look at (single faults under which it still passes)', () => {
  test('the workflow state: evaluateGate passes in IN_PROGRESS; only `aieos gate --complete` insists on VERIFYING', () => {
    assert.equal(withFault(() => edit('state.json', (j) => { j.state = 'IN_PROGRESS'; })).ok, true);
  });
  test('a held (zombie) lock on the VERIFIED task', () => {
    const lock = { task_id: T1, agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: ['src/**'], acquired_at: new Date().toISOString(), agent_id: null, bound_at: null };
    assert.equal(withFault(() => writeJson('locks.json', { locks: [lock] })).ok, true);
  });
  test('an open major finding is a note, not a failure', () => {
    const g = withFault(() => addFinding(dir, { severity: 'major', title: 'Major thing', source: 'test' }));
    assert.equal(g.ok, true);
    assert.equal(g.notes.length, 1);
  });
  test('the gate fails while an open inbox item blocks one of its tasks (an open security question about the VERIFIED task)', () => {
    // The original counterexample: this passed the gate.
    const g = withFault(() => openItem(dir, { kind: 'question', summary: 'Is the endpoint safe to expose?', blocks: [T1], category: 'security' }));
    assert.equal(g.ok, false);
    const line = g.unmet.find((u) => u.startsWith('Inbox item D-'));
    assert.ok(line, g.unmet.join('\n'));
    assert.match(line, new RegExp(`holds ${T1}`));
    assert.match(line, /\/ai-eos:decide D-\d+ /);
  });
  test('an open waiver question holds the whole plan: the gate fails even when it names no task', () => {
    const g = withFault(() => openItem(dir, { kind: 'question', summary: 'Waive the e2e category?', category: 'waiver', options: ['waive', 'keep'] }));
    assert.equal(g.ok, false);
    assert.ok(g.unmet.some((u) => /Inbox item D-\d+ \(question, waiver\) is open and holds the plan/.test(u)), g.unmet.join('\n'));
  });
  test('an open inbox item that blocks no task is a note, not a failure; an answered blocking item does not fail the gate', () => {
    const g = withFault(() => openItem(dir, { kind: 'other', summary: 'verify clock expired', options: ['continue'], blocks: [] }));
    assert.equal(g.ok, true, g.unmet.join('\n'));
    assert.ok(g.notes.some((n) => /open inbox item\(s\) that block no task: D-\d+/.test(n)), g.notes.join('\n'));
    const h = withFault(() => { const it = openItem(dir, { kind: 'other', summary: 'Decide', blocks: [T1], options: ['ok', 'deny'] }); answerItem(dir, it.id, 'ok', { by: 'dev' }); });
    assert.equal(h.ok, true, h.unmet.join('\n'));
    // An item that names a task outside the plan blocks nothing the gate covers.
    const k = withFault(() => openItem(dir, { kind: 'other', summary: 'Old task', blocks: ['ZZ-999'], options: ['ok'] }));
    assert.equal(k.ok, true, k.unmet.join('\n'));
  });
});

describe('INV-35 workflow COMPLETED x task states', () => {
  const OUT = { print() {} };
  test('COMPLETED is entered with every planned task VERIFIED (completeIfPassing is the only caller with actor engine:gate)', () => {
    restoreTree(dir, base);
    const g = completeIfPassing(dir);
    assert.equal(g.state, 'COMPLETED');
    const state = loadState(dir);
    assert.equal(state.history.at(-1).actor, 'engine:gate');
    assert.deepEqual(Object.values(state.tasks).map((t) => t.state), ['VERIFIED']);
  });
  test('completeIfPassing leaves the workflow alone when the gate fails', () => {
    const g = withFault(() => edit('state.json', (j) => { j.tasks[T1].state = 'REPORTED'; }));
    assert.equal(g.ok, false);
    assert.equal(completeIfPassing(dir).state, 'VERIFYING');
    assert.equal(loadState(dir).state, 'VERIFYING');
  });
  test('COUNTEREXAMPLE (2 steps): gate --complete ; task set BE-001 BLOCKED leaves a COMPLETED workflow with a BLOCKED task', async () => {
    restoreTree(dir, base);
    completeIfPassing(dir);
    await taskCmd({ root: dir, args: ['set', T1, 'BLOCKED'], flags: { reason: 'trace' }, out: OUT });
    const state = loadState(dir);
    assert.deepEqual([state.state, state.tasks[T1].state], ['COMPLETED', 'BLOCKED']);
    // INV-35 (corrected): the stale COMPLETED is detected where it matters: the gate fails again and archive refuses.
    assert.equal(evaluateGate(dir).ok, false);
    await assert.rejects(archiveCmd({ root: dir, args: [], flags: {}, out: OUT }), /completion gate no longer passes/);
  });
  test('while the workflow is COMPLETED every planned task is VERIFIED', { todo: 'INV-35: `aieos task set <T> BLOCKED` has no workflow precondition, so a task can leave VERIFIED under a COMPLETED workflow; the engine re-checks lazily (gate, archive, Stop hook) instead' }, async () => {
    restoreTree(dir, base);
    completeIfPassing(dir);
    await taskCmd({ root: dir, args: ['set', T1, 'BLOCKED'], flags: { reason: 'trace' }, out: OUT }).catch(() => {});
    const state = loadState(dir);
    assert.ok(state.state !== 'COMPLETED' || state.tasks[T1].state === 'VERIFIED', `workflow ${state.state}, ${T1} ${state.tasks[T1].state}`);
  });
});
