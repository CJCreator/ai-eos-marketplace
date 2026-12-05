// Inbox x tasks (docs/invariants.md, INV-20 .. INV-24). Same model as invariant-task-locks, with inbox items.
//
// Default bound: 1 task, 1 agent instance, 1 inbox item (kind "other", options ok | deny, blocks the task), with the
// workflow moves "orchestrator: AWAITING_APPROVAL" and "human: approve".
// AIEOS_DEEP=1: 2 tasks, 2 agent instances, 2 items, all orchestrator workflow moves (capped at 30000 states). A complete run is a proof for that model only (see the header of
// tests/helpers/engine-model.mjs for what the state key abstracts). Recovery-blocked tasks are not in the model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { run as lockCmd } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { REFUSALS, RUNNABLE_STATES, answerItem, consumeGrant, loadInbox, openItem } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { validateWith } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { loadState, setTaskState, setWorkflowState } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { cleanup } from '../helpers/env.mjs';
import { AGENTS, DEEP, FAST, T1, engineModel, modelProject, planTask } from '../helpers/engine-model.mjs';
import { explore } from '../helpers/explore.mjs';

let m;
let r;

const REFUSED = (i) => REFUSALS.has(String(i.answer?.option || '').toLowerCase());
const openBlocking = (v, id) => v.items.some((i) => i.status === 'open' && i.blocks.includes(id));
const blocked = (v) => m.taskIds.filter((id) => v.tasks[id].state === 'BLOCKED');
const invariants = () => [
  { name: 'INV-20 strict: a BLOCKED task is held by an open inbox item', check: (s) => { const v = m.view(s); const bad = blocked(v).find((id) => !openBlocking(v, id)); return bad ? `${bad} is BLOCKED with no open item` : true; } },
  { name: 'INV-22 every item reference resolves', check: (s) => {
    const inbox = 'inbox.json' in s.files ? JSON.parse(s.files['inbox.json']) : { items: [] };
    for (const it of inbox.items || []) {
      for (const t of it.blocks || []) if (!m.taskIds.includes(t)) return `${it.id} blocks unknown task ${t}`;
      if (it.status === 'answered' && !it.answer?.option) return `${it.id} is answered without an answer`;
      if (it.status === 'open' && it.answer) return `${it.id} is open with an answer`;
      if (it.grant && it.grant.key !== it.key) return `${it.id} grant key mismatch`;
      if (it.feature_grant && !(inbox.grants || []).some((g) => g.id === it.feature_grant)) return `${it.id} names a missing grant`;
    }
    return new Set((inbox.items || []).map((i) => i.id)).size === (inbox.items || []).length || 'duplicate item id';
  } },
  { name: 'INV-70 state.json and tasks.json validate against their schemas; every record file parses', check: (s) => {
    for (const [rel, text] of Object.entries(s.files)) { if (rel.endsWith('.json')) { try { JSON.parse(text); } catch { return `${rel} is not JSON`; } } }
    const errors = [...validateWith('workflow-state', JSON.parse(s.files['state.json'])), ...validateWith('task', JSON.parse(s.files['tasks.json']))];
    return errors.length ? errors[0] : true;
  } },
];

before(() => {
  m = engineModel(DEEP ? { items: 2, workflowMoves: true, agents: AGENTS } : { items: 1, workflowMoves: ['AWAITING_APPROVAL'], agents: [AGENTS[0]], tasks: [planTask(T1, ['src/server/**'])] });
  r = explore({ initial: m.initial, actions: m.actions, invariants: invariants(), key: m.key, maxStates: DEEP ? 30000 : FAST ? 200000 : 60 });
  console.log(`# inbox-tasks model: ${r.states} states, ${r.edges} transitions, depth ${r.depth}, complete ${r.complete}${DEEP ? ' (AIEOS_DEEP, capped at 30000 states)' : ''}`);
});
after(() => m?.close());

const violation = (name) => r.violations.find((v) => v.invariant.startsWith(name)) ?? null;

/** For every state with a BLOCKED task: the labels of the commands that move that task out of BLOCKED. */
function* blockedExits() {
  for (const [k, n] of r.graph.nodes) {
    if (!n.full) continue; // capped run: a state whose successors were cut off says nothing about its exits
    const v = m.view(n.state);
    for (const id of blocked(v)) {
      const exits = n.out.filter((e) => m.view(r.graph.nodes.get(e.to).state).tasks[id].state !== 'BLOCKED').map((e) => e.label);
      yield { k, v, id, exits };
    }
  }
}

describe('inbox x tasks: invariants that hold in every reachable state', () => {
  test('the exploration is complete', { skip: (DEEP || !FAST) && 'capped run (AIEOS_DEEP uses a 30000-state cap; without a memory-backed temp dir the default is capped at 60)' }, () => {
    assert.equal(r.complete, true);
  });
  test('INV-21 no task is stranded in BLOCKED: every state with a BLOCKED task has a command that moves it', () => {
    let seen = 0;
    for (const { k, id, exits } of blockedExits()) {
      seen += 1;
      assert.ok(exits.length > 0, `${id} stranded after: ${r.graph.traceTo(k).join(' ; ')}`);
    }
    assert.ok(seen > 0);
  });
  test('INV-21 the exit is always the manual `task set <T> READY`; an open item or `lock release <T>` is an additional one', () => {
    const kinds = new Set();
    for (const { k, v, id, exits } of blockedExits()) {
      assert.ok(exits.includes(`task set ${id} READY`), r.graph.traceTo(k).join(' ; '));
      for (const e of exits) kinds.add(e.replace(/D-\d+/, 'D-NNN'));
      // While an item that blocks the task is open and the workflow is runnable, answering it "ok" frees the task.
      const open = v.items.find((i) => i.status === 'open' && i.blocks.includes(id));
      if (open && RUNNABLE_STATES.includes(v.workflow)) assert.ok(exits.includes(`decide ${open.id} ok`), r.graph.traceTo(k).join(' ; '));
    }
    console.log(`# commands that take a task out of BLOCKED in the model: ${[...kinds].sort().join(' | ')}`);
  });
  test('INV-22 answering an item never leaves a dangling reference (blocks, answer, grant ids)', () => {
    assert.deepEqual(violation('INV-22')?.trace ?? null, null);
  });
  test('INV-70 (persistence) state.json and tasks.json validate in every reachable state', () => {
    assert.deepEqual(violation('INV-70')?.trace ?? null, null);
  });
  test('INV-23 a refusal (deny) never frees a task: no `decide <D> deny` transition moves a task out of BLOCKED', () => {
    for (const n of r.graph.nodes.values()) {
      const a = m.view(n.state);
      for (const e of n.out.filter((x) => /^decide \S+ deny$/.test(x.label))) {
        const b = m.view(r.graph.nodes.get(e.to).state);
        for (const id of m.taskIds) if (a.tasks[id].state === 'BLOCKED') assert.equal(b.tasks[id].state, 'BLOCKED');
      }
    }
  });
  test('INV-24 no dead end, and "every task VERIFIED, no lock held, no open item" stays reachable from every state', () => {
    assert.deepEqual(r.graph.deadEnds(), []);
    const stuck = r.graph.cannotReach((s) => { const v = m.view(s); return v.locks.length === 0 && m.taskIds.every((id) => v.tasks[id].state === 'VERIFIED'); });
    assert.equal(stuck.length, 0);
  });
});

describe('inbox x tasks: counterexamples', () => {
  test('INV-20 strict fails in one step: a manual block needs no inbox item', () => {
    assert.deepEqual(violation('INV-20 strict')?.trace, [`task set ${T1} BLOCKED`]);
  });
  test('INV-20: an item answered "ok" while the workflow is not runnable leaves its task BLOCKED only until the workflow is runnable again', () => {
    // Shortest such trace in the model: a BLOCKED task, no open item, at least one answered non-refusing item that names it.
    const hit = r.graph.find((s) => { const v = m.view(s); return blocked(v).some((id) => !openBlocking(v, id) && v.items.some((i) => i.status === 'answered' && !i.refused && i.blocks.includes(id))); });
    assert.ok(hit, 'expected the state to be reachable');
    const trace = r.graph.traceTo(hit.key);
    assert.ok(trace.length <= 4, trace.join(' ; '));
    console.log(`# INV-20 trace: ${trace.join(' ; ')}`);
    // In every state where an answer waits for a runnable workflow (the item's deferred mark), the transition back to a
    // runnable state frees the task: no further command is needed.
    let checked = 0;
    for (const [k, n] of r.graph.nodes) {
      const v = m.view(n.state);
      if (RUNNABLE_STATES.includes(v.workflow)) continue;
      for (const id of blocked(v)) {
        // A mark counts only while the task has not moved since the answer (same history length, as the engine checks):
        // a task freed or re-blocked by hand in between keeps its new state.
        const disk = { state: JSON.parse(n.state.files['state.json']), inbox: JSON.parse(n.state.files['inbox.json'] || '{"items":[]}') };
        const length = disk.state.tasks?.[id]?.history?.length ?? 0;
        const live = disk.inbox.items.some((i) => i.status === 'answered' && !REFUSED(i) && (i.deferred || []).some((d) => d.task_id === id && d.history === length));
        if (openBlocking(v, id) || !live) continue;
        if (v.items.some((i) => i.status === 'answered' && i.refused && i.blocks.includes(id))) continue;
        for (const e of n.out) {
          const b = m.view(r.graph.nodes.get(e.to).state);
          if (!RUNNABLE_STATES.includes(b.workflow)) continue;
          checked += 1;
          assert.equal(b.tasks[id].state, 'READY', `${e.label} after ${r.graph.traceTo(k).join(' ; ')}`);
        }
      }
    }
    assert.ok(checked > 0, 'the model never answered an item while the workflow was not runnable');
  });
  test('an answered, non-refusing item frees its BLOCKED task without a further command', async () => {
    const dir = modelProject();
    try {
      const item = openItem(dir, { kind: 'other', summary: 'Decide about the server', blocks: [T1], options: ['ok', 'deny'] });
      setTaskState(dir, T1, 'BLOCKED', { actor: 'orchestrator', reason: `held by ${item.id}` });
      setWorkflowState(dir, 'AWAITING_APPROVAL', { actor: 'orchestrator', reason: 'trace' });
      assert.deepEqual(answerItem(dir, item.id, 'ok', { by: 'dev' }).freed_tasks, []);
      setWorkflowState(dir, 'READY', { actor: 'human', reason: 'trace' });
      assert.equal(loadState(dir).tasks[T1].state, 'READY', `${T1} is still BLOCKED and no item is open`);
      assert.equal(loadInbox(dir).items[0].deferred, undefined, 'the deferred mark is cleared once applied');
    } finally { cleanup(dir); }
  });
  test('INV-20: a deferred answer never frees a task that was refused, re-blocked by hand, or is held by another open item', () => {
    const scenario = (fn) => {
      const dir = modelProject();
      try { return fn(dir); } finally { cleanup(dir); }
    };
    const blockAndPause = (dir, n = 1) => {
      const items = Array.from({ length: n }, (_, i) => openItem(dir, { kind: 'other', summary: `Decide ${i}`, blocks: [T1], options: ['ok', 'deny'] }));
      setTaskState(dir, T1, 'BLOCKED', { actor: 'orchestrator', reason: 'held' });
      setWorkflowState(dir, 'AWAITING_APPROVAL', { actor: 'orchestrator', reason: 'trace' });
      return items;
    };
    // deny: stays BLOCKED (1.11 behaviour).
    scenario((dir) => {
      const [item] = blockAndPause(dir);
      answerItem(dir, item.id, 'deny', { by: 'dev' });
      setWorkflowState(dir, 'READY', { actor: 'human', reason: 'trace' });
      assert.equal(loadState(dir).tasks[T1].state, 'BLOCKED');
    });
    // One of two items answered ok, the other still open: stays BLOCKED until that one is answered too.
    scenario((dir) => {
      const [a, b] = blockAndPause(dir, 2);
      answerItem(dir, a.id, 'ok', { by: 'dev' });
      setWorkflowState(dir, 'READY', { actor: 'human', reason: 'trace' });
      assert.equal(loadState(dir).tasks[T1].state, 'BLOCKED');
      answerItem(dir, b.id, 'ok', { by: 'dev' });
      assert.equal(loadState(dir).tasks[T1].state, 'READY');
    });
    // One ok, one deny: the refusal wins.
    scenario((dir) => {
      const [a, b] = blockAndPause(dir, 2);
      answerItem(dir, a.id, 'ok', { by: 'dev' });
      answerItem(dir, b.id, 'deny', { by: 'dev' });
      setWorkflowState(dir, 'READY', { actor: 'human', reason: 'trace' });
      assert.equal(loadState(dir).tasks[T1].state, 'BLOCKED');
    });
    // The task moved after the answer (freed by hand, then blocked by hand again): the old answer is not re-applied.
    scenario((dir) => {
      const [item] = blockAndPause(dir);
      answerItem(dir, item.id, 'ok', { by: 'dev' });
      setTaskState(dir, T1, 'READY', { actor: 'orchestrator', reason: 'by hand' });
      setTaskState(dir, T1, 'BLOCKED', { actor: 'orchestrator', reason: 'by hand, another reason' });
      setWorkflowState(dir, 'READY', { actor: 'human', reason: 'trace' });
      assert.equal(loadState(dir).tasks[T1].state, 'BLOCKED');
    });
    // Answered while runnable, then blocked by hand (INV-20's second trace), then a pause and an approval: stays BLOCKED.
    scenario((dir) => {
      const item = openItem(dir, { kind: 'other', summary: 'Decide', blocks: [T1], options: ['ok', 'deny'] });
      answerItem(dir, item.id, 'ok', { by: 'dev' });
      setTaskState(dir, T1, 'BLOCKED', { actor: 'orchestrator', reason: 'by hand' });
      setWorkflowState(dir, 'AWAITING_APPROVAL', { actor: 'orchestrator', reason: 'trace' });
      setWorkflowState(dir, 'READY', { actor: 'human', reason: 'trace' });
      assert.equal(loadState(dir).tasks[T1].state, 'BLOCKED');
    });
  });
  test('INV-20 (corrected): in that state `aieos lock release <T>` re-applies the answer and the task is READY', async () => {
    const dir = modelProject();
    try {
      const item = openItem(dir, { kind: 'other', summary: 'Decide about the server', blocks: [T1], options: ['ok', 'deny'] });
      setTaskState(dir, T1, 'BLOCKED', { actor: 'orchestrator', reason: `held by ${item.id}` });
      setWorkflowState(dir, 'AWAITING_APPROVAL', { actor: 'orchestrator', reason: 'trace' });
      answerItem(dir, item.id, 'ok', { by: 'dev' });
      setWorkflowState(dir, 'READY', { actor: 'human', reason: 'trace' });
      await lockCmd({ root: dir, args: ['release', T1], flags: {}, out: { print() {} } });
      assert.equal(loadState(dir).tasks[T1].state, 'READY');
    } finally { cleanup(dir); }
  });
});

describe('INV-22 grants (direct, bounded: one permission item per answer option)', () => {
  let dir;
  before(() => { dir = modelProject(); });
  after(() => cleanup(dir));
  const park = (key) => openItem(dir, {
    kind: 'permission', summary: `Bash ${key}`, options: ['allow', 'allow-similar', 'deny'], key, blocks: [T1],
    similar: { category: 'off_plan', scope: { dir: 'docs' } }, workflowId: loadState(dir).workflow_id,
  });
  test('allow records a one-shot grant for the item key, used exactly once; deny records none', () => {
    const a = park('command:touch docs/a.md');
    answerItem(dir, a.id, 'allow', { by: 'dev' });
    assert.equal(consumeGrant(dir, 'command:touch docs/a.md'), a.id);
    assert.equal(consumeGrant(dir, 'command:touch docs/a.md'), null, 'a one-shot grant is not reusable');
    const d = park('command:touch docs/b.md');
    answerItem(dir, d.id, 'deny', { by: 'dev' });
    assert.equal(consumeGrant(dir, 'command:touch docs/b.md'), null);
  });
  test('allow-similar records a feature grant that the item names and that names the item', () => {
    const s = park('command:touch docs/c.md');
    const answered = answerItem(dir, s.id, 'allow-similar', { by: 'dev', workflowId: loadState(dir).workflow_id });
    const inbox = loadInbox(dir);
    const grant = inbox.grants.find((g) => g.id === answered.feature_grant.id);
    assert.ok(grant);
    assert.equal(grant.from_item, s.id);
    assert.equal(inbox.items.find((i) => i.id === s.id).feature_grant, grant.id);
  });
  test('an item is answered at most once and ids are never reused', () => {
    const x = park('command:touch docs/d.md');
    answerItem(dir, x.id, 'deny', { by: 'dev' });
    assert.throws(() => answerItem(dir, x.id, 'allow', { by: 'dev' }), /already answered/);
    const ids = JSON.parse(fs.readFileSync(path.join(dir, 'engineering/.ai-eos/inbox.json'), 'utf8')).items.map((i) => i.id);
    assert.equal(new Set(ids).size, ids.length);
  });
});
