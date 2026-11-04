// Unit tests: the capacity view of `aieos report timing` (queue wait, model use, spill-down, settle batches)
// and event-log rotation that keeps every rotated log instead of overwriting events.1.jsonl.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { appendEvent, eventsPath, readEvents, rotatedEventFiles } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { capacityTiming, renderTiming } from '../../plugins/ai-eos/scripts/lib/timing.mjs';
import { cleanup, tempProject } from '../helpers/env.mjs';

let dir;
before(() => { dir = tempProject('node-web'); });
after(() => cleanup(dir));

const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const at = (sec) => new Date(T0 + sec * 1000).toISOString();
const line = (sec, type, fields) => JSON.stringify({ ts: at(sec), seq: 0, type, ...fields });

function writeEvents(lines) {
  const file = eventsPath(dir);
  fs.writeFileSync(file, `${lines.map((l, i) => l.replace('"seq":0', `"seq":${i + 1}`)).join('\n')}\n`);
}

test('capacityTiming: queue wait by cause, spill routes, model use and settle batches', () => {
  writeEvents([
    line(0, 'held_by_model', { tasks: [{ task_id: 'T-1', model: 'sonnet', cap: 5 }], scheduling: 'rolling' }),
    line(0, 'blocked_by_overlap', { tasks: [{ task_id: 'T-2', conflicts_with: ['T-9'] }], scheduling: 'rolling' }),
    line(30, 'dispatch', { task_id: 'T-2', model: 'sonnet' }),
    line(60, 'dispatch', { task_id: 'T-1', model: 'sonnet' }),
    line(60, 'dispatch', { task_id: 'T-3', model: 'haiku', spilled_from: 'sonnet' }),
    line(60, 'spilled', { tasks: [{ task_id: 'T-3', from: 'sonnet', to: 'haiku', cap: 5 }], scheduling: 'rolling' }),
    // Held but never dispatched: not a wait. Dispatched before it was held (a re-dispatch): not a wait either.
    line(70, 'held_by_model', { tasks: [{ task_id: 'T-4', model: 'opus', cap: 5 }], scheduling: 'rolling' }),
    line(80, 'held_by_model', { tasks: [{ task_id: 'T-2', model: 'sonnet', cap: 5 }], scheduling: 'rolling' }),
    line(90, 'settle', { settled: ['T-1', 'T-2'], needs_attention: ['T-3'], skipped: [], checks: 2 }),
  ]);
  const cap = capacityTiming(dir, [
    { task_id: 'T-1', model: 'sonnet', agent_ms: 1000 },
    { task_id: 'T-3', model: 'sonnet', agent_ms: 2000 },
    { task_id: 'T-5', model: 'opus', agent_ms: null },
  ]);
  assert.equal(cap.queue.tasks, 2);
  assert.equal(cap.queue.total_wait_ms, 90_000);
  assert.equal(cap.queue.max_wait_ms, 60_000);
  assert.deepEqual(cap.queue.by_cause, { model_cap: { tasks: 1, total_wait_ms: 60_000 }, ownership: { tasks: 1, total_wait_ms: 30_000 } });
  assert.deepEqual(cap.spilled, { count: 1, by_route: { 'sonnet→haiku': 1 } });
  assert.deepEqual(cap.by_model, { sonnet: { tasks: 1, agent_ms: 1000 }, haiku: { tasks: 1, agent_ms: 2000 } });
  assert.deepEqual(cap.settle, { batches: 1, settled: 2, needs_attention: 1 });
});

test('capacityTiming: no events gives an empty, well-formed summary', () => {
  fs.rmSync(eventsPath(dir), { force: true });
  const cap = capacityTiming(dir, []);
  assert.equal(cap.queue.tasks, 0);
  assert.equal(cap.spilled.count, 0);
  assert.deepEqual(cap.by_model, {});
  assert.equal(cap.settle.batches, 0);
});

test('renderTiming prints the capacity lines only when there is something to say', () => {
  const base = { workflow: { state: 'IN_PROGRESS', elapsed_ms: 1000 }, stages: {}, concurrency: {}, tasks: [], checks: [], adhoc_agents: [], speculative: null, prompts: { count: 0, by_actor: {}, last: [] } };
  const quiet = renderTiming({ ...base, capacity: { queue: { tasks: 0, total_wait_ms: 0, max_wait_ms: 0, by_cause: {} }, spilled: { count: 0, by_route: {} }, by_model: {}, settle: { batches: 0, settled: 0, needs_attention: 0 } } });
  assert.doesNotMatch(quiet, /Spill-down|Queue:|Model use|Batch verification/);
  const busy = renderTiming({
    ...base,
    capacity: {
      queue: { tasks: 2, total_wait_ms: 90_000, max_wait_ms: 60_000, by_cause: { model_cap: { tasks: 1, total_wait_ms: 60_000 }, ownership: { tasks: 1, total_wait_ms: 30_000 } } },
      spilled: { count: 1, by_route: { 'sonnet→haiku': 1 } },
      by_model: { haiku: { tasks: 1, agent_ms: 2000 } },
      settle: { batches: 1, settled: 2, needs_attention: 1 },
    },
  });
  assert.match(busy, /Model use/);
  assert.match(busy, /Spill-down: 1 task\(s\) ran on a cheaper model/);
  assert.match(busy, /Queue: 2 ready task\(s\) waited 1m30s in total, longest 1m00s \(model cap: 1 task\(s\), 1m00s; file ownership: 1 task\(s\), 30s\)/);
  assert.match(busy, /Batch verification: 1 settle run\(s\) settled 2 task\(s\); 1 needed attention/);
});

test('rotation never overwrites: the next full log becomes events.2.jsonl and readEvents({all}) reads them oldest first', () => {
  const file = eventsPath(dir);
  const dot = path.dirname(file);
  for (const f of rotatedEventFiles(dir)) fs.rmSync(f, { force: true });
  const big = (marker) => {
    const l = `${JSON.stringify({ ts: at(0), seq: 1, type: 'tool', summary: marker + 'x'.repeat(1000) })}\n`;
    return l.repeat(Math.ceil((5 * 1024 * 1024) / l.length) + 10);
  };
  fs.writeFileSync(file, big('first-'));
  appendEvent(dir, 'state', { from: 'A', to: 'B', actor: 't', reason: '' }); // rotates to events.1.jsonl
  fs.appendFileSync(file, big('second-'));
  appendEvent(dir, 'state', { from: 'C', to: 'D', actor: 't', reason: '' }); // rotates to events.2.jsonl
  try {
    assert.deepEqual(rotatedEventFiles(dir).map((f) => path.basename(f)), ['events.1.jsonl', 'events.2.jsonl']);
    assert.match(fs.readFileSync(path.join(dot, 'events.1.jsonl'), 'utf8').slice(0, 200), /first-/);
    assert.equal(readEvents(dir, { types: ['state'] }).map((e) => e.from).join(), 'C');
    assert.equal(readEvents(dir, { types: ['state'], all: true }).map((e) => e.from).join(), 'A,C');
  } finally {
    for (const f of rotatedEventFiles(dir)) fs.rmSync(f, { force: true });
    fs.rmSync(file, { force: true });
  }
});
