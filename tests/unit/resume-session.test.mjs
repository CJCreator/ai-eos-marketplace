// Second-session hijack (1.11.0): a non-stale lock of a live session A is not orphaned by session B's resume and is not
// released by `resume --apply`; `--apply --force` releases it. A previous session whose recorded process is gone
// does lose its non-stale lock. SessionStart in B warns that another session drives the workflow.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { readEvents } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { aieos, cleanup, hook, hookSpawn, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const LOCKS = 'engineering/.ai-eos/locks.json';
const STATE = 'engineering/.ai-eos/state.json';
const SESSION = 'engineering/.ai-eos/session.json';
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}

const lock = (task_id, agent_id, acquiredMin) => ({
  task_id, agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: [`src/${task_id}/**`],
  acquired_at: ago(acquiredMin), agent_id, bound_at: ago(acquiredMin),
});
// SessionStart records the pid of the hook's parent process. `spawned` makes the hook a real child process of this
// test (HJ-3 asserts that pid); otherwise the recorded pid is the parent of this test process, which is alive as well.
const sessionStart = (dir, sessionId, source = 'startup', { spawned = false } = {}) => (spawned ? hookSpawn : hook)('session-start', { cwd: dir, hook_event_name: 'SessionStart', session_id: sessionId, source });
const subagentStart = (dir, agentId, sessionId) => hook('subagent-start', { cwd: dir, hook_event_name: 'SubagentStart', session_id: sessionId, agent_id: agentId, agent_type: 'ai-eos:backend-engineer' });

/** Session A drives BE-001 through a live agent; session B then starts in the same project. */
function twoSessions() {
  const dir = project();
  sessionStart(dir, 'sess-A');
  subagentStart(dir, 'agent-A', 'sess-A');
  write(dir, LOCKS, { locks: [lock('BE-001', 'agent-A', 1)] });
  const st = readJson(dir, STATE);
  st.state = 'IN_PROGRESS';
  st.tasks['BE-001'] = { state: 'IN_PROGRESS', updated_at: ago(1), history: [] };
  write(dir, STATE, st);
  return dir;
}

test('HJ-1: session B does not orphan or release session A\'s live, non-stale lock; --force does', () => {
  const dir = twoSessions();
  const b = sessionStart(dir, 'sess-B', 'startup');
  assert.equal(b.code, 0, b.stderr);
  assert.match(b.json.hookSpecificOutput.additionalContext, /Another session \(sess-A\) is driving this workflow: this session can answer decisions but should not run \/ai-eos:go\./);

  const dry = aieos(dir, ['resume', '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.session_id, 'sess-B');
  assert.deepEqual(dry.json.orphans, []);
  assert.deepEqual(dry.json.other_sessions.map((o) => [o.task_id, o.session_id]), [['BE-001', 'sess-A']]);

  const applied = aieos(dir, ['resume', '--apply', '--json']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(applied.json.applied, true);
  assert.deepEqual(applied.json.done, []);
  assert.deepEqual(readJson(dir, LOCKS).locks.map((l) => l.task_id), ['BE-001'], 'the lock survives --apply');
  assert.equal(readJson(dir, STATE).tasks['BE-001'].state, 'IN_PROGRESS');
  assert.deepEqual(readEvents(dir, { types: ['resume'] }), []);

  const forced = aieos(dir, ['resume', '--apply', '--force', '--json']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.deepEqual(forced.json.orphans.map((o) => o.task_id), ['BE-001']);
  assert.match(forced.json.orphans[0].reason, /forced/);
  assert.deepEqual(readJson(dir, LOCKS).locks, [], '--apply --force releases the lock');
  assert.equal(readJson(dir, STATE).tasks['BE-001'].state, 'READY');
  assert.deepEqual(readEvents(dir, { types: ['resume'] }).map((e) => e.released), [['BE-001']]);
});

test('HJ-2: a previous session whose recorded process is gone loses its non-stale lock without --force', () => {
  const dir = twoSessions();
  sessionStart(dir, 'sess-B', 'startup');
  // Pretend the process of session A has exited: take a pid that no longer exists.
  const gone = spawnSync(process.execPath, ['-e', '0']).pid;
  const session = readJson(dir, SESSION);
  assert.equal(session.previous[0].session_id, 'sess-A');
  session.previous[0].pid = gone;
  write(dir, SESSION, session);

  const r = aieos(dir, ['resume', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.orphans.map((o) => o.task_id), ['BE-001']);
  assert.match(r.json.orphans[0].reason, /process is gone/);
  assert.deepEqual(r.json.other_sessions, []);
});

test('HJ-3: session.json records the pid of the Claude Code process (the hook\'s parent) for the session and its previous entries', () => {
  const dir = project();
  sessionStart(dir, 'sess-P1', 'startup', { spawned: true });
  assert.equal(readJson(dir, SESSION).pid, process.pid, 'the hook is spawned by this test process');
  sessionStart(dir, 'sess-P2', 'startup', { spawned: true });
  const s = readJson(dir, SESSION);
  assert.equal(s.session_id, 'sess-P2');
  assert.equal(s.previous[0].session_id, 'sess-P1');
  assert.equal(s.previous[0].pid, process.pid);
});

test('HJ-4: a dry run with --force lists the previous session\'s non-stale lock as an orphan but changes nothing', () => {
  const dir = twoSessions();
  sessionStart(dir, 'sess-B', 'startup');
  const r = aieos(dir, ['resume', '--force', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.orphans.map((o) => o.task_id), ['BE-001']);
  assert.equal(r.json.applied, false);
  assert.equal(readJson(dir, LOCKS).locks.length, 1);
});
