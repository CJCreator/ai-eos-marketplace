// Tasks x locks (docs/invariants.md, INV-10 .. INV-17). The model (tests/helpers/engine-model.mjs) runs the shipped
// commands against a temp workspace and tests/helpers/explore.mjs enumerates every reachable state.
//
// Default bound: 2 tasks (FE-001 depends on BE-001), 1 agent instance, no inbox item; commands: lock acquire /
// release / sweep, claim, the four report statuses, an invalid report, task set READY|BLOCKED|PENDING, verify.
// AIEOS_DEEP=1: 2 agent instances, 1 inbox item, and the orchestrator / human workflow moves.
// A complete run is a proof for that model only; the state key abstracts timestamps, histories, reports and snapshots,
// and nothing here interleaves two commands (every command runs to its end: crashes are in invariant-persistence).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { ZOMBIE_STATES } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { run as lockCmd } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { run as taskCmd } from '../../plugins/ai-eos/scripts/cmd/task.mjs';
import { anyOverlap } from '../../plugins/ai-eos/scripts/lib/glob.mjs';
import { RUNNABLE_STATES } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { addLock, loadLocks } from '../../plugins/ai-eos/scripts/lib/locks.mjs';
import { loadState, setWorkflowState } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { cleanup } from '../helpers/env.mjs';
import { AGENTS, DEEP, FAST, T1, T2, engineModel, modelProject, planTask } from '../helpers/engine-model.mjs';
import { explore } from '../helpers/explore.mjs';

const ANCHORED = { anchored: true };
let m;
let r;
let lockedStates;

const lockOf = (v, id) => v.locks.find((l) => l.task === id);
const invariants = () => [
  { name: 'INV-10 at most one lock per task', check: (s) => { const v = m.view(s); return new Set(v.locks.map((l) => l.task)).size === v.locks.length; } },
  { name: 'INV-11 an IN_PROGRESS task holds a lock', check: (s) => { const v = m.view(s); const bad = m.taskIds.find((id) => v.tasks[id].state === 'IN_PROGRESS' && !lockOf(v, id)); return bad ? `${bad} is IN_PROGRESS without a lock` : true; } },
  { name: 'INV-12 strict: a locked task is IN_PROGRESS or in a zombie state', check: (s) => { const v = m.view(s); const bad = v.locks.find((l) => !['IN_PROGRESS', ...ZOMBIE_STATES].includes(v.tasks[l.task].state)); return bad ? `${bad.task} is locked while ${v.tasks[bad.task].state}` : true; } },
  { name: 'INV-12 corrected: a locked task is never REPORTED, VERIFIED or FAILED', check: (s) => { const v = m.view(s); const bad = v.locks.find((l) => ['REPORTED', 'VERIFIED', 'FAILED'].includes(v.tasks[l.task].state)); return bad ? `${bad.task} is locked while ${v.tasks[bad.task].state}` : true; } },
  { name: 'INV-13 an agent instance is bound to at most one task', check: (s) => { const a = m.view(s).locks.map((l) => l.agent).filter(Boolean); return new Set(a).size === a.length; } },
  { name: 'INV-14 locked ownership sets do not overlap', check: (s) => { const { locks } = m.view(s); for (let i = 0; i < locks.length; i += 1) for (let j = i + 1; j < locks.length; j += 1) if (anyOverlap(locks[i].files, locks[j].files, ANCHORED)) return `${locks[i].task} / ${locks[j].task}`; return true; } },
  { name: 'INV-15 strict: while a task is IN_PROGRESS its dependencies are VERIFIED', check: (s) => { const v = m.view(s); return !(v.tasks[T2].state === 'IN_PROGRESS' && v.tasks[T1].state !== 'VERIFIED') || `${T2} is IN_PROGRESS while ${T1} is ${v.tasks[T1].state}`; } },
];

before(() => {
  m = engineModel(DEEP ? { items: 1, workflowMoves: true, agents: AGENTS } : { items: 0, agents: [AGENTS[0]] });
  r = explore({ initial: m.initial, actions: m.actions, invariants: invariants(), key: m.key, maxStates: DEEP || FAST ? 200000 : 60 });
  lockedStates = new Set();
  for (const n of r.graph.nodes.values()) { const v = m.view(n.state); for (const l of v.locks) lockedStates.add(v.tasks[l.task].state); }
  console.log(`# task-locks model: ${r.states} states, ${r.edges} transitions, depth ${r.depth}, complete ${r.complete}${DEEP ? ' (AIEOS_DEEP)' : ''}; states a locked task was seen in: ${[...lockedStates].sort().join(', ')}`);
});
after(() => m?.close());

/** Every `lock acquire <T>` transition that put T into IN_PROGRESS. */
function* acquisitions() {
  for (const [k, n] of r.graph.nodes) {
    const from = m.view(n.state);
    for (const e of n.out) {
      const id = /^lock acquire (\S+)$/.exec(e.label)?.[1];
      if (!id) continue;
      const to = m.view(r.graph.nodes.get(e.to).state);
      if (to.tasks[id].state === 'IN_PROGRESS' && from.tasks[id].state !== 'IN_PROGRESS') yield { from, to, id, trace: () => [...r.graph.traceTo(k), e.label] };
    }
  }
}

const violation = (name) => r.violations.find((v) => v.invariant.startsWith(name)) ?? null;
const holds = (name) => assert.deepEqual(violation(name)?.trace ?? null, null);

describe('tasks x locks: invariants that hold in every reachable state', () => {
  test('the exploration is complete (every reachable state expanded)', { skip: !(FAST || DEEP) && 'no memory-backed temp dir: the default run is capped at 60 states' }, () => {
    assert.equal(r.complete, true);
    if (!DEEP) assert.deepEqual([r.states, r.edges], [189, 1996]);
  });
  test('INV-10 at most one lock per task', () => holds('INV-10'));
  test('INV-11 an IN_PROGRESS task holds a lock (no command leaves IN_PROGRESS without one)', () => holds('INV-11'));
  test('INV-12 (corrected) a locked task is never REPORTED, VERIFIED or FAILED, and only a manual `task set` takes a locked task out of IN_PROGRESS', () => {
    holds('INV-12 corrected');
    for (const n of r.graph.nodes.values()) {
      const a = m.view(n.state);
      for (const e of n.out) {
        const b = m.view(r.graph.nodes.get(e.to).state);
        for (const id of m.taskIds) {
          if (a.tasks[id].state === 'IN_PROGRESS' && b.tasks[id].state !== 'IN_PROGRESS' && lockOf(b, id)) assert.match(e.label, new RegExp(`^task set ${id} `), r.graph.traceTo(e.to).join(' ; '));
        }
      }
    }
  });
  test('INV-13 an agent instance is bound to at most one task', () => holds('INV-13'));
  test('INV-14 locked ownership sets do not overlap', () => holds('INV-14'));
  test('INV-15 (corrected) a FRESH acquisition (no lock held before) happens only in a runnable workflow with every dependency VERIFIED', () => {
    let fresh = 0;
    for (const { from, to, id, trace } of acquisitions()) {
      if (lockOf(from, id)) continue;
      fresh += 1;
      assert.ok(RUNNABLE_STATES.includes(from.workflow), trace().join(' ; '));
      if (id === T2) assert.equal(from.tasks[T1].state, 'VERIFIED', trace().join(' ; '));
      assert.ok(lockOf(to, id));
    }
    assert.ok(fresh > 1, 'the model never dispatched the dependent task');
  });
  test('INV-16 no stranded state: no dead end, and "every task VERIFIED, no lock held" stays reachable from every state', () => {
    assert.deepEqual(r.graph.deadEnds(), []);
    const stuck = r.graph.cannotReach((s) => { const v = m.view(s); return v.locks.length === 0 && m.taskIds.every((id) => v.tasks[id].state === 'VERIFIED'); });
    assert.equal(stuck.length, 0);
  });
  test('INV-16 after any lock release (plain, sweep, report) the task can still change state', () => {
    let releases = 0;
    for (const n of r.graph.nodes.values()) {
      for (const e of n.out) {
        const to = r.graph.nodes.get(e.to);
        const before = m.view(n.state);
        const afterView = m.view(to.state);
        for (const id of m.taskIds) {
          if (!lockOf(before, id) || lockOf(afterView, id)) continue;
          releases += 1;
          const canMove = to.out.some((x) => m.view(r.graph.nodes.get(x.to).state).tasks[id].state !== afterView.tasks[id].state);
          assert.ok(canMove, `${id} stuck in ${afterView.tasks[id].state} after: ${r.graph.traceTo(e.to).join(' ; ')}`);
        }
      }
    }
    assert.ok(releases > 0);
  });
  test('INV-17 a refused `lock acquire` changes nothing, except dropping the zombie lock of the task it was asked to lock', () => {
    let partial = 0;
    for (const n of r.graph.nodes.values()) {
      for (const e of n.out.filter((x) => x.label.includes('throws after a partial effect'))) {
        partial += 1;
        const id = /lock acquire (\S+)/.exec(e.label)[1];
        const a = m.view(n.state);
        const b = m.view(r.graph.nodes.get(e.to).state);
        assert.ok(ZOMBIE_STATES.includes(a.tasks[id].state), e.label);
        assert.deepEqual({ ...b, locks: a.locks.filter((l) => l.task !== id) }, { ...a, locks: a.locks.filter((l) => l.task !== id) });
        assert.equal(lockOf(b, id), undefined);
      }
    }
    assert.ok(partial > 0, 'expected the zombie-drop-then-refuse case to occur in the model');
  });
});

describe('tasks x locks: counterexamples (shortest traces from the exploration)', () => {
  test('INV-12 strict fails: `task set <T> READY` leaves the lock of a running task in place', () => {
    const v = violation('INV-12 strict');
    assert.ok(v, 'expected a counterexample');
    assert.deepEqual(v.trace, [`lock acquire ${T1}`, `task set ${T1} READY`]);
    assert.deepEqual([...lockedStates].sort(), ['BLOCKED', 'IN_PROGRESS', 'PENDING', 'READY']);
  });
  test('a lock is released whenever its task leaves IN_PROGRESS by a manual `task set`', { todo: 'INV-12: `aieos task set <T> READY` on an IN_PROGRESS task keeps its lock (READY is not a zombie state, so `lock sweep` and `tasks dispatch` leave it); only `lock release <T>` or the stale rule clears it' }, () => {
    assert.deepEqual(violation('INV-12 strict')?.trace ?? [], []);
  });
  test('INV-15 strict fails: a VERIFIED dependency can be re-opened while its dependent runs', () => {
    const v = violation('INV-15 strict');
    assert.ok(v, 'expected a counterexample');
    assert.deepEqual(v.trace, [`lock acquire ${T1}`, `report ${T1} completed`, `verify ${T1}`, `lock acquire ${T2}`, `lock acquire ${T1}`]);
  });
});

describe('INV-15: the re-entrant branch of `lock acquire` (a lock already held, task PENDING/READY) skips the preconditions', () => {
  const OUT = { print() {} };
  const quiet = (p) => p.then(() => {}, () => {});
  test('shortest trace to a dependent task IN_PROGRESS on an unverified dependency, acquired by `lock acquire`', () => {
    const traces = [...acquisitions()].filter(({ from, id }) => id === T2 && from.tasks[T1].state !== 'VERIFIED').map((x) => x.trace());
    traces.sort((a, b) => a.length - b.length);
    assert.deepEqual(traces[0], [`lock acquire ${T1}`, `report ${T1} completed`, `verify ${T1}`, `lock acquire ${T2}`, `lock acquire ${T1}`, `task set ${T2} READY`, `lock acquire ${T2}`]);
  });
  test('`lock acquire` never starts a task whose dependency is not VERIFIED', { todo: 'INV-15: after `task set <T> READY` kept the lock, `lock acquire <T>` takes the "acquisition completed" branch (cmd/lock.mjs acquireLock) and sets IN_PROGRESS without checking dependencies' }, () => {
    assert.deepEqual([...acquisitions()].filter(({ from, id }) => id === T2 && from.tasks[T1].state !== 'VERIFIED').map((x) => x.trace().join(' ; ')), []);
  });
  test('`lock acquire` never starts a task while the workflow is not runnable', { todo: 'INV-15: lock acquire BE-001 ; task set BE-001 READY ; state set AWAITING_APPROVAL ; lock acquire BE-001 leaves BE-001 IN_PROGRESS in an AWAITING_APPROVAL workflow (same branch: no workflow or approval check)' }, async () => {
    const dir = modelProject();
    try {
      await quiet(lockCmd({ root: dir, args: ['acquire', T1], flags: {}, out: OUT }));
      await quiet(taskCmd({ root: dir, args: ['set', T1, 'READY'], flags: { reason: 'trace' }, out: OUT }));
      setWorkflowState(dir, 'AWAITING_APPROVAL', { actor: 'orchestrator', reason: 'trace' });
      await quiet(lockCmd({ root: dir, args: ['acquire', T1], flags: {}, out: OUT }));
      const state = loadState(dir);
      assert.equal(state.state, 'AWAITING_APPROVAL');
      assert.notEqual(state.tasks[T1].state, 'IN_PROGRESS', `${T1} is IN_PROGRESS while the workflow is ${state.state}`);
    } finally { cleanup(dir); }
  });
});

describe('INV-14 ownership overlap, checked directly (bounded: 6 glob sets, all 36 ordered pairs)', () => {
  let dir;
  before(() => { dir = modelProject(); });
  after(() => cleanup(dir));
  const SETS = [['src/**'], ['src/server/**'], ['src/server/a.js'], ['src/frontend/**'], ['**/*.js'], ['docs/**', 'src/server/b.js']];
  test('addLock refuses the second lock exactly when anyOverlap says the two ownership sets may overlap', () => {
    for (const a of SETS) {
      for (const b of SETS) {
        const first = addLock(dir, planTask('AA-001', a));
        let refused = false;
        try { addLock(dir, planTask('BB-002', b)); } catch { refused = true; }
        assert.equal(refused, Boolean(anyOverlap(a, b, ANCHORED)), `${a} vs ${b}`);
        assert.ok(first && loadLocks(dir).locks.length === (refused ? 1 : 2));
        // reset through the file the model owns, not through the engine
        modelReset(dir);
      }
    }
  });
});

function modelReset(dir) {
  // locks.json only: the pair check never touches task state
  fs.writeFileSync(`${dir}/engineering/.ai-eos/locks.json`, JSON.stringify({ locks: [] }));
}
