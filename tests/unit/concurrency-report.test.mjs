// PAR-17: `aieos report timing` concurrency per stage — avg/peak/solo from `agent` events on a
// fixture event log, a serial stage flagged, human-wait stages never flagged, and the fallback to
// task dispatch/report timestamps for workflows recorded before the SubagentStart hook existed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { agentIntervals, buildTiming, renderTiming, stageConcurrency, taskIntervals } from '../../plugins/ai-eos/scripts/lib/timing.mjs';
import { aieos, cleanup, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const NOW = at(35);
const M = 60000;

const HISTORY = [
  { at: at(0), from: null, to: 'DRAFT', actor: 'engine:init', reason: 'init' },
  { at: at(1), from: 'DRAFT', to: 'ANALYZING', actor: 'orchestrator', reason: '' },
  { at: at(11), from: 'ANALYZING', to: 'AWAITING_APPROVAL', actor: 'orchestrator', reason: '' },
  { at: at(21), from: 'AWAITING_APPROVAL', to: 'IN_PROGRESS', actor: 'human', reason: '' },
  { at: at(31), from: 'IN_PROGRESS', to: 'VERIFYING', actor: 'orchestrator', reason: '' },
];

let seq = 0;
const ev = (min, action, agent_id, agent_type = 'ai-eos:backend-engineer', extra = {}) => ({ ts: at(min), seq: ++seq, type: 'agent', action, agent_type, agent_id, ...extra });
const EVENTS = [
  ev(2, 'start', 'a1', 'ai-eos:codebase-analyst'), // ANALYZING: one agent 2m→8m, alone
  ev(8, 'stop', 'a1', 'ai-eos:codebase-analyst'),
  ev(12, 'start', 'e1', 'ai-eos:reviewer'), // inside AWAITING_APPROVAL: never flagged
  ev(13, 'stop', 'e1', 'ai-eos:reviewer'),
  ev(22, 'start', 'b1'), // IN_PROGRESS: b1 22→31, c1 23→31 overlap; 21→22 orchestrator only
  ev(23, 'start', 'c1', 'ai-eos:frontend-engineer'),
  ev(25, 'stop', 'ghost'), // stop without start: ignored
  { ts: at(26), seq: ++seq, type: 'tool', tool: 'Bash' }, // other event types ignored
  ev(31, 'stop', 'b1', 'ai-eos:backend-engineer', { task_id: 'BE-001' }),
  ev(31, 'stop', 'c1', 'ai-eos:frontend-engineer', { task_id: 'FE-001' }),
  ev(33, 'start', 'd1', 'ai-eos:qa-engineer'), // VERIFYING: no stop → running until now
];

test('PAR-17 agentIntervals pairs start/stop, runs unmatched starts until now, ignores orphan stops', () => {
  const iv = agentIntervals(EVENTS, NOW);
  assert.deepEqual(iv.map((i) => i.key).sort(), ['a1', 'b1', 'c1', 'd1', 'e1']);
  const d1 = iv.find((i) => i.key === 'd1');
  assert.equal(d1.end, Date.parse(NOW));
});

test('PAR-17 concurrency per stage: avg, peak, solo and the serial flag on a fixture event log', () => {
  const c = stageConcurrency(HISTORY, agentIntervals(EVENTS, NOW), NOW, 'agent_events');
  assert.deepEqual(c.IN_PROGRESS, { wall_ms: 10 * M, agent_ms: 17 * M, avg: 1.7, peak: 2, solo_ms: 1 * M, agents: 2, flag: null, source: 'agent_events' });
  assert.deepEqual(c.ANALYZING, { wall_ms: 10 * M, agent_ms: 6 * M, avg: 0.6, peak: 1, solo_ms: 4 * M, agents: 1, flag: 'serial', source: 'agent_events' });
  assert.equal(c.AWAITING_APPROVAL.agents, 1);
  assert.equal(c.AWAITING_APPROVAL.flag, null, 'human wait is never flagged');
  assert.deepEqual(c.VERIFYING, { wall_ms: 4 * M, agent_ms: 2 * M, avg: 0.5, peak: 1, solo_ms: 2 * M, agents: 1, flag: 'serial', source: 'agent_events' });
  assert.deepEqual(c.DRAFT, { wall_ms: 1 * M, agent_ms: 0, avg: 0, peak: 0, solo_ms: 1 * M, agents: 0, flag: null, source: 'agent_events' });
});

test('PAR-17 a well-parallelised stage with heavy orchestrator-only time is still serial', () => {
  const hist = [{ at: at(0), from: null, to: 'IN_PROGRESS' }];
  const iv = [0, 1, 2].map((k) => ({ key: `x${k}`, start: T0, end: T0 + 4 * M }));
  const c = stageConcurrency(hist, iv, at(10));
  assert.equal(c.IN_PROGRESS.avg, 1.2);
  assert.equal(c.IN_PROGRESS.peak, 3);
  assert.equal(c.IN_PROGRESS.solo_ms, 6 * M);
  assert.equal(c.IN_PROGRESS.flag, 'serial');
  // Back-to-back agents are not concurrent.
  const seqIv = [{ key: 'p', start: T0, end: T0 + 5 * M }, { key: 'q', start: T0 + 5 * M, end: T0 + 10 * M }];
  assert.equal(stageConcurrency(hist, seqIv, at(10)).IN_PROGRESS.peak, 1);
});

test('taskIntervals falls back to IN_PROGRESS spells from task history', () => {
  const state = { tasks: {
    'BE-001': { state: 'VERIFIED', history: [{ at: at(21), to: 'IN_PROGRESS' }, { at: at(30), to: 'REPORTED' }, { at: at(31), to: 'VERIFIED' }] },
    'FE-001': { state: 'IN_PROGRESS', history: [{ at: at(22), to: 'IN_PROGRESS' }] },
    'DB-001': { state: 'READY', history: [{ at: at(5), to: 'READY' }] },
  } };
  const iv = taskIntervals(state, NOW);
  assert.equal(iv.length, 2);
  assert.equal(iv.find((i) => i.task_id === 'BE-001').end, Date.parse(at(30)));
  assert.equal(iv.find((i) => i.task_id === 'FE-001').end, Date.parse(NOW));
});

function seed(dir, { events = true, tasks = null } = {}) {
  const dot = path.join(dir, 'engineering', '.ai-eos');
  const stateFile = path.join(dot, 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.history = HISTORY;
  state.state = 'VERIFYING';
  if (tasks) state.tasks = tasks;
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  const log = path.join(dot, 'events.jsonl');
  fs.writeFileSync(log, events ? `${EVENTS.map((e) => JSON.stringify(e)).join('\n')}\n` : '');
}

test('PAR-17 buildTiming carries concurrency (JSON) and renders the table after Time per stage', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  seed(dir);
  const t = buildTiming(dir, NOW);
  assert.equal(t.concurrency.ANALYZING.flag, 'serial');
  assert.equal(t.concurrency.IN_PROGRESS.peak, 2);
  const text = renderTiming(t);
  const iStages = text.indexOf('Time per stage:');
  const iConc = text.indexOf('Concurrency per stage');
  assert.ok(iStages >= 0 && iConc > iStages, text);
  assert.match(text, /ANALYZING\s+wall\s+10m00s\s+agent\s+6m00s\s+avg\s+0\.60\s+peak\s+1\s+solo\s+4m00s \(40%\)\s+1 agent\(s\)\s+serial/);
  assert.match(text, /IN_PROGRESS\s+wall\s+10m00s\s+agent\s+17m00s\s+avg\s+1\.70\s+peak\s+2\s+solo\s+1m00s \(10%\)\s+2 agent\(s\)\n/);
  assert.match(text, /AWAITING_APPROVAL .*\(human wait\)/);
  assert.doesNotMatch(text, /DRAFT\s+wall/, 'stages with no agents are left out of the table');

  const cli = aieos(dir, ['report', 'timing', '--json']);
  assert.equal(cli.code, 0, cli.stderr);
  assert.equal(cli.json.concurrency.ANALYZING.flag, 'serial');
});

test('older workflows without agent events fall back to task timestamps and say so', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  seed(dir, { events: false, tasks: {
    'BE-001': { state: 'REPORTED', updated_at: at(30), history: [{ at: at(21), from: 'READY', to: 'IN_PROGRESS', actor: 'orchestrator', reason: '' }, { at: at(30), from: 'IN_PROGRESS', to: 'REPORTED', actor: 'hook', reason: '' }] },
  } });
  const t = buildTiming(dir, NOW);
  assert.equal(t.concurrency.IN_PROGRESS.source, 'task_timestamps');
  assert.equal(t.concurrency.IN_PROGRESS.agent_ms, 9 * M);
  assert.equal(t.concurrency.IN_PROGRESS.flag, 'serial');
  assert.match(renderTiming(t), /from task dispatch\/report timestamps/);
});
