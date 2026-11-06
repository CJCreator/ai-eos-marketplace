// Unit tests: `aieos report timing --waits` (lib/timing.mjs waitsTiming, 1.11.0). A synthetic event log in a temporary
// workspace with known timings; every bucket is worked out by hand in the comments.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { renderWaits, waitsTiming } from '../../plugins/ai-eos/scripts/lib/timing.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const MIN = 60_000;
const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const iso = (m) => new Date(T0 + m * MIN).toISOString();
const WS = 'engineering/.ai-eos';

let dir;
before(() => {
  dir = tempProject('node-web');
  const st = readJson(dir, `${WS}/state.json`);
  // IN_PROGRESS from minute 0; AWAITING_APPROVAL from 45 to 50; COMPLETED at 50.
  st.state = 'COMPLETED';
  st.history = [
    { at: iso(0), from: null, to: 'IN_PROGRESS', actor: 'test', reason: 'start' },
    { at: iso(45), from: 'IN_PROGRESS', to: 'AWAITING_APPROVAL', actor: 'test', reason: 'a wait' },
    { at: iso(50), from: 'AWAITING_APPROVAL', to: 'COMPLETED', actor: 'test', reason: 'done' },
  ];
  write(dir, `${WS}/state.json`, st);
  const ev = [
    { m: 0, type: 'lock', action: 'acquired', task_id: 'BE-001', agent_id: 'a1' },
    { m: 6, type: 'lock', action: 'released', task_id: 'BE-001', agent_id: 'a1' },
    { m: 6, type: 'tool', tool: 'Bash' },
    { m: 7, type: 'tool', tool: 'Bash' },
    { m: 8, type: 'tool', tool: 'Bash' },
    { m: 20, type: 'lock', action: 'acquired', task_id: 'BE-002', agent_id: 'a2' },
    { m: 30, type: 'lock', action: 'stale', task_id: 'BE-002', agent_id: 'a2' },
    { m: 40, type: 'lock', action: 'released', task_id: 'BE-002', agent_id: 'a2' },
    { m: 41, type: 'stall' },
    { m: 42, type: 'tool', tool: 'Bash' },
  ];
  write(dir, `${WS}/events.jsonl`, ev.map((e, i) => JSON.stringify({ ts: iso(e.m), seq: i + 1, ...e, m: undefined })).join('\n') + '\n');
  // A permission ask parked at 9 and answered at 15 that blocks BE-002.
  write(dir, `${WS}/inbox.json`, {
    items: [{
      id: 'D-001', kind: 'permission', summary: 'Bash npm publish', detail: null, options: ['allow', 'deny'], recommended: 'allow',
      blocks: ['BE-002'], key: null, created_at: iso(9), status: 'answered', answer: { option: 'allow', text: null, by: 'dev', at: iso(15) }, grant: null,
    }],
    grants: [],
  });
});
after(() => cleanup(dir));

test('waitsTiming: the buckets add up to the window and match the hand-worked timings', () => {
  const w = waitsTiming(dir, { now: iso(60) });
  assert.equal(w.window.ms, 50 * MIN, 'the window ends at COMPLETED');
  assert.equal(w.window.completed, true);
  assert.equal(w.workflow_state, 'COMPLETED');
  // agents: lock BE-001 0-6, lock BE-002 20-30.
  assert.equal(w.buckets.agents.minutes, 16);
  // dead_agent: BE-002 stale 30-40.
  assert.equal(w.buckets.dead_agent.minutes, 10);
  // waiting_for_developer: D-001 open 9-15 (no lock), AWAITING_APPROVAL 45-50.
  assert.equal(w.buckets.waiting_for_developer.minutes, 11);
  // idle: gap 8-20 minus the wait 9-15 (8-9 and 15-20), the stall gap 41-42, and the long gap 42-45 to the next wait.
  assert.equal(w.buckets.idle.minutes, 10);
  // orchestrator: short gaps 6-7, 7-8 and 40-41.
  assert.equal(w.buckets.orchestrator.minutes, 3);
  const total = Object.values(w.buckets).reduce((n, b) => n + b.ms, 0);
  assert.equal(total, 50 * MIN, 'every moment falls in exactly one bucket');
  assert.equal(w.buckets.agents.percent, 32);
});

test('waitsTiming: the five longest waits, longest first, with what they waited for', () => {
  const w = waitsTiming(dir, { now: iso(60) });
  assert.equal(w.longest_waits.length, 5);
  assert.deepEqual(w.longest_waits.map((r) => r.bucket), ['dead_agent', 'waiting_for_developer', 'idle', 'waiting_for_developer', 'idle']);
  assert.equal(w.longest_waits[0].minutes, 10);
  assert.equal(w.longest_waits[0].waited_for, 'dead agent on BE-002');
  assert.equal(w.longest_waits[1].waited_for, 'D-001 (permission)');
  assert.equal(w.longest_waits[1].start, iso(9));
  assert.equal(w.longest_waits[3].waited_for, 'state AWAITING_APPROVAL');
  assert.match(w.longest_waits[2].waited_for, /no activity for 12 min after tool/, 'the gap 8-20 after the last tool event');
  assert.match(w.longest_waits[4].waited_for, /idle after a stall/);
});

test('waitsTiming: the window runs to now while the workflow is still running', () => {
  const st = readJson(dir, `${WS}/state.json`);
  const running = { ...st, state: 'IN_PROGRESS', history: st.history.slice(0, 1) };
  write(dir, `${WS}/state.json`, running);
  try {
    const w = waitsTiming(dir, { now: iso(60) });
    assert.equal(w.window.completed, false);
    assert.equal(w.window.ms, 60 * MIN);
    // Only the D-001 wait (9-15): 6 min waiting. The last event is at 42, so 42-60 is idle. Idle = 1 (8-9) + 5 (15-20)
    // + 1 (41-42, after the stall) + 18 (42-60) = 25 min; agents 16, dead 10, orchestrator 3 (6-8 and 40-41).
    assert.equal(w.buckets.waiting_for_developer.minutes, 6);
    assert.equal(w.buckets.idle.minutes, 25);
    assert.equal(w.buckets.agents.minutes + w.buckets.dead_agent.minutes + w.buckets.orchestrator.minutes, 29);
  } finally {
    write(dir, `${WS}/state.json`, st);
  }
});

test('waitsTiming: a parked verify clock is a wait until it is restarted; --waits prints and --json returns the object', () => {
  const ev = fs.readFileSync(path.join(dir, WS, 'events.jsonl'), 'utf8');
  const extra = [
    { ts: iso(16), seq: 100, type: 'clock', action: 'parked', reason: 'blocker open' },
    { ts: iso(18), seq: 101, type: 'clock', action: 'started', budget_minutes: 20, attempt: 2 },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n';
  write(dir, `${WS}/events.jsonl`, ev + extra);
  try {
    const w = waitsTiming(dir, { now: iso(60) });
    // The park 16-18 leaves the idle gap 15-20 (no lock, no open item): 11 + 2 = 13 min waiting. The 18-20 part is
    // followed by the next event (the lock at 20) within 5 min, so it is orchestrator time: idle 10 - 2 - 2 = 6, orchestrator 3 + 2.
    assert.equal(w.buckets.waiting_for_developer.minutes, 13);
    assert.equal(w.buckets.idle.minutes, 6);
    assert.equal(w.buckets.orchestrator.minutes, 5);
    assert.ok(w.longest_waits.some((r) => r.waited_for === 'verify clock parked'));
    const text = aieos(dir, ['report', 'timing', '--waits']);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /Workflow COMPLETED/, 'the usual report is kept');
    assert.match(text.stdout, /Where the time went \(50m00s from /);
    assert.match(text.stdout, /dead_agent/);
    assert.match(text.stdout, /Five longest waits:/);
    const json = aieos(dir, ['report', 'timing', '--json', '--waits']);
    assert.equal(json.code, 0, json.stdout + json.stderr);
    assert.equal(json.json.waits.buckets.dead_agent.minutes, 10);
    assert.ok(Array.isArray(json.json.tasks), 'the timing object is still returned');
    assert.doesNotMatch(aieos(dir, ['report', 'timing']).stdout, /Where the time went/, 'without --waits nothing is added');
  } finally {
    write(dir, `${WS}/events.jsonl`, ev);
  }
});

test('renderWaits: an empty workspace has nothing to attribute', () => {
  const empty = tempProject('node-web', { init: false });
  try {
    assert.equal(renderWaits(waitsTiming(empty, { now: iso(1) })), 'Where the time went waiting: no workflow history yet.');
  } finally {
    cleanup(empty);
  }
});
