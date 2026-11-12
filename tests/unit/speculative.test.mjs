// Speculative start (1.9.0, scheduling "speculative"): selection, the simulation on node-chain (S-1), and the
// exact restore of a cancelled dependent's files (S-2).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { acquireLock } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { simulate, simulatePhased } from '../../plugins/ai-eos/scripts/lib/estimate.mjs';
import { loadLocks, removeLock } from '../../plugins/ai-eos/scripts/lib/locks.mjs';
import { computeWaves } from '../../plugins/ai-eos/scripts/lib/plan.mjs';
import { selectDispatchable, speculativeDeps } from '../../plugins/ai-eos/scripts/lib/schedule.mjs';
import { cancelSpeculative, loadSpeculative, reconcileSpeculative, speculativeTiming } from '../../plugins/ai-eos/scripts/lib/speculative.mjs';
import { loadState, setTaskState, taskState } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { aieos, cleanup, FIXTURES, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const SEED = path.join(FIXTURES, 'node-chain', 'seed');
const PLAN = JSON.parse(fs.readFileSync(path.join(SEED, 'tasks.json'), 'utf8'));
const SPEC = { ...structuredClone(DEFAULTS), require_plan_approval: false, scheduling: 'speculative', max_parallel_agents: 4 };
const stateOf = (map) => ({ state: 'IN_PROGRESS', tasks: Object.fromEntries(Object.entries(map).map(([id, s]) => [id, { state: s }])) });

test('node-chain: 8 tasks with a 4-deep dependency chain', () => {
  assert.equal(PLAN.tasks.length, 8);
  const { waves } = computeWaves(PLAN.tasks);
  assert.equal(waves.length, 4);
  waves.forEach((w, i) => assert.ok(w.includes(`TXT-00${i + 1}`), `wave ${i + 1} holds TXT-00${i + 1}`));
});

test('selectDispatchable: speculative adds tasks whose dependencies are REPORTED, after ordinary ones, one level deep', () => {
  const state = stateOf({ 'TXT-001': 'REPORTED', 'IO-001': 'VERIFIED', 'IO-002': 'IN_PROGRESS' });
  const locks = { locks: [{ task_id: 'IO-002', files_owned: ['src/io/write.js', 'test/write.test.js'] }] };
  const rolling = selectDispatchable({ plan: PLAN, state, locks, config: { max_parallel_agents: 4 } });
  assert.deepEqual(rolling.dispatchable, []);
  assert.deepEqual(rolling.speculative, []);
  const spec = selectDispatchable({ plan: PLAN, state, locks, config: { max_parallel_agents: 4, scheduling: 'speculative' } });
  assert.deepEqual(spec.dispatchable.sort(), ['DOC-001', 'TXT-002']);
  assert.deepEqual(spec.speculative.sort(), ['DOC-001', 'TXT-002']);
  // Ordinary candidates come first when slots are scarce.
  const s2 = selectDispatchable({ plan: PLAN, state: stateOf({ 'TXT-001': 'REPORTED' }), locks: { locks: [] }, config: { max_parallel_agents: 3, scheduling: 'speculative' } });
  assert.deepEqual(s2.dispatchable.slice(0, 2).sort(), ['IO-001', 'IO-002']);
  assert.deepEqual(s2.speculative, [s2.dispatchable[2]]);
  // One level deep: TXT-003 may not start on TXT-002's report while TXT-001 is not VERIFIED.
  const deep = speculativeDeps(PLAN, stateOf({ 'TXT-001': 'REPORTED', 'TXT-002': 'REPORTED' }), PLAN.tasks.find((t) => t.task_id === 'TXT-003'));
  assert.equal(deep.ok, false);
  assert.match(deep.reasons[0], /one level deep/);
  // Ownership overlapping a REPORTED dependency holds the task back (the dependency may be reworked).
  const overlap = { tasks: [
    { task_id: 'A', depends_on: [], files_owned: ['src/a/**'] },
    { task_id: 'B', depends_on: ['A'], files_owned: ['src/a/b.js'] },
  ] };
  const ov = selectDispatchable({ plan: overlap, state: stateOf({ A: 'REPORTED' }), locks: { locks: [] }, config: { max_parallel_agents: 2, scheduling: 'speculative' } });
  assert.deepEqual(ov.dispatchable, []);
  assert.deepEqual(ov.blocked_by_overlap, [{ task_id: 'B', conflicts_with: ['A'] }]);
});

test('S-1: on node-chain speculative finishes sooner in the simulation, and a failed dependency re-queues its dependent', () => {
  const base = { plan: PLAN, slots: 4, minutes: DEFAULTS.estimates, verify_minutes: 2 };
  const rolling = simulate({ ...base, scheduling: 'rolling' });
  assert.equal(simulatePhased(base).makespan_ms, rolling.makespan_ms, 'the phased model without speculation is the rolling model');
  const spec = simulate({ ...base, scheduling: 'speculative' });
  assert.ok(spec.makespan_ms < rolling.makespan_ms, `speculative ${spec.makespan_ms} < rolling ${rolling.makespan_ms}`);
  assert.equal(rolling.makespan_ms - spec.makespan_ms, 3 * 2 * 60000, 'one verification saved per chain link after the first');
  assert.ok(spec.speculative_starts >= 3);
  assert.equal(spec.by_task['TXT-002'].speculative, true);
  const failed = simulatePhased({ ...base, speculative: true, fail: ['TXT-002'] });
  assert.deepEqual(failed.cancelled.map((c) => [c.task_id, c.dep]), [['TXT-003', 'TXT-002']]);
  assert.ok(failed.cancelled[0].lost_ms > 0);
  assert.equal(Object.keys(failed.by_task).length, 8, 'every task, the cancelled one included, still finishes');
  assert.ok(failed.by_task['TXT-003'].start_ms >= failed.cancelled[0].at_ms, 're-queued after the cancellation');
  assert.ok(failed.makespan_ms > spec.makespan_ms);
});

function chainProject() {
  const dir = tempProject('node-chain');
  dirs.push(dir);
  fs.rmSync(path.join(dir, 'seed'), { recursive: true, force: true });
  write(dir, 'engineering/requirements.md', `${read(dir, 'engineering/requirements.md')}\n${fs.readFileSync(path.join(SEED, 'requirements.md'), 'utf8')}`);
  write(dir, 'engineering/.ai-eos/tasks.json', PLAN);
  write(dir, 'engineering/ai-eos.config.json', { ...readJson(dir, 'engineering/ai-eos.config.json'), require_plan_approval: false });
  // A baseline commit with TXT-002's test file already present, so restore exercises git, snapshot and delete.
  write(dir, 'test/normalize.test.js', "// baseline\n");
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('add', '-A');
  git('commit', '-qm', 'baseline');
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'seeded']);
  const check = aieos(dir, ['plan', 'check', '--submit', '--json']);
  assert.equal(check.json?.ok, true, check.stdout + check.stderr);
  return dir;
}

function report(dir, id) {
  setTaskState(dir, id, 'IN_PROGRESS', { actor: 'orchestrator', reason: 'test' });
  setTaskState(dir, id, 'REPORTED', { actor: 'hook:subagent-stop', reason: 'test' });
}

const TXT2 = () => PLAN.tasks.find((t) => t.task_id === 'TXT-002');

test('S-2: a cancelled speculative start restores its owned files exactly and goes back to READY', () => {
  const dir = chainProject();
  report(dir, 'TXT-001');
  // Dirty before dispatch: the committed test file holds uncommitted edits (kept by a snapshot).
  write(dir, 'test/normalize.test.js', '// baseline\n// developer edit, not committed\n');
  const before = read(dir, 'test/normalize.test.js');
  const outside = read(dir, 'src/index.js');

  const lock = acquireLock(dir, TXT2(), { config: SPEC });
  assert.deepEqual(lock.speculative, { deps: ['TXT-001'] });
  assert.equal(taskState(loadState(dir), 'TXT-002'), 'IN_PROGRESS');
  const rec = loadSpeculative(dir).entries.at(-1);
  assert.equal(rec.status, 'running');
  assert.deepEqual(rec.files.map((f) => [f.path, f.source]), [['test/normalize.test.js', 'snapshot']]);

  // The agent works: edits the test, creates its module.
  write(dir, 'test/normalize.test.js', 'agent rewrite\n');
  write(dir, 'src/text/normalize.js', 'export const normalize = (w) => w;\n');
  write(dir, 'src/index.js', `${outside}// changed by someone else\n`);

  // TXT-001 fails verification: an unrelated cancel is a no-op, the dependency's cancels TXT-002.
  assert.deepEqual(cancelSpeculative(dir, 'IO-001'), []);
  const [r] = cancelSpeculative(dir, 'TXT-001');
  assert.equal(r.cancelled, true);
  assert.deepEqual(r.restore.restored, ['test/normalize.test.js']);
  assert.deepEqual(r.restore.deleted, ['src/text/normalize.js']);
  assert.deepEqual(r.restore.mismatched, []);
  assert.equal(read(dir, 'test/normalize.test.js'), before, 'restored byte for byte');
  assert.ok(!fs.existsSync(path.join(dir, 'src/text/normalize.js')));
  assert.match(read(dir, 'src/index.js'), /changed by someone else/, 'outside the ownership: untouched');
  assert.equal(taskState(loadState(dir), 'TXT-002'), 'READY');
  assert.equal(loadLocks(dir).locks.length, 0);
  assert.equal(loadSpeculative(dir).entries.at(-1).status, 'cancelled');
  const events = read(dir, 'engineering/.ai-eos/events.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === 'lock' && e.task_id === 'TXT-002' && e.action === 'acquired' && e.speculative === true));
  assert.ok(events.some((e) => e.type === 'lock' && e.task_id === 'TXT-002' && e.action === 'speculative'));
  assert.equal(spawnSync('git', ['stash', 'list'], { cwd: dir, encoding: 'utf8' }).stdout.trim(), '', 'no stash is ever created');
  assert.ok(speculativeTiming(dir).lost_ms >= 0);
  assert.equal(speculativeTiming(dir).cancelled, 1);
});

test('S-2: a clean tracked file comes back from the base commit, also after the dependent REPORTED', () => {
  const dir = chainProject();
  report(dir, 'TXT-001');
  const base = read(dir, 'test/normalize.test.js');
  acquireLock(dir, TXT2(), { config: SPEC });
  assert.equal(loadSpeculative(dir).entries.at(-1).files[0].source, 'base');
  write(dir, 'test/normalize.test.js', 'agent rewrite\n');
  setTaskState(dir, 'TXT-002', 'REPORTED', { actor: 'hook:subagent-stop', reason: 'test' });
  // The dependency goes BLOCKED: the sweep cancels.
  setTaskState(dir, 'TXT-001', 'BLOCKED', { actor: 'engine:recovery', reason: 'test' });
  const r = reconcileSpeculative(dir);
  assert.deepEqual(r.cancelled.map((c) => c.task_id), ['TXT-002']);
  assert.equal(read(dir, 'test/normalize.test.js'), base);
  assert.equal(taskState(loadState(dir), 'TXT-002'), 'READY');
});

test('lock sweep confirms a start once its dependencies are VERIFIED; rolling refuses a speculative start', () => {
  const dir = chainProject();
  report(dir, 'TXT-001');
  acquireLock(dir, TXT2(), { config: SPEC });
  // Without scheduling "speculative" the same start is refused.
  const doc = PLAN.tasks.find((t) => t.task_id === 'DOC-001');
  assert.throws(() => acquireLock(dir, doc, { config: { ...SPEC, scheduling: 'rolling' } }), /Cannot start DOC-001/);
  setTaskState(dir, 'TXT-001', 'VERIFIED', { actor: 'orchestrator', reason: 'test' });
  const sweep = aieos(dir, ['lock', 'sweep', '--json']);
  assert.deepEqual(sweep.json.confirmed, ['TXT-002'], sweep.stdout + sweep.stderr);
  assert.equal(speculativeTiming(dir).confirmed, 1);
  assert.equal(loadLocks(dir).locks.length, 1, 'a confirmed start keeps running');
  // DOC-001's only dependency is VERIFIED now: an ordinary start.
  assert.equal(acquireLock(dir, doc, { config: SPEC }).speculative, undefined);
});

test('lock release <T> --reason speculative reverts and re-queues; without a record it is refused', () => {
  const dir = chainProject();
  report(dir, 'TXT-001');
  acquireLock(dir, TXT2(), { config: SPEC });
  write(dir, 'src/text/normalize.js', 'x\n');
  const list = aieos(dir, ['lock', 'list']);
  assert.match(list.stdout, /⚡TXT-002/);
  const r = aieos(dir, ['lock', 'release', 'TXT-002', '--reason', 'speculative', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.cancelled, true);
  assert.deepEqual(r.json.restore.deleted, ['src/text/normalize.js']);
  assert.equal(taskState(loadState(dir), 'TXT-002'), 'READY');
  const again = aieos(dir, ['lock', 'release', 'TXT-002', '--reason', 'speculative']);
  assert.notEqual(again.code, 0);
  assert.match(again.stdout + again.stderr, /no running speculative start/);
});

test('wiring: opening a recovery item for a dependency cancels its speculative dependent; task done waits for the dependencies', () => {
  const dir = chainProject();
  report(dir, 'TXT-001');
  acquireLock(dir, TXT2(), { config: SPEC });
  write(dir, 'src/text/normalize.js', 'export const normalize = (w) => w;\n');
  report(dir, 'TXT-002');
  // task done refuses TXT-002 while its dependency TXT-001 is only REPORTED.
  const done = aieos(dir, ['task', 'done', 'TXT-002', '--json']);
  assert.notEqual(done.code, 0);
  assert.match(done.stdout + done.stderr, /Dependency TXT-001 is REPORTED/);
  // The agent stopped (its report releases the lock, as subagent-stop does). Then TXT-001's check really fails
  // on the quiet tree and a recovery item opens for it: TXT-002 is cancelled and reverted.
  removeLock(dir, 'TXT-002');
  write(dir, 'test/tokenize.test.js', "import test from 'node:test';\nimport assert from 'node:assert';\ntest('broken', () => assert.equal(1, 2));\n");
  const run = aieos(dir, ['check', 'run', 'CHK-NODE-UNIT', '--json']);
  assert.equal(run.json?.evidence?.verdict, 'FAIL', run.stdout + run.stderr);
  const chk = { check_id: 'CHK-NODE-UNIT' };
  const open = aieos(dir, ['recovery', 'open', '--check', chk.check_id, '--category', 'test', '--json']);
  assert.equal(open.code, 0, open.stdout + open.stderr);
  assert.equal(taskState(loadState(dir), 'TXT-002'), 'READY');
  assert.equal(loadSpeculative(dir).entries.at(-1).status, 'cancelled');
  assert.ok(!fs.existsSync(path.join(dir, 'src/text/normalize.js')));
});

test('S-2: restore is byte-exact under core.autocrlf (git checkout would write CRLF; the raw blob is used)', () => {
  const dir = chainProject();
  // What Windows runners do by default: checkout converts LF to CRLF in the working tree.
  spawnSync('git', ['config', 'core.autocrlf', 'true'], { cwd: dir, encoding: 'utf8' });
  report(dir, 'TXT-001');
  const base = read(dir, 'test/normalize.test.js');
  assert.equal(base, '// baseline\n', 'the working copy holds LF bytes');
  acquireLock(dir, TXT2(), { config: SPEC });
  write(dir, 'test/normalize.test.js', 'agent rewrite\n');
  const [r] = cancelSpeculative(dir, 'TXT-001');
  assert.deepEqual(r.restore.mismatched, []);
  assert.equal(read(dir, 'test/normalize.test.js'), base, 'byte for byte, no CRLF');
});

test('S-2: a cancelled start keeps its lock until the files are back, writes nothing to the git index and records a task snapshot', () => {
  const dir = chainProject();
  report(dir, 'TXT-001');
  acquireLock(dir, TXT2(), { config: SPEC });
  const snap = JSON.parse(read(dir, 'engineering/.ai-eos/snapshots.json')).entries.find((e) => e.task_id === 'TXT-002');
  assert.equal(snap.kind, 'speculative');
  assert.equal(loadSpeculative(dir).entries.at(-1).snapshot_id, snap.id);
  write(dir, 'test/normalize.test.js', 'agent rewrite\n');
  const staged = spawnSync('git', ['diff', '--cached', '--name-only'], { cwd: dir, encoding: 'utf8' }).stdout;
  const [r] = cancelSpeculative(dir, 'TXT-001');
  assert.deepEqual(r.restore.restored, ['test/normalize.test.js']);
  assert.equal(spawnSync('git', ['diff', '--cached', '--name-only'], { cwd: dir, encoding: 'utf8' }).stdout, staged, 'git restore --worktree: the index is untouched');
  assert.equal(JSON.parse(read(dir, 'engineering/.ai-eos/snapshots.json')).entries.filter((e) => e.task_id === 'TXT-002').length, 0, 'a cancelled start drops its snapshot');
});
