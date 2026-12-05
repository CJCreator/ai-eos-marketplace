// P09 (51aa00a): prompt de-duplication (lib/timing.mjs dedupePrompts) drops only Notification lines, at most one per
// guard ask (the dropped lines can be matched one-to-one to guard asks they pair with), keeps every other line in
// order, and drops at least half of what a best pairing would (the greedy pairing is maximal), so a guard ask and its
// Notification line are counted once.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dedupePrompts, pairsWithGuard } from '../../plugins/ai-eos/scripts/lib/timing.mjs';
import { array, forAll, int, oneOf, pick, record } from '../helpers/prop.mjs';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const TOOLS = ['Bash', 'Write', 'Edit', 'mcp__x__y'];
const ACTORS = [null, 'main', 'ai-eos:backend-engineer'];
const line = oneOf(
  record({ source: pick(['guard']), decision: pick(['ask', 'ask', 'park']), tool: pick(TOOLS), agent_type: pick(ACTORS), sec: int(0, 40), command: pick(['rm x', 'git push', 'npm i']) }),
  record({ source: pick(['notification']), tool: pick(TOOLS), agent_type: pick(ACTORS), sec: int(0, 40) }),
);
const toLog = (lines) => lines.map((l) => {
  const at = new Date(T0 + l.sec * 1000).toISOString();
  if (l.source === 'guard') return { at, source: 'guard', decision: l.decision, tool: l.tool, command: l.command, ...(l.agent_type ? { agent_type: l.agent_type } : {}) };
  return { at, source: 'notification', message: `Claude needs your permission to use ${l.tool}`, ...(l.agent_type ? { agent_type: l.agent_type } : {}) };
});

/** Size of a maximum matching between guard asks (left) and notes (right) under `edge`, and whether `notes` can all be matched. */
function matching(guards, notes, edge) {
  const owner = new Map();
  const tryAssign = (g, seen) => {
    for (const n of notes) {
      if (!edge(g, n) || seen.has(n)) continue;
      seen.add(n);
      if (!owner.has(n) || tryAssign(owner.get(n), seen)) { owner.set(n, g); return true; }
    }
    return false;
  };
  let size = 0;
  for (const g of guards) if (tryAssign(g, new Set())) size++;
  return size;
}

test('P09 dedupePrompts drops only paired Notification lines, at most one per guard ask, keeps order, and drops at least half of a best pairing', () => {
  forAll(array(line, { maxLength: 10 }), (lines) => {
    const log = toLog(lines);
    const { prompts, duplicates } = dedupePrompts(log);
    const keptSet = new Set(prompts);
    const dropped = log.filter((p) => !keptSet.has(p));
    assert.equal(dropped.length, duplicates);
    assert.deepEqual(prompts, log.filter((p) => keptSet.has(p)), 'order kept');
    assert.ok(dropped.every((p) => p.source === 'notification'), 'only Notification lines are dropped');
    const guards = log.filter((p) => p.source === 'guard' && p.decision !== 'park');
    const notes = log.filter((p) => p.source === 'notification');
    // At most one per guard ask: every dropped line can be given its own guard ask.
    assert.equal(matching(guards, dropped, pairsWithGuard), dropped.length, 'each dropped line has its own guard ask');
    const best = matching(guards, notes, pairsWithGuard);
    assert.ok(duplicates * 2 >= best, `dropped ${duplicates}, a best pairing has ${best}`);
  }, { runs: 400 });
});

// Pass one pairs the guard ask with its nearest Notification line and returns the guard ids it paired (`paired`, the
// claims the Notification hook writes to prompts-paired.json). Pass two, with those claims, drops nothing more.
test('P09 de-duplicating an already de-duplicated log drops nothing more', () => {
  const log = toLog([
    { source: 'guard', decision: 'ask', tool: 'Bash', agent_type: null, sec: 0, command: 'rm x' },
    { source: 'notification', tool: 'Bash', agent_type: null, sec: 1 },
    { source: 'notification', tool: 'Bash', agent_type: null, sec: 2 },
  ]);
  const first = dedupePrompts(log);
  assert.equal(first.duplicates, 1);
  assert.deepEqual(dedupePrompts(first.prompts, first.paired).prompts, first.prompts);
});

test('P09 with the claims of a first pass, de-duplicating again drops nothing more', () => {
  forAll(array(line, { maxLength: 10 }), (lines) => {
    const log = toLog(lines);
    const first = dedupePrompts(log);
    assert.deepEqual(dedupePrompts(first.prompts, first.paired).prompts, first.prompts);
  }, { runs: 400 });
});
