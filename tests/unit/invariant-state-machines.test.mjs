// Invariants of the three state machines (docs/invariants.md, INV-01 .. INV-08). The transition tables in
// lib/state.mjs are module-private, so the edge relation is derived from the exported predicates
// (transitionError / taskTransitionError / releaseTransitionError) for every (from, to, actor): that is the shipped
// behaviour, actor rules included. Each machine is finite and explored completely: these results are proofs for the
// model "the transition predicate alone". The model leaves out the preconditions of the commands that call it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { ZOMBIE_STATES } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { RUNNABLE_STATES } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { PLAN_ACTIVE } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import {
  RELEASE_STATUSES, TASK_STATES, WORKFLOW_STATES, releaseTransitionError, taskTransitionError, transitionError,
} from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { PLUGIN } from '../helpers/env.mjs';
import { explore } from '../helpers/explore.mjs';

// Every actor string the engine passes to setWorkflowState, plus the ones the actor rules name.
const ACTORS = ['orchestrator', 'human', 'hook:approval', 'autopilot', 'engine:plan', 'engine:gate', 'engine:recovery', 'engine:task', 'engine:state', 'engine:approval', 'engine:inbox', 'hook:subagent-stop'];

const workflow = (actors) => explore({
  initial: 'DRAFT',
  actions: (s) => WORKFLOW_STATES.filter((t) => t !== s && actors.some((a) => transitionError(s, t, a) === null)).map((t) => ({ label: t, next: t })),
});
const tasks = () => explore({ initial: 'PENDING', actions: (s) => TASK_STATES.filter((t) => t !== s && !taskTransitionError(s, t)).map((t) => ({ label: t, next: t })) });
const release = () => explore({ initial: 'NOT_STARTED', actions: (s) => RELEASE_STATUSES.filter((t) => !releaseTransitionError(s, t)).map((t) => ({ label: t, next: t })) });

function sources() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.mjs')) out.push({ file: path.relative(PLUGIN, full), text: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(path.join(PLUGIN, 'scripts'));
  walk(path.join(PLUGIN, 'hooks', 'scripts'));
  return out;
}

describe('INV-01 closed tables', () => {
  test('every accepted target is a declared state, for every source and actor (workflow 12x12x12, task 7x7, release 6x6)', () => {
    for (const from of WORKFLOW_STATES) {
      for (const to of [...WORKFLOW_STATES, 'DONE', 'CANCELLED', '', 'ready']) {
        for (const a of ACTORS) if (transitionError(from, to, a) === null) assert.ok(WORKFLOW_STATES.includes(to), `${from}->${to}`);
      }
    }
    for (const from of TASK_STATES) for (const to of [...TASK_STATES, 'DONE', 'COMPLETED', '']) if (!taskTransitionError(from, to)) assert.ok(TASK_STATES.includes(to), `${from}->${to}`);
    for (const from of RELEASE_STATUSES) for (const to of [...RELEASE_STATUSES, 'RELEASED', '']) if (!releaseTransitionError(from, to)) assert.ok(RELEASE_STATUSES.includes(to), `${from}->${to}`);
  });
});

describe('INV-02 reachability and INV-03 dead ends (complete exploration)', () => {
  test('workflow, all actors: 12 states reachable from DRAFT, no dead end, COMPLETED reachable from every state', () => {
    const r = workflow(ACTORS);
    assert.equal(r.complete, true);
    assert.equal(r.states, WORKFLOW_STATES.length);
    assert.equal(r.edges, 57);
    assert.deepEqual(r.graph.deadEnds(), []);
    assert.deepEqual(r.graph.cannotReach((s) => s === 'COMPLETED'), []);
  });
  test('workflow, without a human: BLOCKED and FAILED are the only states that cannot reach COMPLETED (they lead only to each other)', () => {
    const r = workflow(ACTORS.filter((a) => a !== 'human'));
    assert.equal(r.states, WORKFLOW_STATES.length);
    assert.deepEqual(r.graph.cannotReach((s) => s === 'COMPLETED').sort(), ['BLOCKED', 'FAILED']);
    assert.deepEqual(r.graph.nodes.get('"BLOCKED"').out.map((e) => e.label), ['FAILED']);
    assert.deepEqual(r.graph.nodes.get('"FAILED"').out.map((e) => e.label), ['BLOCKED']);
  });
  test('workflow, the orchestrator alone never leaves planning: it reaches DRAFT, ANALYZING, PLANNING, AWAITING_APPROVAL only', () => {
    const r = workflow(['orchestrator']);
    assert.deepEqual([...r.graph.nodes.values()].map((n) => n.state).sort(), ['ANALYZING', 'AWAITING_APPROVAL', 'DRAFT', 'PLANNING']);
  });
  test('task: 7 states reachable from PENDING, no dead end, VERIFIED reachable from every state; no state is terminal', () => {
    const r = tasks();
    assert.equal(r.complete, true);
    assert.equal(r.states, TASK_STATES.length);
    assert.equal(r.edges, 21);
    assert.deepEqual(r.graph.deadEnds(), []);
    assert.deepEqual(r.graph.cannotReach((s) => s === 'VERIFIED'), []);
  });
  test('release: 6 statuses reachable from NOT_STARTED, no dead end, VALIDATED reachable from every status', () => {
    const r = release();
    assert.equal(r.states, RELEASE_STATUSES.length);
    assert.equal(r.edges, 12);
    assert.deepEqual(r.graph.deadEnds(), []);
    assert.deepEqual(r.graph.cannotReach((s) => s === 'VALIDATED'), []);
  });
});

describe('INV-04 actor rules', () => {
  const who = (from, to) => ACTORS.filter((a) => transitionError(from, to, a) === null);
  test('COMPLETED is entered only from VERIFYING and only by engine:gate', () => {
    for (const from of WORKFLOW_STATES.filter((s) => s !== 'COMPLETED')) {
      assert.deepEqual(who(from, 'COMPLETED'), from === 'VERIFYING' ? ['engine:gate'] : [], from);
    }
  });
  test('BLOCKED: engine:recovery, engine:task or a human, from any state; FAILED: a human or engine:state', () => {
    for (const from of WORKFLOW_STATES) {
      if (from !== 'BLOCKED') assert.deepEqual(who(from, 'BLOCKED').sort(), ['engine:recovery', 'engine:task', 'human'], from);
      if (from !== 'FAILED') assert.deepEqual(who(from, 'FAILED').sort(), ['engine:state', 'human'], from);
    }
  });
  test('READY is entered only through an approval (AWAITING_APPROVAL: hook:approval, human, autopilot) or engine:plan (PLANNING)', () => {
    for (const from of WORKFLOW_STATES.filter((s) => s !== 'READY')) {
      const expected = from === 'AWAITING_APPROVAL' ? ['autopilot', 'hook:approval', 'human'] : from === 'PLANNING' ? ['engine:plan'] : [];
      assert.deepEqual(who(from, 'READY').sort(), expected, from);
    }
  });
  test('leaving BLOCKED or FAILED for a working state takes a human', () => {
    for (const from of ['BLOCKED', 'FAILED']) {
      for (const to of WORKFLOW_STATES.filter((s) => !['BLOCKED', 'FAILED'].includes(s))) {
        const actors = who(from, to);
        assert.ok(actors.length === 0 || (actors.length === 1 && actors[0] === 'human'), `${from}->${to}: ${actors}`);
      }
    }
  });
});

describe('INV-05 the tables agree with every place that hard-codes state names', () => {
  const files = sources();
  const literalList = (name) => {
    for (const { text } of files) {
      const m = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(text);
      if (m) return [...m[1].matchAll(/'([A-Z_]+)'/g)].map((x) => x[1]);
    }
    return null;
  };
  test('state lists declared elsewhere are subsets of the exported state lists', () => {
    const subset = (list, of, name) => { assert.ok(list?.length, `${name} not found`); for (const s of list) assert.ok(of.includes(s), `${name}: ${s}`); };
    subset(RUNNABLE_STATES, WORKFLOW_STATES, 'RUNNABLE_STATES (lib/inbox.mjs)');
    subset(PLAN_ACTIVE, WORKFLOW_STATES, 'PLAN_ACTIVE (lib/policy/paths.mjs)');
    subset(ZOMBIE_STATES, TASK_STATES, 'ZOMBIE_STATES (cmd/lock.mjs)');
    subset(literalList('RUNNABLE_WORKFLOW'), WORKFLOW_STATES, 'RUNNABLE_WORKFLOW (cmd/lock.mjs)');
    subset(literalList('RUNNING'), WORKFLOW_STATES, 'RUNNING (lib/policy/paths.mjs)');
    subset(literalList('LOCKABLE_TASK'), TASK_STATES, 'LOCKABLE_TASK (cmd/lock.mjs)');
    subset(literalList('MANUAL'), TASK_STATES, 'MANUAL (cmd/task.mjs)');
  });
  test('the three copies of "the workflow is runnable" are the same set', () => {
    const sorted = (l) => [...l].sort();
    assert.deepEqual(sorted(literalList('RUNNABLE_WORKFLOW')), sorted(RUNNABLE_STATES));
    assert.deepEqual(sorted(PLAN_ACTIVE), sorted(RUNNABLE_STATES));
  });
  test('LOCKABLE_TASK is exactly the task states with an edge to IN_PROGRESS, minus BLOCKED', () => {
    const toInProgress = TASK_STATES.filter((s) => s !== 'IN_PROGRESS' && !taskTransitionError(s, 'IN_PROGRESS'));
    assert.deepEqual([...literalList('LOCKABLE_TASK')].sort(), toInProgress.filter((s) => s !== 'BLOCKED').sort());
  });
  test('every manual `task set` target has a legal source; every zombie state is reachable from IN_PROGRESS in one step', () => {
    for (const to of literalList('MANUAL')) assert.ok(TASK_STATES.some((from) => from !== to && !taskTransitionError(from, to)), to);
    for (const z of ZOMBIE_STATES.filter((s) => s !== 'VERIFIED')) assert.equal(taskTransitionError('IN_PROGRESS', z), null, z);
  });
  test('every literal target of setWorkflowState / setTaskState / setReleaseStatus in the sources is a declared state', () => {
    let calls = 0;
    for (const { file, text } of files) {
      for (const m of text.matchAll(/setWorkflowState\(\s*\w+,\s*'([^']+)'/g)) { calls += 1; assert.ok(WORKFLOW_STATES.includes(m[1]), `${file}: ${m[0]}`); }
      for (const m of text.matchAll(/setTaskState\(\s*\w+,\s*[^,]+,\s*'([^']+)'/g)) { calls += 1; assert.ok(TASK_STATES.includes(m[1]), `${file}: ${m[0]}`); }
      for (const m of text.matchAll(/setReleaseStatus\(\s*\w+,\s*'([^']+)'/g)) { calls += 1; assert.ok(RELEASE_STATUSES.includes(m[1]), `${file}: ${m[0]}`); }
    }
    assert.ok(calls >= 25, `only ${calls} literal call sites found: the scan no longer matches the code`);
  });
  test('every (target, actor) pair written at a setWorkflowState call site is accepted from at least one state', () => {
    let pairs = 0;
    for (const { file, text } of files) {
      for (const m of text.matchAll(/setWorkflowState\(\s*\w+,\s*'([^']+)',\s*\{\s*actor:\s*'([^']+)'/g)) {
        pairs += 1;
        assert.ok(WORKFLOW_STATES.some((from) => from !== m[1] && transitionError(from, m[1], m[2]) === null), `${file}: no state lets ${m[2]} set ${m[1]}`);
      }
    }
    assert.ok(pairs >= 15, `only ${pairs} call sites found`);
  });
  test('the workflow-state schema enumerates exactly the exported task states and release statuses', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'schemas', 'workflow-state.schema.json'), 'utf8'));
    const enums = [];
    JSON.stringify(schema, (k, v) => { if (k === 'enum' && Array.isArray(v)) enums.push(v); return v; });
    const has = (list) => enums.some((e) => JSON.stringify([...e].sort()) === JSON.stringify([...list].sort()));
    assert.ok(has(TASK_STATES), 'task states');
    assert.ok(has(RELEASE_STATUSES), 'release statuses');
    assert.ok(has(WORKFLOW_STATES), 'workflow states');
  });
});

describe('INV-06 release sequence', () => {
  test('DEPLOYED is entered only from APPROVED and left only to VALIDATED; APPROVED is entered only from an approvable status', () => {
    const into = (to) => RELEASE_STATUSES.filter((from) => !releaseTransitionError(from, to));
    assert.deepEqual(into('DEPLOYED'), ['APPROVED']);
    assert.deepEqual(RELEASE_STATUSES.filter((to) => !releaseTransitionError('DEPLOYED', to)), ['VALIDATED']);
    assert.deepEqual(into('APPROVED').sort(), ['AWAITING_APPROVAL', 'PREPARED']);
    assert.deepEqual(into('NOT_STARTED'), [], 'NOT_STARTED is never re-entered');
  });
});

describe('INV-07 the source state is not validated', () => {
  // Not a counterexample to INV-01 (a stored state is always a declared one: targets are closed and loadState
  // validates the enum); recorded because the predicate itself is not total over arbitrary sources.
  test('an undeclared source state can still be moved to BLOCKED / FAILED (the short-circuit runs before the table)', () => {
    assert.equal(transitionError('NO_SUCH_STATE', 'BLOCKED', 'human'), null);
    assert.equal(transitionError('NO_SUCH_STATE', 'FAILED', 'human'), null);
    assert.match(transitionError('NO_SUCH_STATE', 'PLANNING', 'human'), /Illegal transition/);
  });
});
