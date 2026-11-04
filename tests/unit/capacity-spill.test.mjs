// 1.10.0 capacity ledger and spill-down: per-model caps for every agent kind, the spill rule and its never-spill
// cases, critical-path-first on scarce slots, ad-hoc admission (`lock reserve --ids`), and honest estimates.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  admit, agentFamily, canSpill, countInUse, FAMILY_ORDER, familyOf, hasRoom, spillConfig, spillTarget,
} from '../../plugins/ai-eos/scripts/lib/capacity.mjs';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { planEstimate, simulate } from '../../plugins/ai-eos/scripts/lib/estimate.mjs';
import { MODEL_DEFAULTS, modelCaps, resolveModel } from '../../plugins/ai-eos/scripts/lib/models.mjs';
import { validateWith } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { criticalPath, selectDispatchable } from '../../plugins/ai-eos/scripts/lib/schedule.mjs';
import { aieos, cleanup, PLUGIN, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const MIN = 60000;
const REQS = '# Requirements\n\n## REQ-001 — Health endpoint\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const cfg = (models = {}, extra = {}) => ({ ...structuredClone(DEFAULTS), ...extra, models: { ...structuredClone(DEFAULTS.models), ...models } });

function task(id, overrides = {}) {
  return {
    task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
    agent: 'backend-engineer', priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`],
    acceptance_criteria: ['It works as specified'],
    validation: [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' }],
    expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...overrides,
  };
}
const stateOf = (map = {}) => ({ state: 'IN_PROGRESS', tasks: Object.fromEntries(Object.entries(map).map(([id, s]) => [id, { state: s }])) });

/** modelOf/spillOf as `tasks dispatch` builds them: resolveModel + canSpill over the plan's tasks. */
function routing(tasks, config, { levels = {} } = {}) {
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const level = (id) => levels[id] || 0;
  return {
    modelOf: (id) => familyOf(resolveModel(config, { agent: byId.get(id)?.agent, task: byId.get(id), recoveryLevel: level(id) }).model),
    spillOf: (id) => {
      const v = canSpill({ agent: byId.get(id)?.agent, task: byId.get(id), recoveryLevel: level(id), config });
      return v.ok ? { floor: v.floor } : null;
    },
  };
}
const pick = (tasks, config, opts = {}) => selectDispatchable({
  plan: { tasks }, state: opts.state || stateOf(), locks: opts.locks || { locks: [] }, config, ...routing(tasks, config, opts), ...(opts.extra || {}),
});

// ---------------------------------------------------------------- defaults and caps

test('modelCaps: fable, opus and sonnet 5, haiku no limit; null, 0 and inherit are no limit; models.enabled=false lifts all', () => {
  assert.deepEqual(MODEL_DEFAULTS.max_concurrent, { fable: 5, opus: 5, sonnet: 5, haiku: null });
  assert.deepEqual(modelCaps(undefined), { fable: 5, opus: 5, sonnet: 5 });
  assert.deepEqual(modelCaps(cfg()), { fable: 5, opus: 5, sonnet: 5 });
  assert.deepEqual(modelCaps(cfg({ max_concurrent: { opus: 2 } })), { fable: 5, opus: 2, sonnet: 5 }, 'a partial config keeps the other defaults');
  assert.deepEqual(modelCaps(cfg({ max_concurrent: { opus: null, sonnet: 0, fable: 1.5, haiku: 3 } })), { haiku: 3 }, 'null lifts a cap; 0 and non-integers are no limit');
  assert.deepEqual(modelCaps(cfg({ max_concurrent: { inherit: 2 } })), { fable: 5, opus: 5, sonnet: 5 }, 'inherit is never capped');
  assert.deepEqual(modelCaps(cfg({ enabled: false })), {});
  assert.equal(DEFAULTS.max_parallel_agents, 50);
});

test('the template and the schema agree with the defaults (50 ceiling, caps 5/5/5, spill block)', () => {
  const template = JSON.parse(read(PLUGIN, 'templates/ai-eos.config.json'));
  assert.equal(template.max_parallel_agents, DEFAULTS.max_parallel_agents);
  assert.deepEqual(template.models.max_concurrent, MODEL_DEFAULTS.max_concurrent);
  assert.deepEqual(template.models.spill, MODEL_DEFAULTS.spill);
  assert.deepEqual(validateWith('config', template), []);
  assert.deepEqual(validateWith('config', { schema_version: 1, max_parallel_agents: 100, models: { max_concurrent: { fable: 5, opus: null }, spill: { enabled: false, floor_by_complexity: { L: 'opus' }, floor_by_agent: { 'task-planner': null } } } }), []);
  assert.notDeepEqual(validateWith('config', { schema_version: 1, max_parallel_agents: 101 }), [], 'ceiling maximum is 100');
  assert.notDeepEqual(validateWith('config', { schema_version: 1, max_parallel_agents: 0 }), [], 'ceiling minimum is 1');
  assert.notDeepEqual(validateWith('config', { schema_version: 1, models: { spill: { floor_by_complexity: { M: 'gpt' } } } }), [], 'a floor is a model family');
  assert.notDeepEqual(validateWith('config', { schema_version: 1, models: { spill: { bogus: true } } }), []);
  assert.deepEqual(spillConfig(cfg({ spill: { enabled: true, floor_by_complexity: { M: 'sonnet' } } })).floor_by_complexity, { XS: 'haiku', S: 'haiku', M: 'sonnet', L: 'sonnet', XL: 'opus' }, 'a partial spill block keeps the other floors');
});

// ---------------------------------------------------------------- spillTarget

test('spillTarget: the next cheaper family with room, never below the floor', () => {
  const caps = { fable: 5, opus: 5, sonnet: 5 };
  assert.deepEqual(FAMILY_ORDER, ['fable', 'opus', 'sonnet', 'haiku']);
  assert.equal(spillTarget({ family: 'opus', floor: 'sonnet', inUse: { opus: 5, sonnet: 2 }, caps }), 'sonnet');
  assert.equal(spillTarget({ family: 'opus', floor: 'haiku', inUse: { opus: 5, sonnet: 2 }, caps }), 'sonnet', 'the NEXT cheaper one, not the cheapest');
  assert.equal(spillTarget({ family: 'opus', floor: 'haiku', inUse: { opus: 5, sonnet: 5 }, caps }), 'haiku', 'sonnet is full too: one more step down');
  assert.equal(spillTarget({ family: 'opus', floor: 'sonnet', inUse: { opus: 5, sonnet: 5 }, caps }), null, 'never below the floor: it waits');
  assert.equal(spillTarget({ family: 'sonnet', floor: 'haiku', inUse: { sonnet: 5, haiku: 400 }, caps }), 'haiku', 'haiku has no cap');
  assert.equal(spillTarget({ family: 'sonnet', floor: 'sonnet', inUse: { sonnet: 5 }, caps }), null, 'floor = own family: no spill');
  assert.equal(spillTarget({ family: 'opus', floor: 'opus', inUse: { opus: 5 }, caps }), null, 'XL: floor opus waits');
  assert.equal(spillTarget({ family: 'fable', floor: 'haiku', inUse: { fable: 5, opus: 5 }, caps }), 'sonnet', 'fable steps down through opus');
  assert.equal(spillTarget({ family: 'haiku', floor: 'haiku', inUse: {}, caps }), null, 'nothing is cheaper than haiku');
  assert.equal(spillTarget({ family: 'sonnet', floor: 'opus', inUse: { sonnet: 5 }, caps }), null, 'a floor above the family never spills');
  assert.equal(spillTarget({ family: 'inherit', floor: 'haiku', caps }), null);
  assert.equal(spillTarget({ family: 'opus', floor: 'bogus', caps }), null);
  assert.equal(hasRoom('haiku', { haiku: 99 }, caps), true);
  assert.equal(hasRoom('opus', { opus: 5 }, caps), false);
  assert.equal(hasRoom('opus', { opus: 4 }, caps), true);
});

// ---------------------------------------------------------------- canSpill: floors and the never-spill cases

test('canSpill floors: XS/S/M haiku, L sonnet, XL opus (waits); agents by their floor', () => {
  const floorOf = (agent, t = null, config = cfg(), extra = {}) => canSpill({ agent, task: t, config, ...extra });
  for (const [c, floor] of Object.entries({ XS: 'haiku', S: 'haiku', M: 'haiku', L: 'sonnet' })) {
    const v = floorOf('backend-engineer', task('T', { complexity: c }));
    assert.deepEqual([v.ok, v.floor], [true, floor], c);
  }
  const xl = floorOf('backend-engineer', task('T', { complexity: 'XL' }));
  assert.deepEqual([xl.ok, xl.floor], [true, 'opus'], 'XL floor is opus: with nothing cheaper allowed it waits');
  assert.equal(spillTarget({ family: 'opus', floor: xl.floor, inUse: { opus: 5 }, caps: modelCaps(cfg()) }), null);
  assert.equal(floorOf('frontend-engineer', task('T', { complexity: 'M' })).floor, 'haiku');
  assert.equal(floorOf('qa-engineer', task('T', { complexity: 'L' })).floor, 'sonnet');
  assert.equal(floorOf('repository-analyst').floor, 'haiku');
  assert.equal(floorOf('task-planner').floor, 'sonnet');
  assert.equal(floorOf('code-reviewer', null, cfg(), { scope: 'small' }).floor, 'sonnet');
  assert.equal(floorOf('code-reviewer', null, cfg(), { scope: { small: true } }).ok, true);
  assert.equal(floorOf('code-reviewer').ok, false, 'a review of an unknown or large scope waits');
  assert.equal(floorOf('code-reviewer', null, cfg(), { scope: { small: false } }).ok, false);
  for (const agent of ['requirement-analyst', 'architecture-analyst', 'security-engineer', 'release-engineer']) {
    assert.equal(floorOf(agent, agent === 'release-engineer' ? task('T', { complexity: 'S' }) : null, cfg(), { scope: 'small' }).ok, false, `${agent} never spills`);
  }
  assert.equal(floorOf('backend-engineer').ok, false, 'no task, no complexity: no floor');
});

test('canSpill never spills P2, critical, recovery work, regulated review, pinned agents, or when spill is off', () => {
  const s = task('T', { complexity: 'S' });
  const ok = (extra = {}) => canSpill({ agent: 'backend-engineer', task: s, config: cfg(), ...extra });
  assert.equal(ok().ok, true);
  assert.equal(ok({ task: { ...s, permission_level: 'P2' } }).ok, false, 'P2');
  assert.equal(ok({ task: { ...s, priority: 'critical' } }).ok, false, 'critical priority');
  assert.equal(ok({ recoveryLevel: 1 }).ok, false, 'recovery work');
  assert.equal(ok({ config: cfg({ spill: { enabled: false } }) }).ok, false, 'spill.enabled=false');
  assert.match(ok({ config: cfg({ spill: { enabled: false } }) }).reason, /spill disabled/);
  assert.equal(ok({ config: cfg({ enabled: false }) }).ok, false, 'routing disabled');
  assert.equal(ok({ config: cfg({ agents: { 'backend-engineer': 'opus' } }) }).ok, false, 'an explicitly pinned agent');
  assert.equal(canSpill({ agent: 'code-reviewer', config: cfg({}, { regulated: true }), scope: 'small' }).ok, false, 'regulated code review');
  assert.equal(canSpill({ agent: 'repository-analyst', config: cfg({}, { regulated: true }) }).ok, true, 'regulation concerns review, not the repository survey');
  assert.equal(canSpill({ agent: 'task-planner', config: cfg({}, { regulated: true }) }).ok, true);
  // A configured floor overrides the default: L may fall to haiku, M may not move at all.
  const custom = cfg({ spill: { floor_by_complexity: { L: 'haiku', M: 'sonnet' } } });
  assert.equal(canSpill({ agent: 'backend-engineer', task: task('T', { complexity: 'L' }), config: custom }).floor, 'haiku');
  assert.equal(spillTarget({ family: 'sonnet', floor: 'sonnet', inUse: { sonnet: 5 }, caps: modelCaps(custom) }), null);
  assert.equal(canSpill({ agent: 'security-engineer', config: cfg({ spill: { floor_by_agent: { 'security-engineer': 'sonnet' } } }) }).floor, 'sonnet', 'floor_by_agent can allow an agent');
});

// ---------------------------------------------------------------- selectDispatchable with caps and spill

test('spill-down: a full family hands its lower-ranked tasks to the next cheaper family; the critical path keeps the scarce slots', () => {
  // Six independent M tasks (sonnet by routing) plus a chain whose head is the heaviest: sonnet cap 2.
  const head = task('HEAD', { complexity: 'M' });
  const tail = task('TAIL', { complexity: 'XL', depends_on: ['HEAD'] });
  const rest = ['A', 'B', 'C', 'D', 'E'].map((id) => task(id, { complexity: 'M' }));
  const tasks = [...rest, head, tail];
  const config = cfg({ max_concurrent: { sonnet: 2 } });
  const r = pick(tasks, config);
  assert.equal(r.dispatchable[0], 'HEAD', 'the critical-path head is first');
  assert.deepEqual(r.dispatchable.slice(0, 2), ['HEAD', 'A'], 'the two sonnet slots go to the highest ranks');
  assert.deepEqual(r.models, { HEAD: 'sonnet', A: 'sonnet', B: 'haiku', C: 'haiku', D: 'haiku', E: 'haiku' });
  assert.deepEqual(r.spilled.map((x) => [x.task_id, x.from, x.to, x.cap]), [['B', 'sonnet', 'haiku', 2], ['C', 'sonnet', 'haiku', 2], ['D', 'sonnet', 'haiku', 2], ['E', 'sonnet', 'haiku', 2]]);
  assert.deepEqual(r.held_by_model, []);
  // Without spill the same tasks wait.
  const off = pick(tasks, cfg({ max_concurrent: { sonnet: 2 }, spill: { enabled: false } }));
  assert.deepEqual(off.dispatchable, ['HEAD', 'A']);
  assert.deepEqual(off.spilled, []);
  assert.deepEqual(off.held_by_model.map((h) => h.task_id), ['B', 'C', 'D', 'E']);
  assert.deepEqual(off.held_by_model[0], { task_id: 'B', model: 'sonnet', cap: 2 });
});

test('spill-down: L stops at sonnet; XL, P2, critical priority and recovery work wait instead', () => {
  const config = cfg({ max_concurrent: { opus: 1, sonnet: 1 } });
  const tasks = [
    task('L1', { complexity: 'L' }), task('L2', { complexity: 'L' }), task('L3', { complexity: 'L' }),
    task('XL1', { complexity: 'XL' }), task('P2A', { complexity: 'S', permission_level: 'P2' }), task('CR1', { complexity: 'M', priority: 'critical' }),
    task('REC', { complexity: 'S' }),
  ];
  // Every one of them routes to opus (L, XL, P2 and critical raised to it, recovery level 1 escalates S to it).
  const route = routing(tasks, config, { levels: { REC: 1 } });
  assert.deepEqual(tasks.map((t) => route.modelOf(t.task_id)), Array(7).fill('opus'));
  // Rank order: XL1 (8), then L1-L3 (5), CR1 (3), P2A and REC (2). The one opus slot goes to XL1; L1 spills to the one sonnet slot.
  const r = pick(tasks, config, { levels: { REC: 1 } });
  assert.deepEqual(r.dispatchable, ['XL1', 'L1']);
  assert.deepEqual(r.models, { XL1: 'opus', L1: 'sonnet' });
  assert.deepEqual(r.spilled, [{ task_id: 'L1', from: 'opus', to: 'sonnet', cap: 1 }]);
  // L2 and L3 find sonnet full and may not go lower (floor sonnet); XL, critical, P2 and recovery never spill.
  assert.deepEqual(r.held_by_model.map((h) => h.task_id), ['L2', 'L3', 'CR1', 'P2A', 'REC']);
  // With room on sonnet but not on opus: still only L spills; XL, P2, critical and recovery work waits for opus.
  const roomy = pick(tasks, cfg({ max_concurrent: { opus: 1, sonnet: 9 } }), { levels: { REC: 1 } });
  assert.deepEqual(roomy.spilled.map((x) => x.task_id), ['L1', 'L2', 'L3']);
  assert.deepEqual(roomy.held_by_model.map((h) => h.task_id), ['CR1', 'P2A', 'REC']);
  // Without the XL ahead of them the critical-priority task takes the opus slot first: ranks decide who gets the scarce slot.
  const crit = pick([task('CR1', { complexity: 'XL', priority: 'critical' }), task('L1', { complexity: 'L' })], cfg({ max_concurrent: { opus: 1 } }));
  assert.deepEqual(crit.models, { CR1: 'opus', L1: 'sonnet' });
});

test('caps hold across running locks (their recorded model), ad-hoc reservations and the picks of one round', () => {
  const tasks = ['A', 'B', 'C', 'D', 'E', 'F'].map((id) => task(id, { complexity: 'M' }));
  const config = cfg({ max_concurrent: { sonnet: 3 }, spill: { enabled: false } });
  const running = (id, extra = {}) => ({ task_id: id, files_owned: [`src/${id.toLowerCase()}/**`], ...extra });
  const state = stateOf({ A: 'IN_PROGRESS', B: 'IN_PROGRESS' });
  // Two running sonnet tasks and one ad-hoc sonnet reservation: the cap is full.
  const full = pick(tasks, config, { state, locks: { locks: [running('A'), running('B')] }, extra: { reserved: ['sonnet'] } });
  assert.deepEqual(full.dispatchable, []);
  assert.equal(full.held_by_model.length, 4);
  // One slot left when the reservation is a haiku one.
  const one = pick(tasks, config, { state, locks: { locks: [running('A'), running('B')] }, extra: { reserved: ['haiku'] } });
  assert.deepEqual(one.dispatchable, ['C']);
  // A lock records the model it runs on: A was spilled to haiku, so it does not count against sonnet.
  const spilledRunning = pick(tasks, config, { state, locks: { locks: [running('A', { model: 'haiku', spilled_from: 'sonnet' }), running('B')] } });
  assert.deepEqual(spilledRunning.dispatchable, ['C', 'D']);
  // The overall ceiling counts reservations too.
  const ceiling = pick(tasks, cfg({}, { max_parallel_agents: 3 }), { extra: { reserved: ['haiku', 'haiku'] } });
  assert.equal(ceiling.free_slots, 1);
  assert.equal(ceiling.dispatchable.length, 1);
  // A spilled task counts against the family it was spilled to: sonnet 1, haiku capped at 2, six candidates.
  const stacked = pick(tasks, cfg({ max_concurrent: { sonnet: 1, haiku: 2 } }));
  assert.deepEqual(stacked.dispatchable.length, 3, 'one on sonnet, two spilled on haiku, the rest wait');
  assert.deepEqual(Object.values(stacked.models).sort(), ['haiku', 'haiku', 'sonnet']);
  assert.equal(stacked.held_by_model.length, 3);
});

test('without modelOf the scheduler is unchanged; models, spilled and held_by_model are empty', () => {
  const tasks = ['A', 'B', 'C'].map((id) => task(id));
  const r = selectDispatchable({ plan: { tasks }, state: stateOf(), locks: { locks: [] }, config: { max_parallel_agents: 2 } });
  assert.deepEqual(r.dispatchable, ['A', 'B']);
  assert.deepEqual([r.models, r.spilled, r.held_by_model], [{}, [], []]);
});

// ---------------------------------------------------------------- ranking: minutes and ownership serialization

test('criticalPath: ranks by minutes when given, and chains tasks that serialize on overlapping ownership', () => {
  const tasks = [
    task('A', { complexity: 'XS', files_owned: ['a/**'] }),
    task('B', { complexity: 'S', files_owned: ['src/**'] }),
    task('C', { complexity: 'S', files_owned: ['src/api/**'] }),
    task('D', { complexity: 'M', files_owned: ['d/**'] }),
  ];
  const plan = { tasks };
  const plain = criticalPath(plan);
  assert.deepEqual(plain.rank, { A: 1, B: 2, C: 2, D: 3 }, 'default: weights, no serialization edges (plan check keeps its numbers)');
  const minutes = { XS: 5, S: 10, M: 20 };
  const byMinutes = criticalPath(plan, { minutesOf: (t) => minutes[t.complexity] });
  assert.deepEqual(byMinutes.rank, { A: 5, B: 10, C: 10, D: 20 });
  const serial = criticalPath(plan, { minutesOf: (t) => minutes[t.complexity], serialize: true });
  assert.deepEqual(serial.rank, { A: 5, B: 20, C: 10, D: 20 }, 'B and C overlap: B then C counts as a 20-minute chain (ties: priority, then ID)');
  assert.deepEqual(criticalPath(plan, { minutesOf: (t) => minutes[t.complexity], serialize: true }), serial, 'deterministic');
  // The one with the longer chain behind it goes first, whatever its ID.
  const chain = [task('A', { files_owned: ['src/**'] }), task('B', { files_owned: ['src/api/**'] }), task('B2', { complexity: 'XL', depends_on: ['B'], files_owned: ['z/**'] })];
  const r = criticalPath({ tasks: chain }, { serialize: true });
  assert.ok(r.rank.B > r.rank.A, `B (heads the long chain) outranks A: ${JSON.stringify(r.rank)}`);
  assert.deepEqual(r.path.slice(0, 2), ['B', 'B2']);
  // A dependency already orders an overlapping pair: no extra edge.
  const ordered = criticalPath({ tasks: [task('A', { files_owned: ['src/**'] }), task('B', { files_owned: ['src/api/**'], depends_on: ['A'] })] }, { serialize: true });
  assert.deepEqual(ordered.rank, { A: 4, B: 2 });
  // VERIFIED tasks add nothing; invalid input never throws.
  const done = criticalPath(plan, { state: stateOf({ B: 'VERIFIED' }), serialize: true, minutesOf: () => { throw new Error('boom'); } });
  assert.ok(Number.isFinite(done.length));
});

// ---------------------------------------------------------------- tasks ready | dispatch end to end

function project(tasks, config = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', REQS);
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  const cur = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...cur, require_plan_approval: false, ...config });
  return dir;
}
const approve = (dir) => {
  assert.equal(aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']).code, 0);
  assert.equal(aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']).code, 0);
  assert.equal(aieos(dir, ['plan', 'check', '--submit']).code, 0);
};
const events = (dir) => read(dir, 'engineering/.ai-eos/events.jsonl').trim().split('\n').map((l) => JSON.parse(l));

test('tasks dispatch spills S/M tasks to haiku when sonnet is full, records the model on the lock and the event, and holds XL', () => {
  const tasks = [
    ...['TA-001', 'TB-001', 'TC-001', 'TD-001', 'TE-001'].map((id) => task(id, { complexity: 'S' })),
    task('TX-001', { complexity: 'XL' }), task('TY-001', { complexity: 'XL' }),
  ];
  const dir = project(tasks, { models: { max_concurrent: { sonnet: 2, opus: 1 } } });
  approve(dir);
  const ready = aieos(dir, ['tasks', 'ready', '--json']).json;
  assert.equal(ready.dispatchable.length, 6, 'one XL on opus, two S on sonnet, three S spilled to haiku');
  assert.equal(ready.spilled.length, 3);
  assert.deepEqual(ready.held_by_model.map((h) => [h.model, h.cap]), [['opus', 1]], 'the second XL waits');
  const spilledId = ready.spilled[0].task_id;
  assert.equal(ready.models[spilledId].model, 'haiku');
  assert.match(ready.models[spilledId].reason, /spilled from sonnet \(cap 2 reached\)/);
  assert.match(aieos(dir, ['tasks', 'ready']).stdout, /Spilled down \(family full\): .*sonnet→haiku \(cap 2\)/);
  assert.match(aieos(dir, ['tasks', 'ready']).stdout, /Held back by model cap: T[XY]-001 \(opus 1\/1\)/);

  const d = aieos(dir, ['tasks', 'dispatch', '--json']);
  assert.equal(d.code, 0, d.stdout + d.stderr);
  assert.equal(d.json.dispatches.length, 6);
  const byId = Object.fromEntries(d.json.dispatches.map((x) => [x.task_id, x]));
  const spilled = d.json.dispatches.filter((x) => x.spilled_from);
  assert.equal(spilled.length, 3);
  for (const x of spilled) {
    assert.deepEqual([x.model, x.spilled_from], ['haiku', 'sonnet']);
    assert.match(x.model_reason, /spilled from sonnet \(cap 2 reached\)/);
  }
  assert.equal(d.json.dispatches.filter((x) => x.model === 'sonnet').length, 2);
  assert.equal(d.json.dispatches.filter((x) => x.model === 'opus').length, 1);
  assert.equal(d.json.held_by_model.length, 1);
  assert.equal(d.json.spilled.length, 3);
  // The lock and the dispatch event carry the model the agent really runs on.
  const locks = readJson(dir, 'engineering/.ai-eos/locks.json').locks;
  for (const l of locks) assert.equal(l.model, byId[l.task_id].model);
  assert.deepEqual(locks.filter((l) => l.spilled_from).map((l) => l.task_id).sort(), spilled.map((x) => x.task_id).sort());
  const log = events(dir);
  const ev = log.find((e) => e.type === 'dispatch' && e.task_id === spilled[0].task_id);
  assert.deepEqual([ev.model, ev.spilled_from], ['haiku', 'sonnet']);
  assert.deepEqual(log.find((e) => e.type === 'spilled').tasks.map((x) => x.task_id).sort(), spilled.map((x) => x.task_id).sort());
  assert.equal(log.find((e) => e.type === 'held_by_model').tasks.length, 1);
  assert.equal(log.some((e) => e.type === 'blocked_by_overlap'), false, 'no event when nothing is blocked');
  // Next round: everything the caps allow is running; the running locks count against the family they run on.
  const again = aieos(dir, ['tasks', 'ready', '--json']).json;
  assert.deepEqual(again.dispatchable, []);
  assert.equal(again.held_by_model.length, 1);
  assert.equal(again.running.length, 6);
});

test('tasks dispatch with spill disabled holds over-cap tasks, and the text output names them', () => {
  const tasks = ['TA-001', 'TB-001', 'TC-001'].map((id) => task(id, { complexity: 'M' }));
  const dir = project(tasks, { models: { max_concurrent: { sonnet: 1 }, spill: { enabled: false } } });
  approve(dir);
  const d = aieos(dir, ['tasks', 'dispatch']);
  assert.equal(d.code, 0, d.stderr);
  assert.match(d.stdout, /Held back by model cap: TB-001 \(sonnet 1\/1\), TC-001 \(sonnet 1\/1\)\./);
  assert.doesNotMatch(d.stdout, /Spilled down/);
  assert.equal(readJson(dir, 'engineering/.ai-eos/locks.json').locks.length, 1);
  const lock = readJson(dir, 'engineering/.ai-eos/locks.json').locks[0];
  assert.equal(lock.model, 'sonnet');
  assert.equal(lock.spilled_from, undefined);
});

test('ad-hoc reservations count against the caps when tasks are dispatched', () => {
  const tasks = ['TA-001', 'TB-001', 'TC-001'].map((id) => task(id, { complexity: 'M' }));
  const dir = project(tasks, { models: { max_concurrent: { sonnet: 2 }, spill: { enabled: false } } });
  approve(dir);
  // Two repository analysts (sonnet by default) hold the two sonnet slots.
  const r = aieos(dir, ['lock', 'reserve', '--ids', 'REPO-001,REPO-002', '--agent', 'repository-analyst', '--json']);
  assert.equal(r.json.admitted.length, 2);
  const ready = aieos(dir, ['tasks', 'ready', '--json']).json;
  assert.deepEqual(ready.dispatchable, []);
  assert.equal(ready.held_by_model.length, 3);
  // Releasing one frees a slot.
  assert.equal(aieos(dir, ['lock', 'release', 'REPO-001']).code, 0);
  assert.equal(aieos(dir, ['tasks', 'ready', '--json']).json.dispatchable.length, 1);
});

test('lock acquire records the model family on the lock', () => {
  const dir = project([task('TA-001', { complexity: 'L' }), task('TB-001', { complexity: 'XS' })]);
  approve(dir);
  assert.equal(aieos(dir, ['lock', 'acquire', 'TA-001']).code, 0);
  assert.equal(aieos(dir, ['lock', 'acquire', 'TB-001']).code, 0);
  const locks = readJson(dir, 'engineering/.ai-eos/locks.json').locks;
  assert.equal(locks.find((l) => l.task_id === 'TA-001').model, 'opus');
  assert.equal(locks.find((l) => l.task_id === 'TB-001').model, 'haiku');
  const list = aieos(dir, ['lock', 'list', '--json']).json;
  assert.equal(list.capacity.in_use, 2);
  assert.deepEqual(list.capacity.by_family, { opus: 1, haiku: 1 });
  assert.deepEqual(list.capacity.caps, { fable: 5, opus: 5, sonnet: 5 });
});

// ---------------------------------------------------------------- lock reserve: admission and queue

const reserve = (dir, args) => aieos(dir, ['lock', 'reserve', ...args, '--json']);
const reservations = (dir) => readJson(dir, 'engineering/.ai-eos/adhoc.json').reservations;

test('lock reserve --ids admits up to the cap, queues the rest, and creates nothing for the queued', () => {
  const dir = project([], { models: { max_concurrent: { opus: 2 } } });
  // code-reviewer routes to opus; with no known-small scope it never spills.
  const r = reserve(dir, ['--ids', 'REVIEW-001,REVIEW-002,REVIEW-003', '--agent', 'code-reviewer']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.admitted, [{ id: 'REVIEW-001', model: 'opus' }, { id: 'REVIEW-002', model: 'opus' }]);
  assert.equal(r.json.queued.length, 1);
  assert.equal(r.json.queued[0].id, 'REVIEW-003');
  assert.match(r.json.queued[0].reason, /opus is at its cap \(2 of 2 running\)/);
  assert.deepEqual(reservations(dir).map((x) => [x.id, x.model]), [['REVIEW-001', 'opus'], ['REVIEW-002', 'opus']]);
  assert.equal(reservations(dir).some((x) => x.id === 'REVIEW-003'), false, 'queued: nothing is created');
  const text = aieos(dir, ['lock', 'reserve', '--ids', 'REVIEW-003', '--agent', 'code-reviewer']);
  assert.equal(text.code, 0, 'queued is not an error');
  assert.match(text.stdout, /Not reserved, queued \(capacity\): REVIEW-003 \(opus is at its cap/);
  assert.match(text.stdout, /aieos lock reserve --ids REVIEW-003 --agent code-reviewer/);
  assert.match(text.stdout, /after a running agent stops and frees capacity \(SubagentStop\)/);
  // A queued reservation is a held_by_model event for the timing report.
  assert.ok(events(dir).some((e) => e.type === 'held_by_model' && e.tasks[0].task_id === 'REVIEW-003' && e.tasks[0].adhoc === true));
  // A SubagentStop (release) frees the capacity: the same call now admits it.
  assert.equal(aieos(dir, ['lock', 'release', 'REVIEW-001']).code, 0);
  const again = reserve(dir, ['--ids', 'REVIEW-003', '--agent', 'code-reviewer']);
  assert.deepEqual(again.json.admitted, [{ id: 'REVIEW-003', model: 'opus' }]);
  assert.deepEqual(again.json.queued, []);
});

test('lock reserve spills a reservation down when its agent allows it: a small review to sonnet, a survey to haiku', () => {
  const dir = project([], { models: { max_concurrent: { opus: 1, sonnet: 1 } } });
  const reviews = reserve(dir, ['--ids', 'REVIEW-001,REVIEW-002,REVIEW-003', '--agent', 'code-reviewer', '--scope', 'small']);
  assert.deepEqual(reviews.json.admitted, [
    { id: 'REVIEW-001', model: 'opus' },
    { id: 'REVIEW-002', model: 'sonnet', spilled_from: 'opus' },
  ]);
  assert.deepEqual(reviews.json.queued.map((q) => q.id), ['REVIEW-003'], 'sonnet is full too and the floor of a review is sonnet');
  const shape = reservations(dir).find((x) => x.id === 'REVIEW-002');
  assert.deepEqual([shape.model, shape.spilled_from], ['sonnet', 'opus']);
  // The repository analyst (sonnet) may fall to haiku; sonnet is now taken by the spilled review.
  const repo = reserve(dir, ['--ids', 'REPO-001,REPO-002', '--agent', 'repository-analyst']);
  assert.deepEqual(repo.json.admitted, [{ id: 'REPO-001', model: 'haiku', spilled_from: 'sonnet' }, { id: 'REPO-002', model: 'haiku', spilled_from: 'sonnet' }]);
  const text = aieos(dir, ['lock', 'reserve', 'PLANDR-001', '--agent', 'task-planner']);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /Not reserved, queued/, 'a planner (opus, floor sonnet) finds both full');
  // Requirement analysts never spill.
  const dir2 = project([], { models: { max_concurrent: { sonnet: 1 } } });
  const req = reserve(dir2, ['--ids', 'REQAN-001,REQAN-002', '--agent', 'requirement-analyst']);
  assert.deepEqual(req.json.admitted.map((a) => a.id), ['REQAN-001']);
  assert.match(req.json.queued[0].reason, /never spills/);
});

test('lock reserve counts running task locks and honours an explicit --model; old reservations count as their agent default', () => {
  const dir = project([task('TA-001', { complexity: 'L' }), task('TB-001', { complexity: 'L' })], { models: { max_concurrent: { opus: 3 }, spill: { enabled: false } } });
  approve(dir);
  assert.equal(aieos(dir, ['lock', 'acquire', 'TA-001']).code, 0);
  assert.equal(aieos(dir, ['lock', 'acquire', 'TB-001']).code, 0);
  // An old reservation (no recorded model) of an opus agent counts as opus.
  write(dir, 'engineering/.ai-eos/adhoc.json', { reservations: [{ id: 'ARCHAN-001', agent: 'architecture-analyst', agent_type: 'ai-eos:architecture-analyst', reserved_at: new Date().toISOString(), agent_id: null, bound_at: null }] });
  const r = reserve(dir, ['--ids', 'SEC-001,SEC-002', '--agent', 'security-engineer']);
  assert.deepEqual(r.json.admitted, [], '2 locks + 1 old reservation fill opus (3)');
  assert.equal(r.json.queued.length, 2);
  assert.equal(r.json.capacity.by_family.opus, 3);
  // An explicit sonnet model has room.
  const s = reserve(dir, ['SEC-001', '--agent', 'security-engineer', '--model', 'sonnet']);
  assert.deepEqual(s.json.admitted, [{ id: 'SEC-001', model: 'sonnet' }]);
  assert.equal(s.json.reservation.model, 'sonnet');
  assert.match(aieos(dir, ['lock', 'reserve', 'SEC-002', '--agent', 'security-engineer', '--model', 'haiku']).stdout, /Launch it with model "haiku"/);
  assert.equal(reservations(dir).find((x) => x.id === 'ARCHAN-001').model, undefined, 'the old record is left as it was');
});

test('lock reserve: single-id form stays compatible; queued is exit 0 with a null reservation; bad input is refused before anything is reserved', () => {
  const dir = project([], { models: { max_concurrent: { opus: 1 } } });
  const one = reserve(dir, ['ARCHAN-001', '--agent', 'architecture-analyst']);
  assert.equal(one.code, 0);
  assert.equal(one.json.ok, true);
  assert.equal(one.json.reservation.id, 'ARCHAN-001');
  assert.equal(one.json.reservation.model, 'opus');
  assert.deepEqual(one.json.admitted, [{ id: 'ARCHAN-001', model: 'opus' }]);
  const text = aieos(dir, ['lock', 'reserve', 'ARCHREV-001', '--agent', 'architecture-analyst']);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /Not reserved, queued \(capacity\): ARCHREV-001/);
  assert.match(text.stdout, /aieos lock reserve ARCHREV-001 --agent architecture-analyst/);
  const queued = reserve(dir, ['ARCHREV-001', '--agent', 'architecture-analyst']);
  assert.equal(queued.code, 0);
  assert.equal(queued.json.reservation, null);
  assert.equal(queued.json.admitted.length, 0);
  assert.equal(queued.json.queued[0].id, 'ARCHREV-001');
  assert.equal(reservations(dir).length, 1);
  // Admitted text says which model to launch with.
  const dir2 = project([]);
  assert.match(aieos(dir2, ['lock', 'reserve', 'REPO-001', '--agent', 'repository-analyst']).stdout, /^Reserved REPO-001 for ai-eos:repository-analyst; its first action must be `aieos claim REPO-001`\. Launch it with model "sonnet"/);
  // Validation happens before anything is reserved.
  const bad = reserve(dir2, ['--ids', 'REPO-002,REVIEW-001', '--agent', 'repository-analyst']);
  assert.notEqual(bad.code, 0, 'REVIEW-001 belongs to code-reviewer');
  assert.equal(reservations(dir2).length, 1, 'REPO-002 was not reserved either');
  assert.notEqual(reserve(dir2, ['--ids', 'REPO-001,REPO-003', '--agent', 'repository-analyst']).code, 0, 'REPO-001 is already reserved');
  assert.equal(reservations(dir2).length, 1);
  assert.equal(reserve(dir2, ['REPO-004', '--ids', 'REPO-005', '--agent', 'repository-analyst']).code, 2, 'an ID and --ids together is a usage error');
  assert.equal(reserve(dir2, ['--agent', 'repository-analyst']).code, 2);
  assert.equal(reserve(dir2, ['--ids', 'REPO-006']).code, 2, '--agent is required');
  assert.equal(reserve(dir2, ['REPO-006', '--agent', 'repository-analyst', '--scope', 'big']).code, 2);
  assert.match(aieos(dir2, ['lock', 'reserve']).stderr, /--ids A,B,C/, 'the usage string names the batch form');
  // Duplicates in --ids are reserved once.
  const dup = reserve(dir2, ['--ids', 'REPO-010,REPO-010', '--agent', 'repository-analyst']);
  assert.deepEqual(dup.json.admitted.map((a) => a.id), ['REPO-010']);
});

test('lock reserve respects the overall ceiling (max_parallel_agents counts every agent kind)', () => {
  const dir = project([], { max_parallel_agents: 2 });
  const r = reserve(dir, ['--ids', 'REPO-001,REPO-002,REPO-003', '--agent', 'repository-analyst']);
  assert.deepEqual(r.json.admitted.map((a) => a.id), ['REPO-001', 'REPO-002']);
  assert.match(r.json.queued[0].reason, /overall ceiling max_parallel_agents \(2\)/);
  assert.equal(r.json.capacity.ceiling, 2);
});

test('admit and countInUse (pure): a batch takes capacity one after the other; unknown families count toward the total only', () => {
  const config = cfg({ max_concurrent: { opus: 1 } }, { max_parallel_agents: 4 });
  const ledger = countInUse({
    locks: [{ task_id: 'A', model: 'opus' }, { task_id: 'B' }],
    reservations: [{ id: 'REPO-001', model: 'inherit' }, { id: 'REVIEW-001', agent: 'code-reviewer' }],
    lockFamily: () => 'sonnet',
    reservationFamily: (r) => agentFamily(config, r.agent),
  });
  assert.deepEqual(ledger, { by_family: { opus: 2, sonnet: 1 }, total: 4 });
  assert.equal(admit(ledger, { agent: 'repository-analyst' }, config).ok, false, 'the ceiling of 4 is reached');
  const fresh = { by_family: {}, total: 0 };
  const a = admit(fresh, { agent: 'architecture-analyst' }, config);
  const b = admit(fresh, { agent: 'architecture-analyst' }, config);
  assert.deepEqual([a.ok, a.model, b.ok, b.cap, b.in_use], [true, 'opus', false, 1, 1]);
  const inherit = admit(fresh, { agent: 'repository-analyst', model: 'inherit' }, config);
  assert.deepEqual([inherit.ok, inherit.model], [true, 'inherit']);
  assert.deepEqual(fresh, { by_family: { opus: 1 }, total: 2 }, 'inherit adds to the total, not to a family');
  assert.equal(admit({ by_family: {}, total: 0 }, { agent: 'code-reviewer' }, cfg({ enabled: false })).model, 'inherit', 'routing disabled: no caps');
});

test('policy: the batch and --model/--scope forms of lock reserve are orchestrator-only, like the single form', () => {
  const AIEOS_PATH = aieosScript();
  const ROOT = '/repo';
  const ctx = (actor) => ({
    actor, config: structuredClone(DEFAULTS), aieosPath: AIEOS_PATH, root: ROOT, toolName: 'Bash', autoAllow: true,
    relToRoot: (abs) => (toPosix(abs).startsWith(`${ROOT}/`) ? toPosix(abs).slice(ROOT.length + 1) : null),
    writeCheck: () => ({ decision: null }), currentBranch: () => 'feature/x', checkCommand: () => null,
  });
  const run = (cmd, actor) => evaluateCommand(`node "${AIEOS_PATH}" ${cmd}`, ctx(actor)).decision;
  const main = actorOf(null, null);
  const forms = [
    'lock reserve --ids REPO-001,REPO-002 --agent repository-analyst',
    'lock reserve --ids REVIEW-001,REVIEW-002 --agent code-reviewer --model sonnet --scope small',
    'lock reserve REVIEW-003 --agent code-reviewer --model haiku',
  ];
  for (const cmd of forms) {
    assert.equal(run(cmd, main), 'allow', `the orchestrator: ${cmd}`);
    for (const actor of [actorOf('ai-eos:code-reviewer', 'r-1'), actorOf('ai-eos:backend-engineer', 'e-1'), actorOf('ai-eos:repository-analyst', 'a-1')]) {
      assert.equal(run(cmd, actor), 'deny', `${actor.kind}: ${cmd}`);
    }
  }
});

// ---------------------------------------------------------------- estimates honour the caps

test('estimate: ~40 S/M tasks with caps 5/5 and spill are no slower than the same caps without spill, and caps cost time versus none', () => {
  const tasks = Array.from({ length: 40 }, (_, i) => task(`T${String(i).padStart(2, '0')}`, { complexity: i % 2 ? 'M' : 'S' }));
  const plan = { tasks };
  const minutes = { XS: 5, S: 10, M: 20, L: 35, XL: 60 };
  const run = (config) => simulate({ plan, minutes, verify_minutes: 2, slots: 50, scheduling: 'rolling', config }).makespan_ms;
  const uncapped = run(null);
  const noCaps = run(cfg({ max_concurrent: { fable: null, opus: null, sonnet: null } }));
  const spill = run(cfg());
  const noSpill = run(cfg({ spill: { enabled: false } }));
  assert.equal(uncapped, 22 * MIN, 'without a config the model caps are ignored: every task starts at once, the slowest (M) takes 22');
  assert.equal(noCaps, uncapped, 'all caps lifted = the same');
  assert.ok(spill <= noSpill, `spill (${spill / MIN}m) is no slower than waiting (${noSpill / MIN}m)`);
  assert.ok(spill < noSpill, 'and with 40 sonnet tasks on 5 slots it is much faster');
  assert.equal(spill, 22 * MIN, 'the overflow runs on haiku, which has no cap: the whole plan fits in one round');
  // Sonnet: 20 S + 20 M tasks in rounds of 5: 20 × 12 + 20 × 22 = 680 of agent time over 5 slots = 136 minutes.
  assert.equal(noSpill, 136 * MIN);
  // The same figure through the plan-check estimate.
  const est = { minutes, verify_minutes: 2, source: 'defaults', samples: 0, by_complexity: {} };
  const plain = planEstimate(plan, est, { slots: 50 });
  const capped = planEstimate(plan, est, { slots: 50, config: cfg({ spill: { enabled: false } }) });
  assert.equal(plain.rolling_ms, 22 * MIN);
  assert.equal(capped.rolling_ms, 136 * MIN);
  assert.equal(planEstimate(plan, est, { slots: 50, config: cfg() }).rolling_ms, 22 * MIN);
  assert.ok(capped.speculative_ms >= planEstimate(plan, est, { slots: 50, config: cfg() }).speculative_ms, 'the speculative simulation honours caps and spill too');
});

test('estimate: work that must not spill (XL, P2) keeps waiting for its own family; a spilled task counts against the family it moved to', () => {
  const xl = Array.from({ length: 6 }, (_, i) => task(`X${i}`, { complexity: 'XL' }));
  const minutes = { XS: 5, S: 10, M: 20, L: 35, XL: 60 };
  const r = simulate({ plan: { tasks: xl }, minutes, verify_minutes: 0, slots: 50, config: cfg({ max_concurrent: { opus: 2 } }) });
  assert.equal(r.makespan_ms, 180 * MIN, 'six XL on two opus slots: three rounds of 60, they never spill');
  const p2 = Array.from({ length: 4 }, (_, i) => task(`P${i}`, { complexity: 'S', permission_level: 'P2' }));
  assert.equal(simulate({ plan: { tasks: p2 }, minutes, verify_minutes: 0, slots: 50, config: cfg({ max_concurrent: { opus: 2 } }) }).makespan_ms, 20 * MIN, 'P2 routes to opus and waits: two rounds of 10');
  // Haiku capped at 2 and sonnet at 1: S tasks fill sonnet (1) then haiku (2); the rest wait for either.
  const s = Array.from({ length: 6 }, (_, i) => task(`S${i}`, { complexity: 'S' }));
  const sim = simulate({ plan: { tasks: s }, minutes, verify_minutes: 0, slots: 50, config: cfg({ max_concurrent: { sonnet: 1, haiku: 2 } }) });
  assert.equal(sim.makespan_ms, 20 * MIN, 'three at a time (1 sonnet + 2 haiku): two rounds');
  // Locks recorded on the real state keep their family in the simulation.
  const state = { state: 'IN_PROGRESS', tasks: { S0: { state: 'IN_PROGRESS' } } };
  const locks = { locks: [{ task_id: 'S0', files_owned: ['src/s0/**'], acquired_at: new Date().toISOString(), model: 'haiku', spilled_from: 'sonnet' }] };
  const live = simulate({ plan: { tasks: s }, minutes, verify_minutes: 0, slots: 50, config: cfg({ max_concurrent: { sonnet: 1, haiku: 2 } }), state, locks, now: Date.now() });
  assert.ok(live.makespan_ms <= 20 * MIN + 1000);
});
