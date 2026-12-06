// P07 (470267a): event-log rotation never overwrites a rotated log. Whatever rotated logs already exist (numbers with
// gaps, out of creation order), the full events.jsonl moves to a new number above all of them, every older log keeps its
// content, and readEvents({ all: true }) still returns every event, oldest first (lib/events.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { appendEvent, eventsPath, readEvents, rotatedEventFiles } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { workspace } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { forAll, int, uniqueArray } from '../helpers/prop.mjs';
import { cleanup, tempProject } from '../helpers/env.mjs';

const ROTATE_BYTES = 5 * 1024 * 1024;

let dir;
before(() => { dir = tempProject('node-web', { git: false }); });
after(() => cleanup(dir));

const line = (marker, seq) => `${JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', seq, type: 'marker', marker })}\n`;

test('P07 rotation moves the full log above every existing rotated log and overwrites nothing (15 runs)', () => {
  // Up to 9 existing rotated logs (fewer than the 10 kept, so none is pruned), numbered 1..30 with gaps.
  forAll(uniqueArray(int(1, 30), { maxLength: 9 }), (numbers) => {
    const dot = workspace(dir).dot;
    for (const f of rotatedEventFiles(dir)) fs.rmSync(f);
    const current = eventsPath(dir);
    fs.rmSync(current, { force: true });
    // Rotated logs written in generation order (not numeric order), each with its own marker.
    for (const n of numbers) fs.writeFileSync(`${dot}/events.${n}.jsonl`, line(`rotated-${n}`, 1));
    // The current log: a marker, then padding past the rotation size (sparse zero bytes, skipped as a corrupt line).
    fs.writeFileSync(current, line('current', 1));
    fs.truncateSync(current, ROTATE_BYTES + 10);
    const event = appendEvent(dir, 'marker', { marker: 'new' });
    assert.ok(event, 'the event was written');
    for (const n of numbers) {
      assert.equal(fs.readFileSync(`${dot}/events.${n}.jsonl`, 'utf8'), line(`rotated-${n}`, 1), `events.${n}.jsonl was overwritten`);
    }
    const top = Math.max(0, ...numbers);
    assert.ok(fs.readFileSync(`${dot}/events.${top + 1}.jsonl`, 'utf8').startsWith(line('current', 1)), 'the full log moved above every existing one');
    const markers = readEvents(dir, { all: true }).filter((e) => e.type === 'marker').map((e) => e.marker);
    const expected = [...[...numbers].sort((a, b) => a - b).map((n) => `rotated-${n}`), 'current', 'new'];
    assert.deepEqual(markers, expected);
  }, { runs: 15, shrinkBudget: 40 });
});
