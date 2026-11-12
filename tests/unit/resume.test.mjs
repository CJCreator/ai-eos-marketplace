// `aieos resume`: locks, reservations and IN_PROGRESS tasks a dead Claude Code session left behind are
// found by session (SessionStart -> session.json, SubagentStart -> agent.session_id) and freed with --apply.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { appendEvent, readEvents } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { loadSession, recordSessionStart } from '../../plugins/ai-eos/scripts/lib/resume.mjs';
import { aieos, cleanup, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const LOCKS = 'engineering/.ai-eos/locks.json';
const STATE = 'engineering/.ai-eos/state.json';
const ADHOC = 'engineering/.ai-eos/adhoc.json';
const SESSION = 'engineering/.ai-eos/session.json';
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}

const lock = (task_id, agent_id, acquiredMin, files) => ({
  task_id, agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: [files || `src/${task_id}/**`],
  acquired_at: ago(acquiredMin), agent_id, bound_at: agent_id ? ago(acquiredMin) : null,
});

function setTasks(dir, map) {
  const state = readJson(dir, STATE);
  for (const [id, s] of Object.entries(map)) state.tasks[id] = { state: s, updated_at: ago(30), history: [] };
  write(dir, STATE, state);
}

const start = (dir, agentId, sessionId) => hook('subagent-start', { cwd: dir, hook_event_name: 'SubagentStart', session_id: sessionId, agent_id: agentId, agent_type: 'ai-eos:backend-engineer' });
const sessionStart = (dir, sessionId, source = 'startup') => hook('session-start', { cwd: dir, hook_event_name: 'SessionStart', session_id: sessionId, source });

test('RES-1: session-start records the session; a new id moves the old one to previous; same id is a no-op', () => {
  const dir = project();
  let r = sessionStart(dir, 'sess-A');
  assert.equal(r.code, 0, r.stderr);
  const a = readJson(dir, SESSION);
  assert.equal(a.session_id, 'sess-A');
  assert.deepEqual(a.previous, []);
  sessionStart(dir, 'sess-A', 'compact');
  assert.equal(readJson(dir, SESSION).started_at, a.started_at, 'compact of the same session keeps it');
  r = sessionStart(dir, 'sess-B', 'startup');
  assert.equal(r.code, 0, r.stderr);
  const b = readJson(dir, SESSION);
  assert.equal(b.session_id, 'sess-B');
  assert.equal(b.previous.length, 1);
  assert.equal(b.previous[0].session_id, 'sess-A');
  assert.ok(b.previous[0].ended_at);
  assert.equal(recordSessionStart(dir, 'sess-B').changed, false);
  assert.equal(loadSession(dir).session_id, 'sess-B');
});

test('RES-2: subagent-start records the parent session_id on the agent start event', () => {
  const dir = project();
  start(dir, 'agent-1', 'sess-A');
  const [e] = readEvents(dir, { types: ['agent'] });
  assert.equal(e.session_id, 'sess-A');
  assert.equal(e.agent_id, 'agent-1');
});

test('RES-3: previous-session lock and never-bound old lock are orphaned; current-session locks kept; --apply frees them once', () => {
  const dir = project();
  sessionStart(dir, 'sess-old');
  start(dir, 'agent-old', 'sess-old');
  // The old session dies; a new one starts.
  sessionStart(dir, 'sess-new');
  start(dir, 'agent-new', 'sess-new');
  const started = Date.parse(readJson(dir, SESSION).started_at);
  const before = new Date(started - 5 * 60000).toISOString();
  const later = new Date(started + 1000).toISOString();
  write(dir, LOCKS, { locks: [
    // Stale (idle 120 minutes): a previous session's lock is orphaned only once it is stale or its process is gone.
    { ...lock('BE-001', 'agent-old', 120), acquired_at: before },
    { ...lock('BE-002', 'agent-new', 1), acquired_at: later },
    { ...lock('BE-003', null, 1), acquired_at: before },
    { ...lock('BE-004', null, 1), acquired_at: later },
  ] });
  write(dir, ADHOC, { reservations: [
    { id: 'REVIEW-001', agent: 'code-reviewer', agent_type: 'ai-eos:code-reviewer', reserved_at: before, agent_id: 'agent-old', bound_at: before },
    { id: 'REVIEW-002', agent: 'code-reviewer', agent_type: 'ai-eos:code-reviewer', reserved_at: before, agent_id: null, bound_at: null },
    { id: 'REVIEW-003', agent: 'code-reviewer', agent_type: 'ai-eos:code-reviewer', reserved_at: later, agent_id: 'agent-new', bound_at: later },
  ] });
  setTasks(dir, { 'BE-001': 'IN_PROGRESS', 'BE-002': 'IN_PROGRESS', 'BE-003': 'IN_PROGRESS', 'BE-004': 'IN_PROGRESS', 'BE-009': 'IN_PROGRESS' });

  const dry = aieos(dir, ['resume', '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.session_id, 'sess-new');
  assert.equal(dry.json.applied, false);
  assert.deepEqual(dry.json.orphans.map((o) => o.task_id).sort(), ['BE-001', 'BE-003']);
  assert.equal(dry.json.orphans.find((o) => o.task_id === 'BE-001').agent_id, 'agent-old');
  assert.deepEqual(dry.json.reservations.sort(), ['REVIEW-001', 'REVIEW-002']);
  assert.deepEqual(dry.json.tasks_in_progress_unlocked, ['BE-009']);
  assert.ok(dry.json.actions.length >= 5);
  assert.equal(readJson(dir, LOCKS).locks.length, 4, 'a dry run changes nothing');

  // SessionStart tells the orchestrator about the orphans.
  const hint = sessionStart(dir, 'sess-new', 'resume');
  assert.match(hint.json.hookSpecificOutput.additionalContext, /aieos resume --apply/);

  const applied = aieos(dir, ['resume', '--apply', '--json']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(applied.json.applied, true);
  assert.deepEqual(readJson(dir, LOCKS).locks.map((l) => l.task_id).sort(), ['BE-002', 'BE-004']);
  assert.deepEqual(readJson(dir, ADHOC).reservations.map((r) => r.id), ['REVIEW-003']);
  const tasks = readJson(dir, STATE).tasks;
  assert.equal(tasks['BE-001'].state, 'READY');
  assert.equal(tasks['BE-003'].state, 'READY');
  assert.equal(tasks['BE-009'].state, 'READY');
  assert.equal(tasks['BE-002'].state, 'IN_PROGRESS', 'current-session task untouched');
  assert.equal(tasks['BE-004'].state, 'IN_PROGRESS');
  assert.equal(tasks['BE-001'].history.at(-1).actor, 'orchestrator');
  const lockEvents = readEvents(dir, { types: ['lock'] }).filter((e) => e.action === 'orphaned').map((e) => e.task_id).sort();
  assert.deepEqual(lockEvents, ['BE-001', 'BE-003']);
  const resumes = readEvents(dir, { types: ['resume'] });
  assert.equal(resumes.length, 1);
  assert.deepEqual(resumes[0].released.sort(), ['BE-001', 'BE-003']);
  assert.deepEqual(resumes[0].tasks_ready.sort(), ['BE-001', 'BE-003', 'BE-009']);

  // Idempotent: nothing left, nothing written.
  const again = aieos(dir, ['resume', '--apply', '--json']);
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(again.json.orphans, []);
  assert.deepEqual(again.json.reservations, []);
  assert.deepEqual(again.json.actions, []);
  assert.equal(readEvents(dir, { types: ['resume'] }).length, 1);
  assert.match(aieos(dir, ['resume']).stdout, /Nothing to recover/);
});

test('RES-4: no session.json falls back to the stale rule', () => {
  const dir = project();
  write(dir, LOCKS, { locks: [lock('BE-001', 'agent-x', 120), lock('BE-002', 'agent-y', 1)] });
  setTasks(dir, { 'BE-001': 'IN_PROGRESS', 'BE-002': 'IN_PROGRESS' });
  const r = aieos(dir, ['resume', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.session_id, null);
  assert.deepEqual(r.json.orphans.map((o) => o.task_id), ['BE-001']);
  assert.match(r.json.orphans[0].reason, /stale/);
  const applied = aieos(dir, ['resume', '--apply', '--json']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.deepEqual(readJson(dir, LOCKS).locks.map((l) => l.task_id), ['BE-002']);
  assert.equal(readJson(dir, STATE).tasks['BE-001'].state, 'READY');
});

test('RES-5: an agent without session info (older workflow) falls back to stale; a current-session agent is never released', () => {
  const dir = project();
  sessionStart(dir, 'sess-now');
  appendEvent(dir, 'agent', { action: 'start', agent_type: 'ai-eos:backend-engineer', agent_id: 'agent-legacy' });
  start(dir, 'agent-now', 'sess-now');
  write(dir, LOCKS, { locks: [lock('BE-001', 'agent-legacy', 10), lock('BE-002', 'agent-unknown', 120), lock('BE-003', 'agent-now', 600)] });
  const r = aieos(dir, ['resume', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.orphans.map((o) => o.task_id), ['BE-002'], 'stale unknown released; fresh legacy and current-session (even idle) kept');
  assert.ok(r.json.kept.some((k) => k.task_id === 'BE-003' && /current session/.test(k.reason)));
});

test('RES-6: policy: plain resume is read-only for everyone; --apply is orchestrator-only', () => {
  const AIEOS = aieosScript();
  const ROOT = toPosix(path.resolve('/repo-under-test'));
  const ctx = (actor) => ({ actor, config: structuredClone(DEFAULTS), releaseApproved: false, aieosPath: AIEOS, root: ROOT, toolName: 'Bash', relToRoot: () => null, currentBranch: () => 'x' });
  const main = actorOf(null, null);
  const engineer = actorOf('ai-eos:backend-engineer', 'b1');
  const reviewer = actorOf('ai-eos:code-reviewer', 'r1');
  const cmd = (extra) => `node "${AIEOS}" resume${extra}`;
  for (const actor of [main, engineer, reviewer]) {
    assert.equal(evaluateCommand(cmd(''), ctx(actor)).decision, 'allow', `${actor.kind} resume`);
    assert.equal(evaluateCommand(cmd(' --json'), ctx(actor)).decision, 'allow', `${actor.kind} resume --json`);
  }
  assert.equal(evaluateCommand(cmd(' --apply'), ctx(main)).decision, 'allow');
  assert.equal(evaluateCommand(cmd(' --apply --json'), ctx(main)).decision, 'allow');
  assert.equal(evaluateCommand(cmd(' --apply'), ctx(engineer)).decision, 'deny');
  assert.equal(evaluateCommand(cmd(' --apply'), ctx(reviewer)).decision, 'deny');
  // session.json is an engine record.
  assert.equal(evaluateCommand(`echo x > engineering/.ai-eos/session.json`, { ...ctx(engineer), relToRoot: () => 'engineering/.ai-eos/session.json' }).decision, 'deny');
});

test('RES-7: /clear and compaction keep the process: agents of the earlier session id are never orphaned', () => {
  const dir = project();
  sessionStart(dir, 'sess-a', 'startup');
  start(dir, 'agent-a', 'sess-a');
  // `/clear` gives a new session id in the same process: background agents are still alive.
  sessionStart(dir, 'sess-b', 'clear');
  start(dir, 'agent-b', 'sess-b');
  sessionStart(dir, 'sess-c', 'compact');
  const s = readJson(dir, SESSION);
  assert.deepEqual(s.process, ['sess-a', 'sess-b', 'sess-c']);
  write(dir, LOCKS, { locks: [lock('BE-001', 'agent-a', 1), lock('BE-002', 'agent-b', 1), { ...lock('BE-003', null, 1), acquired_at: s.started_at }] });
  setTasks(dir, { 'BE-001': 'IN_PROGRESS', 'BE-002': 'IN_PROGRESS', 'BE-003': 'IN_PROGRESS' });
  const r = aieos(dir, ['resume', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.orphans, [], JSON.stringify(r.json.orphans));
  assert.ok(r.json.kept.some((k) => k.task_id === 'BE-001' && /same process/.test(k.reason)), JSON.stringify(r.json.kept));
  // A real restart (startup or `claude --resume`) starts a new process: now they are orphans, once they are stale
  // (the test process recorded as their pid is still alive, so staleness is what decides).
  write(dir, LOCKS, { locks: [lock('BE-001', 'agent-a', 120), lock('BE-002', 'agent-b', 120), { ...lock('BE-003', null, 1), acquired_at: s.started_at }] });
  sessionStart(dir, 'sess-d', 'resume');
  const after = aieos(dir, ['resume', '--json']);
  assert.deepEqual(after.json.orphans.map((o) => o.task_id).sort(), ['BE-001', 'BE-002', 'BE-003']);
});
