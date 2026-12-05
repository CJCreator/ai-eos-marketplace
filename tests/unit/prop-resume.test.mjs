// P11 (c7243d9): sessions joined by /clear or compaction are one process, so the agents any of them started are never
// orphans; only a real restart (startup, resume) makes the earlier sessions' agents candidates (lib/resume.mjs).
// Checked with resumeReport({ force: true }) far in the future, the strongest setting: everything that may be orphaned is.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { appendEvent } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { recordSessionStart, resumeReport } from '../../plugins/ai-eos/scripts/lib/resume.mjs';
import { array, forAll, int, pick, record } from '../helpers/prop.mjs';
import { cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const SESSION = 'engineering/.ai-eos/session.json';
const LOCKS = 'engineering/.ai-eos/locks.json';
const EVENTS = 'engineering/.ai-eos/events.jsonl';

let dir;
let baseLocks;
before(() => {
  dir = tempProject('node-web', { git: false });
  baseLocks = readJson(dir, LOCKS);
});
after(() => cleanup(dir));

const step = record({ source: pick(['clear', 'compact', 'clear', 'startup', 'resume']), agents: int(0, 2) });

/** Play the sessions; returns the agents started per session and the sessions of the last process. */
function play(steps) {
  write(dir, SESSION, {});
  write(dir, EVENTS, '');
  const agents = [];
  let processSessions = [];
  steps.forEach(({ source, agents: n }, i) => {
    const sid = `sess-${i}`;
    recordSessionStart(dir, sid, { source, now: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() });
    processSessions = i > 0 && (source === 'clear' || source === 'compact') ? [...processSessions, sid] : [sid];
    for (let k = 0; k < n; k++) {
      const agentId = `agent-${i}-${k}`;
      appendEvent(dir, 'agent', { action: 'start', agent_id: agentId, agent_type: 'ai-eos:backend-engineer', session_id: sid });
      agents.push({ agentId, sid });
    }
  });
  write(dir, LOCKS, { ...baseLocks, locks: agents.map(({ agentId }, j) => ({
    task_id: `BE-${String(j + 1).padStart(3, '0')}`, agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: [`src/t${j}/**`],
    acquired_at: '2026-01-01T00:00:00.000Z', agent_id: agentId, bound_at: '2026-01-01T00:00:00.000Z',
  })) });
  return { agents, processSessions };
}

test('P11 an agent of the current process is never an orphan; with --force every earlier process\'s agent is (60 runs)', () => {
  forAll(array(step, { minLength: 1, maxLength: 6 }), (steps) => {
    const { agents, processSessions } = play(steps);
    const report = resumeReport(dir, { force: true, now: Date.UTC(2030, 0, 1) });
    const orphaned = new Set(report.orphans.map((o) => o.agent_id));
    for (const { agentId, sid } of agents) {
      if (processSessions.includes(sid)) assert.ok(!orphaned.has(agentId), `${agentId} (started in ${sid}, process ${processSessions.join(',')}) was orphaned`);
      else assert.ok(orphaned.has(agentId), `${agentId} of the earlier process ${sid} was kept under --force`);
    }
  }, { runs: 60 });
});

test('P11 a process joined by more than 20 clears still owns its first agents', { todo: 'PROP: session.json keeps only the last 20 session ids of a process (MAX_PREVIOUS), so after 20 /clear or compactions the agents of the first session count as a previous session: resumeReport({ force: true }) orphans agent-0-0 although its process is still running' }, () => {
  const { agents } = play([{ source: 'startup', agents: 1 }, ...Array.from({ length: 20 }, () => ({ source: 'clear', agents: 0 }))]);
  const report = resumeReport(dir, { force: true, now: Date.UTC(2030, 0, 1) });
  assert.ok(!report.orphans.some((o) => o.agent_id === agents[0].agentId));
});
