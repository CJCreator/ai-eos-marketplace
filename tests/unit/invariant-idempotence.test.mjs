// Idempotence (docs/invariants.md, INV-60 .. INV-66): running a command twice leaves the workspace as running it once.
//
// Each case runs the shipped function twice against a temp workspace and compares EVERY file under engineering/
// (bytes, events.jsonl included) after the first and after the second run. One concrete workspace per command
// (the state in which the command has something to do): evidence for that state, not a proof.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { run as archiveCmd } from '../../plugins/ai-eos/scripts/cmd/archive.mjs';
import { run as lockCmd, acquireLock, sweepZombieLocks } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { proposeAutopilot } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { loadConfig } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { completeIfPassing } from '../../plugins/ai-eos/scripts/lib/gate.mjs';
import { initWorkspace } from '../../plugins/ai-eos/scripts/lib/init.mjs';
import { loadLocks, removeLock } from '../../plugins/ai-eos/scripts/lib/locks.mjs';
import { loadPlan, taskById } from '../../plugins/ai-eos/scripts/lib/plan.mjs';
import { reconcileRecovery } from '../../plugins/ai-eos/scripts/lib/recovery.mjs';
import { applyResume } from '../../plugins/ai-eos/scripts/lib/resume.mjs';
import { RELEASE_STATUSES, loadState, setReleaseStatus, setTaskState, setWorkflowState } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { cleanup, tempProject } from '../helpers/env.mjs';
import { T1, gateProject, modelProject, restoreTree, snapshotTree } from '../helpers/engine-model.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const project = () => { const d = modelProject(); dirs.push(d); return d; };
const OUT = { print() {} };
const eng = (dir) => (fs.existsSync(path.join(dir, 'engineering')) ? snapshotTree(path.join(dir, 'engineering')) : {});
function changed(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !a[k] || !b[k] || Buffer.compare(a[k], b[k]) !== 0).sort();
}
/** Run `fn` twice; returns the files that differ between "after once" and "after twice", and what the first run changed. */
async function twice(dir, fn) {
  const before = eng(dir);
  await fn();
  const once = eng(dir);
  let secondError = null;
  try { await fn(); } catch (err) { secondError = err; }
  return { first: changed(before, once), second: changed(once, eng(dir)), secondError };
}
const acquire = (dir, id = T1) => acquireLock(dir, taskById(loadPlan(dir).plan, id), { config: loadConfig(dir).config });

describe('idempotent commands: the second run changes no file', () => {
  test('INV-60 init (a fresh project, then an initialised one)', async () => {
    const dir = tempProject('node-web', { init: false });
    dirs.push(dir);
    const r = await twice(dir, () => initWorkspace(dir));
    assert.ok(r.first.length > 10, 'the first init creates the workspace');
    assert.deepEqual(r.second, []);
    assert.equal(r.secondError, null);
  });
  test('INV-61 lock sweep (a REPORTED task still holding its lock)', async () => {
    const dir = project();
    acquire(dir);
    setTaskState(dir, T1, 'REPORTED', { actor: 'hook:subagent-stop', reason: 'crash before the release' });
    const r = await twice(dir, () => sweepZombieLocks(dir));
    assert.ok(r.first.includes('.ai-eos/locks.json'));
    assert.deepEqual(r.second, []);
    assert.deepEqual(loadLocks(dir).locks, []);
  });
  test('INV-62 lock release --stale (a lock with no activity for years)', async () => {
    const dir = project();
    acquire(dir);
    const file = path.join(dir, 'engineering/.ai-eos/locks.json');
    const locks = JSON.parse(fs.readFileSync(file, 'utf8'));
    locks.locks[0].acquired_at = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(file, JSON.stringify(locks));
    const r = await twice(dir, () => lockCmd({ root: dir, args: ['release'], flags: { stale: true }, out: OUT }));
    assert.ok(r.first.includes('.ai-eos/locks.json') && r.first.includes('.ai-eos/state.json'));
    assert.deepEqual(r.second, []);
    assert.equal(loadState(dir).tasks[T1].state, 'READY');
  });
  test('INV-62 lock release <T> (a held lock)', async () => {
    const dir = project();
    acquire(dir);
    const r = await twice(dir, () => lockCmd({ root: dir, args: ['release', T1], flags: {}, out: OUT }));
    assert.deepEqual(r.second, []);
    assert.equal(r.secondError, null, 'the second release reports "not locked" without failing');
  });
  test('INV-63 resume --apply (an IN_PROGRESS task whose lock is gone)', async () => {
    const dir = project();
    acquire(dir);
    removeLock(dir, T1);
    const r = await twice(dir, () => applyResume(dir));
    assert.ok(r.first.includes('.ai-eos/state.json'));
    assert.deepEqual(r.second, []);
    assert.equal(loadState(dir).tasks[T1].state, 'READY');
  });
  test('INV-64 reconcileRecovery and autopilot propose (nothing to reconcile; an envelope to derive)', async () => {
    const dir = project();
    assert.deepEqual((await twice(dir, () => reconcileRecovery(dir))).second, []);
    const r = await twice(dir, () => proposeAutopilot(dir, { config: loadConfig(dir).config }));
    assert.deepEqual(r.first, ['ai-eos.config.json']);
    assert.deepEqual(r.second, []);
  });
  test('INV-65 archive of a COMPLETED workflow: the second run is refused (the new workflow is DRAFT) and changes nothing', async () => {
    const dir = await gateProject();
    dirs.push(dir);
    assert.equal(completeIfPassing(dir).state, 'COMPLETED');
    const archived = loadState(dir).workflow_id;
    const r = await twice(dir, () => archiveCmd({ root: dir, args: [], flags: {}, out: OUT }));
    assert.ok(r.first.some((f) => f.startsWith(`archive/${archived}/`)));
    assert.match(r.secondError?.message ?? '', /is DRAFT, not COMPLETED/);
    assert.deepEqual(r.second, []);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'engineering/archive')), [archived]);
  });
});

describe('INV-65 archive --force is NOT idempotent', () => {
  test('COUNTEREXAMPLE: archive --force twice makes two archives (the second one holds the empty workflow the first one created)', async () => {
    const dir = project();
    const run = () => archiveCmd({ root: dir, args: [], flags: { force: true, reason: 'trace' }, out: OUT });
    const first = loadState(dir).workflow_id;
    await run();
    const second = loadState(dir).workflow_id;
    await run();
    assert.deepEqual(fs.readdirSync(path.join(dir, 'engineering/archive')).sort(), [first, second].sort());
    assert.notEqual(loadState(dir).workflow_id, second);
  });
  test('running `archive --force` twice equals running it once', { todo: 'INV-65: a second `aieos archive --force --reason …` archives the freshly reset (DRAFT, empty) workflow as a second archive directory and issues a third workflow id' }, async () => {
    const dir = project();
    const r = await twice(dir, () => archiveCmd({ root: dir, args: [], flags: { force: true, reason: 'trace' }, out: OUT }));
    assert.equal(r.second.length, 0, `${r.second.length} files differ after the second run`);
  });
});

describe('INV-66 release status moves (exhaustive: 6 statuses x 6 targets)', () => {
  test('applying the same move twice gives the status of applying it once: the repeat is refused, or allowed and leaves the status and version as they are', () => {
    const dir = project();
    const base = snapshotTree(dir);
    const file = path.join(dir, 'engineering/.ai-eos/state.json');
    let accepted = 0;
    let repeatable = 0;
    for (const from of RELEASE_STATUSES) {
      for (const to of RELEASE_STATUSES) {
        restoreTree(dir, base);
        const state = JSON.parse(fs.readFileSync(file, 'utf8'));
        state.release = { status: from, version: '1.0.0', updated_at: null };
        fs.writeFileSync(file, JSON.stringify(state));
        let once;
        try { once = setReleaseStatus(dir, to); } catch { continue; }
        accepted += 1;
        try { setReleaseStatus(dir, to); repeatable += 1; } catch { /* refused: nothing changed */ }
        const after = loadState(dir).release;
        assert.deepEqual([after.status, after.version], [once.status, once.version], `${from} -> ${to} twice`);
      }
    }
    assert.deepEqual([accepted, repeatable], [12, 5], 'a repeat is accepted only for the 5 moves into AWAITING_APPROVAL (re-prepare)');
  });
  test('workflow and task moves: repeating the same target is a no-op that writes no history entry', () => {
    const dir = project();
    setWorkflowState(dir, 'IN_PROGRESS', { actor: 'orchestrator', reason: 'one' });
    setTaskState(dir, T1, 'BLOCKED', { actor: 'orchestrator', reason: 'one' });
    const before = loadState(dir);
    setWorkflowState(dir, 'IN_PROGRESS', { actor: 'orchestrator', reason: 'two' });
    setTaskState(dir, T1, 'BLOCKED', { actor: 'orchestrator', reason: 'two' });
    const afterState = loadState(dir);
    assert.equal(afterState.history.length, before.history.length);
    assert.equal(afterState.tasks[T1].history.length, before.tasks[T1].history.length);
    assert.equal(afterState.state, 'IN_PROGRESS');
  });
});
