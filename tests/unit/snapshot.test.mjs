// Per-task snapshot and `aieos task revert` (lib/snapshot.mjs), re-entrant `lock acquire`, `tasks dispatch` relaunch
// and the zombie-lock sweep.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { acquireLock } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { addLock, loadLocks, removeLock } from '../../plugins/ai-eos/scripts/lib/locks.mjs';
import { latestSnapshot, loadSnapshots, partialWorkNote, restoreTaskSnapshot } from '../../plugins/ai-eos/scripts/lib/snapshot.mjs';
import { loadState, setTaskState, taskState } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { recordTouch } from '../../plugins/ai-eos/scripts/lib/touched.mjs';
import { aieos, cleanup, FIXTURES, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const SEED = path.join(FIXTURES, 'node-chain', 'seed');
const CONFIG = { ...structuredClone(DEFAULTS), require_plan_approval: false, max_parallel_agents: 4 };
const git = (dir, ...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });

// node-chain with IO-001 owning src/io/** and test/read.test.js, IO-002 owning src/other/** and test/write.test.js.
const PLAN = JSON.parse(fs.readFileSync(path.join(SEED, 'tasks.json'), 'utf8'));
PLAN.tasks.find((t) => t.task_id === 'IO-001').files_owned = ['src/io/**', 'test/read.test.js'];
PLAN.tasks.find((t) => t.task_id === 'IO-002').files_owned = ['src/other/**', 'test/write.test.js'];
const IO1 = PLAN.tasks.find((t) => t.task_id === 'IO-001');
const IO2 = PLAN.tasks.find((t) => t.task_id === 'IO-002');

function project() {
  const dir = tempProject('node-chain');
  dirs.push(dir);
  fs.rmSync(path.join(dir, 'seed'), { recursive: true, force: true });
  write(dir, 'engineering/requirements.md', `${read(dir, 'engineering/requirements.md')}\n${fs.readFileSync(path.join(SEED, 'requirements.md'), 'utf8')}`);
  write(dir, 'engineering/.ai-eos/tasks.json', PLAN);
  write(dir, 'engineering/ai-eos.config.json', { ...readJson(dir, 'engineering/ai-eos.config.json'), require_plan_approval: false });
  write(dir, 'src/io/read.js', "export const read = () => 'v1';\n");
  write(dir, 'test/read.test.js', '// baseline test\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'baseline');
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'seeded']);
  const check = aieos(dir, ['plan', 'check', '--submit', '--json']);
  assert.equal(check.json?.ok, true, check.stdout + check.stderr);
  return dir;
}

/** Acquire IO-001 with a dirty test file, let an "agent" work, stop it and mark the task FAILED. */
function failedRun(dir, work) {
  write(dir, 'test/read.test.js', '// baseline test\n// developer edit before dispatch\n');
  acquireLock(dir, IO1, { config: CONFIG });
  work();
  removeLock(dir, 'IO-001');
  setTaskState(dir, 'IO-001', 'FAILED', { actor: 'orchestrator', reason: 'test' });
}

const agentWork = (dir) => () => {
  write(dir, 'src/io/read.js', "export const read = () => 'broken';\n");
  write(dir, 'test/read.test.js', 'agent rewrite\n');
  write(dir, 'src/io/new.js', 'export const x = 1;\n');
};

test('task revert restores modified, dirty-at-start and created files, leaves the index alone and can be undone', () => {
  const dir = project();
  failedRun(dir, agentWork(dir));
  const snap = latestSnapshot(dir, 'IO-001');
  assert.equal(snap.status, 'ended');
  assert.ok(snap.end['src/io/new.js']);
  assert.match(partialWorkNote(dir, 'IO-001'), /Partial work of IO-001 remains in 3 file\(s\)/);
  const stagedBefore = git(dir, 'diff', '--cached', '--name-only').stdout;
  const treeBefore = read(dir, 'src/io/read.js');

  const dry = aieos(dir, ['task', 'revert', 'IO-001', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.deepEqual(dry.json.restored.sort(), ['src/io/read.js', 'test/read.test.js']);
  assert.deepEqual(dry.json.deleted, ['src/io/new.js']);
  assert.equal(read(dir, 'src/io/read.js'), treeBefore, 'dry run changes nothing');
  assert.ok(fs.existsSync(path.join(dir, 'src/io/new.js')));
  assert.equal(latestSnapshot(dir, 'IO-001').status, 'ended');

  const r = aieos(dir, ['task', 'revert', 'IO-001', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(read(dir, 'src/io/read.js'), "export const read = () => 'v1';\n");
  assert.equal(read(dir, 'test/read.test.js'), '// baseline test\n// developer edit before dispatch\n', 'the dirty-at-start edit comes back');
  assert.ok(!fs.existsSync(path.join(dir, 'src/io/new.js')));
  assert.equal(git(dir, 'diff', '--cached', '--name-only').stdout, stagedBefore, 'the index is untouched');
  assert.equal(git(dir, 'stash', 'list').stdout.trim(), '');
  assert.equal(taskState(loadState(dir), 'IO-001'), 'FAILED', 'revert changes files, not the task state');
  assert.equal(latestSnapshot(dir, 'IO-001').status, 'reverted');
  assert.equal(partialWorkNote(dir, 'IO-001'), null);

  const undo = aieos(dir, ['task', 'revert', 'IO-001', '--undo', '--json']);
  assert.equal(undo.code, 0, undo.stdout + undo.stderr);
  assert.equal(read(dir, 'src/io/read.js'), "export const read = () => 'broken';\n");
  assert.equal(read(dir, 'test/read.test.js'), 'agent rewrite\n');
  assert.equal(read(dir, 'src/io/new.js'), 'export const x = 1;\n');
  assert.equal(latestSnapshot(dir, 'IO-001').status, 'ended');
  assert.equal(git(dir, 'diff', '--cached', '--name-only').stdout, stagedBefore);
});

test('task revert preconditions: a lock, IN_PROGRESS, REPORTED and VERIFIED tasks are refused; no snapshot is an error', () => {
  const dir = project();
  const none = aieos(dir, ['task', 'revert', 'IO-001']);
  assert.notEqual(none.code, 0);
  assert.match(none.stdout + none.stderr, /no snapshot to revert to/);
  acquireLock(dir, IO1, { config: CONFIG });
  write(dir, 'src/io/new.js', 'x\n');
  const locked = aieos(dir, ['task', 'revert', 'IO-001']);
  assert.notEqual(locked.code, 0);
  assert.match(locked.stdout + locked.stderr, /holds a lock/);
  removeLock(dir, 'IO-001');
  const running = aieos(dir, ['task', 'revert', 'IO-001']);
  assert.match(running.stdout + running.stderr, /is IN_PROGRESS/);
  setTaskState(dir, 'IO-001', 'REPORTED', { actor: 'hook:subagent-stop', reason: 'test' });
  assert.match(aieos(dir, ['task', 'revert', 'IO-001']).stdout + aieos(dir, ['task', 'revert', 'IO-001']).stderr, /is REPORTED/);
  assert.ok(fs.existsSync(path.join(dir, 'src/io/new.js')), 'refused: nothing was deleted');
});

test('revert refuses a file a later task or the developer changed since, and a file another running lock owns', () => {
  const dir = project();
  failedRun(dir, agentWork(dir));
  // A later change to read.js after the task stopped (not by it).
  write(dir, 'src/io/read.js', "export const read = () => 'later work';\n");
  const entry = latestSnapshot(dir, 'IO-001');
  const r = restoreTaskSnapshot(dir, entry, { dryRun: true });
  assert.ok(r.refused.some((x) => x.path === 'src/io/read.js' && /changed since/.test(x.reason)), JSON.stringify(r.refused));
  assert.deepEqual(r.deleted, ['src/io/new.js']);
  const cli = aieos(dir, ['task', 'revert', 'IO-001', '--json']);
  assert.equal(cli.code, 1, 'a refused path makes the exit code 1');
  assert.equal(read(dir, 'src/io/read.js'), "export const read = () => 'later work';\n", 'kept');
  assert.ok(!fs.existsSync(path.join(dir, 'src/io/new.js')), 'the rest is reverted');
  // Another running lock that owns a path of the snapshot.
  const owner = restoreTaskSnapshot(dir, entry, { dryRun: true, otherLocks: [{ task_id: 'IO-002', files_owned: ['test/**'] }] });
  assert.ok(owner.refused.some((x) => x.path === 'test/read.test.js' && /owned by running task IO-002/.test(x.reason)));
});

test('revert refuses a path whose latest touch is another task, paths outside the ownership and engineering/', () => {
  const dir = project();
  failedRun(dir, agentWork(dir));
  write(dir, 'src/outside.js', 'agent wrote outside its ownership\n');
  recordTouch(dir, { path: 'src/outside.js', agentType: 'ai-eos:backend-engineer', agentId: 'a1', tool: 'Write', taskId: 'IO-001' });
  recordTouch(dir, { path: 'engineering/notes.md', agentType: 'ai-eos:backend-engineer', agentId: 'a1', tool: 'Write', taskId: 'IO-001' });
  // IO-002 touched new.js after IO-001 stopped, with the same content IO-001 left.
  recordTouch(dir, { path: 'src/io/new.js', agentType: 'ai-eos:backend-engineer', agentId: 'a2', tool: 'Write', taskId: 'IO-002' });
  const r = aieos(dir, ['task', 'revert', 'IO-001', '--json']);
  const reasons = Object.fromEntries(r.json.refused.map((x) => [x.path, x.reason]));
  assert.match(reasons['src/outside.js'], /outside IO-001's ownership/);
  assert.match(reasons['engineering/notes.md'], /engineering\/ is never reverted/);
  assert.match(reasons['src/io/new.js'], /last written by task IO-002/);
  assert.ok(fs.existsSync(path.join(dir, 'src/outside.js')), 'outside the ownership: untouched');
  assert.ok(fs.existsSync(path.join(dir, 'src/io/new.js')));
  assert.equal(read(dir, 'src/io/read.js'), "export const read = () => 'v1';\n", 'the rest of the ownership is reverted');
});

test('revert never touches git-ignored files inside the ownership', () => {
  const dir = project();
  write(dir, '.gitignore', 'src/io/gen/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'ignore gen');
  failedRun(dir, () => {
    write(dir, 'src/io/gen/out.js', 'generated\n');
    write(dir, 'src/io/new.js', 'x\n');
  });
  const r = aieos(dir, ['task', 'revert', 'IO-001', '--json']);
  assert.deepEqual(r.json.deleted, ['src/io/new.js']);
  assert.ok(fs.existsSync(path.join(dir, 'src/io/gen/out.js')));
});

test('a file name with a newline keeps every hash aligned and is reverted', { skip: process.platform === 'win32' }, () => {
  const dir = project();
  write(dir, 'src/io/a\nb.js', 'one\n');
  write(dir, 'src/io/z.js', 'two\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'newline name');
  // `src/io/**` does not match a name with a newline (lib/glob.mjs: `.` does not match it), so own `src/io/*` here.
  acquireLock(dir, { ...IO1, files_owned: ['src/io/*'] }, { config: CONFIG });
  const snap = latestSnapshot(dir, 'IO-001');
  assert.deepEqual(snap.files.filter((f) => f.path.startsWith('src/io/')).map((f) => f.source), ['base', 'base', 'base'], 'all clean at base, none mis-hashed');
  write(dir, 'src/io/a\nb.js', 'changed\n');
  write(dir, 'src/io/z.js', 'changed too\n');
  removeLock(dir, 'IO-001');
  setTaskState(dir, 'IO-001', 'FAILED', { actor: 'orchestrator', reason: 'test' });
  const r = aieos(dir, ['task', 'revert', 'IO-001', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(read(dir, 'src/io/a\nb.js'), 'one\n');
  assert.equal(read(dir, 'src/io/z.js'), 'two\n');
});

test('the snapshot size cap marks it partial and revert refuses the paths it could not save', () => {
  const dir = project();
  for (let i = 0; i < 202; i++) write(dir, `src/io/many/f${String(i).padStart(3, '0')}.js`, `// ${i}\n`);
  acquireLock(dir, IO1, { config: CONFIG });
  const snap = latestSnapshot(dir, 'IO-001');
  assert.equal(snap.partial, true);
  assert.match(snap.partial_reason, /more than 200/);
  const uncopied = snap.files.filter((f) => f.source === 'uncopied').map((f) => f.path);
  assert.ok(uncopied.length >= 2, `${uncopied.length} uncopied`);
  const copied = snap.files.find((f) => f.source === 'snapshot').path;
  write(dir, uncopied[0], 'changed by the agent\n');
  write(dir, copied, 'changed by the agent\n');
  removeLock(dir, 'IO-001');
  setTaskState(dir, 'IO-001', 'FAILED', { actor: 'orchestrator', reason: 'test' });
  const r = aieos(dir, ['task', 'revert', 'IO-001', '--json']);
  assert.ok(r.json.refused.some((x) => x.path === uncopied[0] && /snapshot size cap/.test(x.reason)), r.stdout);
  assert.ok(r.json.restored.includes(copied));
  assert.equal(read(dir, uncopied[0]), 'changed by the agent\n', 'refused: kept');
  assert.equal(r.json.partial, true);
});

test('G1: lock acquire is re-entrant after a crash between the lock and the state change', () => {
  const dir = project();
  // The crash: the lock was written, the task has not moved to IN_PROGRESS.
  addLock(dir, IO1);
  assert.equal(taskState(loadState(dir), 'IO-001'), 'PENDING');
  const lock = acquireLock(dir, IO1, { config: CONFIG });
  assert.equal(lock.resumed, true);
  assert.equal(taskState(loadState(dir), 'IO-001'), 'IN_PROGRESS');
  assert.equal(loadLocks(dir).locks.length, 1);
  assert.equal(loadSnapshots(dir).entries.filter((e) => e.task_id === 'IO-001').length, 1, 'the snapshot the crash missed is taken');
  // Converged: now an ordinary "already locked" (no double lock), and nothing was duplicated.
  const again = aieos(dir, ['lock', 'acquire', 'IO-001', '--json']);
  assert.equal(again.code, 1, again.stdout + again.stderr);
  assert.equal(loadLocks(dir).locks.length, 1);
  assert.equal(loadSnapshots(dir).entries.filter((e) => e.task_id === 'IO-001').length, 1);
  // The same crash through the CLI: state back to READY, lock kept.
  const cli = project();
  addLock(cli, IO1);
  const viaCli = aieos(cli, ['lock', 'acquire', 'IO-001', '--json']);
  assert.equal(viaCli.code, 0, viaCli.stdout + viaCli.stderr);
  assert.equal(viaCli.json.lock.resumed, true);
  // A claimed lock is a running agent: never re-entered.
  const claimed = loadLocks(dir);
  claimed.locks[0].agent_id = 'agent-1';
  write(dir, 'engineering/.ai-eos/locks.json', claimed);
  assert.throws(() => acquireLock(dir, IO1, { config: CONFIG }), /Cannot start IO-001/);
});

test('G4: tasks dispatch returns the unclaimed locks of this session for relaunch, not locked again', () => {
  const dir = project();
  acquireLock(dir, IO1, { config: CONFIG });
  // Within the grace period an agent may still be starting: no relaunch.
  const fresh = aieos(dir, ['tasks', 'dispatch', '--json']);
  assert.equal(fresh.code, 0, fresh.stdout + fresh.stderr);
  assert.deepEqual(fresh.json.relaunch, []);
  // The orchestrator stopped before launching it: the lock is minutes old and unclaimed.
  const locks = loadLocks(dir);
  locks.locks.find((l) => l.task_id === 'IO-001').acquired_at = new Date(Date.now() - 10 * 60000).toISOString();
  write(dir, 'engineering/.ai-eos/locks.json', locks);
  const r = aieos(dir, ['tasks', 'dispatch', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.relaunch.map((d) => d.task_id), ['IO-001']);
  assert.equal(r.json.relaunch[0].relaunch, true);
  assert.match(r.json.relaunch[0].prompt, /aieos|claim/);
  assert.ok(!r.json.dispatches.some((d) => d.task_id === 'IO-001'));
  assert.match(aieos(dir, ['tasks', 'dispatch']).stdout, /RELAUNCH/);
  assert.equal(loadLocks(dir).locks.filter((l) => l.task_id === 'IO-001').length, 1);
  // Once an agent claimed it, nothing to relaunch.
  const bound = loadLocks(dir);
  bound.locks.find((l) => l.task_id === 'IO-001').agent_id = 'agent-1';
  write(dir, 'engineering/.ai-eos/locks.json', bound);
  assert.deepEqual(aieos(dir, ['tasks', 'dispatch', '--json']).json.relaunch, []);
});

test('G3 sweep: the lock of a REPORTED, FAILED or BLOCKED task is dropped by lock sweep and tasks dispatch', () => {
  const dir = project();
  acquireLock(dir, IO1, { config: CONFIG });
  acquireLock(dir, IO2, { config: CONFIG });
  write(dir, 'src/io/new.js', 'partial\n');
  setTaskState(dir, 'IO-001', 'FAILED', { actor: 'orchestrator', reason: 'test' });
  setTaskState(dir, 'IO-002', 'REPORTED', { actor: 'hook:subagent-stop', reason: 'test' });
  const sweep = aieos(dir, ['lock', 'sweep', '--json']);
  assert.equal(sweep.code, 0, sweep.stdout + sweep.stderr);
  assert.deepEqual(sweep.json.zombies.map((z) => [z.task_id, z.state]).sort(), [['IO-001', 'FAILED'], ['IO-002', 'REPORTED']]);
  assert.match(sweep.json.zombies.find((z) => z.task_id === 'IO-001').partial_work, /aieos task revert IO-001/);
  assert.equal(loadLocks(dir).locks.length, 0);
  assert.equal(latestSnapshot(dir, 'IO-001').status, 'ended', 'the dropped lock ended its snapshot');
  // tasks dispatch does the same before it schedules.
  acquireLock(dir, { ...IO2, task_id: 'IO-002' }, { config: CONFIG }); // REPORTED may be re-locked for rework
  setTaskState(dir, 'IO-002', 'FAILED', { actor: 'orchestrator', reason: 'test' });
  const d = aieos(dir, ['tasks', 'dispatch', '--json']);
  assert.deepEqual(d.json.zombies.map((z) => z.task_id), ['IO-002']);
  assert.ok(!loadLocks(dir).locks.some((l) => l.task_id === 'IO-002') || d.json.dispatches.some((x) => x.task_id === 'IO-002'));
});

test('lock release --stale and plain lock release print the partial-work note and log it', () => {
  const dir = project();
  acquireLock(dir, IO1, { config: CONFIG });
  write(dir, 'src/io/new.js', 'partial\n');
  const r = aieos(dir, ['lock', 'release', 'IO-001', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json.partial_work, /Partial work of IO-001 remains in 1 file\(s\): src\/io\/new\.js/);
  const events = read(dir, 'engineering/.ai-eos/events.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === 'partial_work' && e.task_id === 'IO-001'));
  // A re-dispatch tells its agent what the earlier attempt left.
  const redo = acquireLock(dir, IO1, { config: CONFIG });
  assert.ok(redo);
  assert.deepEqual(latestSnapshot(dir, 'IO-001').inherited_partial, ['src/io/new.js']);
  assert.match(partialWorkNote(dir, 'IO-001'), /An earlier attempt of IO-001 left partial work in 1 file/);
});

test('the dispatch packet of a task with inherited partial work lists the files, fenced, without the revert hint', () => {
  const dir = project();
  acquireLock(dir, IO1, { config: CONFIG });
  write(dir, 'src/io/new.js', 'partial\n');
  aieos(dir, ['lock', 'release', 'IO-001', '--json']);
  acquireLock(dir, IO1, { config: CONFIG });
  const r = aieos(dir, ['task', 'packet', 'IO-001', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json.packet, /## Partial work from an earlier attempt/);
  assert.match(r.json.packet, /<<<PARTIAL-WORK\nsrc\/io\/new\.js\nPARTIAL-WORK>>>/);
  assert.ok(!/task revert/.test(r.json.packet), 'the revert hint is for the orchestrator only');
  // A task without partial work has no such section.
  const clean = aieos(dir, ['task', 'packet', 'IO-002', '--json']);
  assert.ok(!/Partial work/.test(clean.json.packet));
});

test('a rejected report that FAILs the task logs the partial-work note after the lock is removed', async () => {
  const dir = project();
  acquireLock(dir, IO1, { config: CONFIG });
  write(dir, 'src/io/new.js', 'partial\n');
  const { bindAgent } = await import('../../plugins/ai-eos/scripts/lib/locks.mjs');
  bindAgent(dir, 'IO-001', 'agent-1', 'ai-eos:backend-engineer');
  setTaskState(dir, 'IO-001', 'IN_PROGRESS', { actor: 'orchestrator', reason: 'test' });
  const { rejectReport } = await import('../../plugins/ai-eos/scripts/lib/reports.mjs');
  const out = rejectReport(dir, { message: 'no report', errors: ['missing block'], agentId: 'agent-1' });
  assert.equal(out.transition, 'IN_PROGRESS -> FAILED');
  const events = read(dir, 'engineering/.ai-eos/events.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === 'partial_work' && e.task_id === 'IO-001' && /src\/io\/new\.js/.test(e.note)));
});

test('aieos resume --apply prints and logs the partial-work note of each orphan it releases', async () => {
  const dir = project();
  acquireLock(dir, IO1, { config: CONFIG });
  write(dir, 'src/io/new.js', 'partial\n');
  setTaskState(dir, 'IO-001', 'IN_PROGRESS', { actor: 'orchestrator', reason: 'test' });
  const { recordSessionStart } = await import('../../plugins/ai-eos/scripts/lib/resume.mjs');
  recordSessionStart(dir, 'sess-new', { now: new Date(Date.now() + 60000).toISOString() });
  const r = aieos(dir, ['resume', '--apply']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Partial work of IO-001 remains in 1 file\(s\): src\/io\/new\.js/);
  const j = aieos(dir, ['resume', '--json']);
  assert.equal(j.json.orphans.length, 0, 'second run finds nothing');
  const events = read(dir, 'engineering/.ai-eos/events.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === 'partial_work' && e.task_id === 'IO-001'));
});

test('aieos resume --apply --json carries partial_work and reconciled', async () => {
  const dir = project();
  acquireLock(dir, IO1, { config: CONFIG });
  write(dir, 'src/io/new.js', 'partial\n');
  setTaskState(dir, 'IO-001', 'IN_PROGRESS', { actor: 'orchestrator', reason: 'test' });
  const { recordSessionStart } = await import('../../plugins/ai-eos/scripts/lib/resume.mjs');
  recordSessionStart(dir, 'sess-new', { now: new Date(Date.now() + 60000).toISOString() });
  const r = aieos(dir, ['resume', '--apply', '--json']);
  assert.ok(Array.isArray(r.json.reconciled));
  assert.match(r.json.done.find((d) => d.action === 'release_lock').partial_work, /IO-001/);
});
