// Stuck approvals and one-code bulk approval: an approval waiting past the threshold is found, a one-time code covers
// exactly its items, a used or expired code is refused, and `/ai-eos:decide approve-all <CODE>` answers only the items
// of that code with their recommended option (a plan item is never answered by a code).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { openItem } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { bulkCodeFor, stuckItems, takeBulkCode } from '../../plugins/ai-eos/scripts/lib/bulkapprove.mjs';
import { cleanup, hook, readJson, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const MIN = 60000;

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}

/** Backdate an item's created_at so it has waited `minutes`. */
function age(dir, id, minutes) {
  const file = path.join(dir, 'engineering/.ai-eos/inbox.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const it = data.items.find((i) => i.id === id);
  it.created_at = new Date(Date.now() - minutes * MIN).toISOString();
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

const itemsOf = (dir) => readJson(dir, 'engineering/.ai-eos/inbox.json').items;
const statusOf = (dir, id) => itemsOf(dir).find((i) => i.id === id)?.status;
const decide = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });
const message = (r) => r.json?.systemMessage || '';

describe('stuck approvals', () => {
  test('only bulk-kind items that waited past the threshold are stuck', () => {
    const dir = project();
    const p1 = openItem(dir, { kind: 'permission', summary: 'old permission', detail: { tool: 'Bash' } });
    const q1 = openItem(dir, { kind: 'question', summary: 'old question', options: ['yes', 'no'] });
    const plan = openItem(dir, { kind: 'plan', summary: 'old plan', detail: { plan_sha256: 'abc' } });
    const fresh = openItem(dir, { kind: 'permission', summary: 'fresh permission', detail: { tool: 'Bash' } });
    for (const it of [p1, q1, plan]) age(dir, it.id, 45);
    assert.deepEqual(stuckItems(dir), [p1.id, q1.id].sort());
    assert.ok(!stuckItems(dir).includes(fresh.id));
    assert.ok(!stuckItems(dir).includes(plan.id), 'plan items are never bulk-approved');
    assert.deepEqual(stuckItems(dir, { minutes: 60 }), []);
  });
});

describe('one-time codes', () => {
  test('a code covers exactly its set, is reused while live, and is spent once', () => {
    const dir = project();
    const a = openItem(dir, { kind: 'permission', summary: 'a', detail: { tool: 'Bash' } });
    const b = openItem(dir, { kind: 'permission', summary: 'b', detail: { tool: 'Bash' } });
    const first = bulkCodeFor(dir, [a.id, b.id]);
    assert.equal(first.reused, false);
    assert.equal(bulkCodeFor(dir, [b.id, a.id]).code, first.code, 'same set, same live code');
    const taken = takeBulkCode(dir, first.code);
    assert.deepEqual(taken, { ok: true, items: [a.id, b.id].sort() });
    assert.equal(takeBulkCode(dir, first.code).ok, false, 'a code is spent once');
    assert.match(takeBulkCode(dir, first.code).reason, /already used/);
  });

  test('an unknown or expired code is refused', () => {
    const dir = project();
    const a = openItem(dir, { kind: 'permission', summary: 'a', detail: { tool: 'Bash' } });
    const issued = bulkCodeFor(dir, [a.id], { now: Date.now() - 60 * MIN, ttlMinutes: 10 });
    assert.match(takeBulkCode(dir, issued.code).reason, /expired/);
    assert.equal(takeBulkCode(dir, 'ZZ99').ok, false);
  });
});

describe('/ai-eos:decide approve-all', () => {
  test('with a code, answers exactly its items with the recommended option and never a plan item', () => {
    const dir = project();
    const p1 = openItem(dir, { kind: 'permission', summary: 'stuck permission', detail: { tool: 'Bash' } });
    const plan = openItem(dir, { kind: 'plan', summary: 'stuck plan', detail: { plan_sha256: 'abc' } });
    const other = openItem(dir, { kind: 'permission', summary: 'not in the code', detail: { tool: 'Bash' } });
    age(dir, p1.id, 45);
    age(dir, plan.id, 45);
    // A code that (wrongly) names the plan item: the plan must still be left open.
    const { code } = bulkCodeFor(dir, [p1.id, plan.id]);
    const r = decide(dir, `approve-all ${code}`);
    assert.match(message(r), new RegExp(`${p1.id} answered "allow"`));
    assert.equal(statusOf(dir, p1.id), 'answered');
    assert.equal(statusOf(dir, plan.id), 'open', 'plan approval is never answered by a code');
    assert.equal(statusOf(dir, other.id), 'open', 'an item outside the code is untouched');
    assert.match(message(decide(dir, `approve-all ${code}`)), /already used|nothing/);
  });

  test('a wrong code records nothing', () => {
    const dir = project();
    const p1 = openItem(dir, { kind: 'permission', summary: 'stuck', detail: { tool: 'Bash' } });
    age(dir, p1.id, 45);
    bulkCodeFor(dir, [p1.id]);
    const r = decide(dir, 'approve-all ZZ99');
    assert.match(message(r), /refused/);
    assert.equal(statusOf(dir, p1.id), 'open');
  });

  test('without a code it answers every open bulk-kind item with its recommendation, like recommended', () => {
    const dir = project();
    const p1 = openItem(dir, { kind: 'permission', summary: 'one', detail: { tool: 'Bash' } });
    const p2 = openItem(dir, { kind: 'permission', summary: 'two', detail: { tool: 'Bash' } });
    const plan = openItem(dir, { kind: 'plan', summary: 'plan', detail: { plan_sha256: 'abc' } });
    const r = decide(dir, 'approve-all');
    assert.match(message(r), new RegExp(p1.id));
    assert.match(message(r), new RegExp(p2.id));
    assert.equal(statusOf(dir, p1.id), 'answered');
    assert.equal(statusOf(dir, p2.id), 'answered');
    assert.equal(statusOf(dir, plan.id), 'open');
  });
});

describe('approve-all never covers a waiver question', () => {
  test('a waiver question is never stuck, and a code that names it leaves it open', () => {
    const dir = project();
    const waiver = openItem(dir, { kind: 'question', category: 'waiver', summary: 'typecheck does not apply: plain JavaScript', options: ['waive', 'keep'], recommended: 'waive' });
    const perm = openItem(dir, { kind: 'permission', summary: 'stuck permission', detail: { tool: 'Bash' } });
    age(dir, waiver.id, 45);
    age(dir, perm.id, 45);
    assert.deepEqual(stuckItems(dir), [perm.id], 'a waiver question is never announced for bulk approval');
    const { code } = bulkCodeFor(dir, [waiver.id, perm.id]);
    const r = decide(dir, `approve-all ${code}`);
    assert.equal(statusOf(dir, perm.id), 'answered');
    assert.equal(statusOf(dir, waiver.id), 'open', 'only the developer answers a waiver');
    assert.doesNotMatch(message(r), new RegExp(`${waiver.id} answered`));
    const checks = path.join(dir, 'engineering/.ai-eos/evidence');
    assert.ok(!fs.existsSync(checks) || !fs.readdirSync(checks).some((f) => /WAIVER/.test(f)), 'no waiver evidence is recorded');
  });

  test('without a code a waiver question is skipped too', () => {
    const dir = project();
    const waiver = openItem(dir, { kind: 'question', category: 'waiver', summary: 'lint does not apply', options: ['waive', 'keep'], recommended: 'waive' });
    decide(dir, 'approve-all');
    assert.equal(statusOf(dir, waiver.id), 'open');
  });
});

describe('approve-all and recommended never cover a plan-task permission item', () => {
  const planTask = (dir) => openItem(dir, { kind: 'permission', summary: 'BE-001 is outside the autopilot envelope', detail: { task_id: 'BE-001' }, options: ['allow', 'deny'], recommended: 'allow', blocks: ['BE-001'], key: 'plan-task:BE-001' });

  test('never stuck; a code naming it leaves it open', () => {
    const dir = project();
    const t = planTask(dir);
    const perm = openItem(dir, { kind: 'permission', summary: 'stuck permission', detail: { tool: 'Bash' } });
    age(dir, t.id, 45);
    age(dir, perm.id, 45);
    assert.deepEqual(stuckItems(dir), [perm.id]);
    const { code } = bulkCodeFor(dir, [t.id, perm.id]);
    decide(dir, `approve-all ${code}`);
    assert.equal(statusOf(dir, perm.id), 'answered');
    assert.equal(statusOf(dir, t.id), 'open');
  });

  test('recommended and approve-all without a code skip it and name the line to type', () => {
    const dir = project();
    const t = planTask(dir);
    for (const args of ['recommended', 'approve-all']) {
      const r = decide(dir, args);
      assert.equal(statusOf(dir, t.id), 'open');
      assert.match(message(r), new RegExp(`${t.id} \\[permission\\] skipped.*Type /ai-eos:decide ${t.id} allow\\|deny`));
    }
  });
});
