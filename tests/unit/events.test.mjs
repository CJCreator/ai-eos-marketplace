// Unit tests: the append-only event log (engineering/.ai-eos/events.jsonl) and `aieos events`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { appendEvent, eventsPath, readEvents, summarize } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { aieos, cleanup, tempDir, tempProject } from '../helpers/env.mjs';

let dir;
before(() => { dir = tempProject('node-web'); });
after(() => cleanup(dir));

test('appendEvent writes ts/seq/type and increments seq across calls', () => {
  const file = eventsPath(dir);
  fs.rmSync(file, { force: true });
  const a = appendEvent(dir, 'state', { from: 'DRAFT', to: 'ANALYZING', actor: 'test', reason: 'r' });
  const b = appendEvent(dir, 'lock', { task_id: 'BE-001', action: 'acquired', agent_id: null });
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(a.type, 'state');
  assert.ok(!Number.isNaN(Date.parse(a.ts)));
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[1]), b);
});

test('readEvents filters by since, types and last; corrupt lines are skipped', () => {
  const file = eventsPath(dir);
  fs.rmSync(file, { force: true });
  for (let i = 1; i <= 5; i++) appendEvent(dir, i % 2 ? 'task' : 'check', { n: i });
  fs.appendFileSync(file, '{not json\n\n');
  appendEvent(dir, 'progress', { percent: 10, phase: 'IN_PROGRESS' });
  const all = readEvents(dir);
  assert.deepEqual(all.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(readEvents(dir, { since: 4 }).map((e) => e.seq), [5, 6]);
  assert.deepEqual(readEvents(dir, { types: ['check'] }).map((e) => e.n), [2, 4]);
  assert.deepEqual(readEvents(dir, { types: ['task', 'progress'], last: 2 }).map((e) => e.seq), [5, 6]);
  assert.deepEqual(readEvents(dir, { last: 1 })[0].type, 'progress');
});

test('rotation: a log over 5 MB moves to events.1.jsonl and seq restarts', () => {
  const file = eventsPath(dir);
  const rotated = path.join(path.dirname(file), 'events.1.jsonl');
  fs.rmSync(rotated, { force: true });
  const line = JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', seq: 1, type: 'tool', summary: 'x'.repeat(1000) }) + '\n';
  const big = line.repeat(Math.ceil((5 * 1024 * 1024) / line.length) + 10);
  fs.writeFileSync(file, big);
  assert.ok(fs.statSync(file).size > 5 * 1024 * 1024);
  const e = appendEvent(dir, 'state', { from: 'A', to: 'B', actor: 't', reason: '' });
  assert.equal(e.seq, 1);
  assert.ok(fs.existsSync(rotated));
  assert.ok(fs.statSync(rotated).size > 5 * 1024 * 1024);
  assert.equal(readEvents(dir).length, 1);
  fs.rmSync(rotated, { force: true });
});

test('no workspace: appendEvent returns null and readEvents is empty; summarize trims', () => {
  const empty = tempDir('aieos-noworkspace-');
  try {
    assert.equal(appendEvent(empty, 'state', {}), null);
    assert.deepEqual(readEvents(empty), []);
  } finally {
    cleanup(empty);
  }
  assert.equal(summarize('  a \n b  '), 'a b');
  assert.equal(summarize('y'.repeat(200)).length, 160);
});

test('aieos events list/tail print one line per event and JSON { events }', () => {
  const file = eventsPath(dir);
  fs.rmSync(file, { force: true });
  const r0 = aieos(dir, ['events', 'list']);
  assert.equal(r0.code, 0);
  assert.match(r0.stdout, /No events recorded yet/);
  for (let i = 1; i <= 25; i++) appendEvent(dir, i === 3 ? 'check' : 'task', { task_id: `T-${i}`, from: 'PENDING', to: 'READY', actor: 'test', reason: 'two words' });
  const list = aieos(dir, ['events', 'list', '--type', 'check']);
  assert.equal(list.code, 0);
  assert.equal(list.stdout.trim().split('\n').length, 1);
  assert.match(list.stdout, /^\S+ +3 check +task_id=T-3 from=PENDING to=READY actor=test reason="two words"$/m);
  const tail = aieos(dir, ['events', 'tail', '--json']);
  assert.equal(tail.json.events.length, 20);
  assert.equal(tail.json.events[0].seq, 6);
  const since = aieos(dir, ['events', 'list', '--since', '23', '--last', '1', '--json']);
  assert.deepEqual(since.json.events.map((e) => e.seq), [25]);
  assert.equal(aieos(dir, ['events', 'bogus']).code, 2);
});
