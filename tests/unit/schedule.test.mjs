// Rolling scheduler (1.6.0): critical-path ranking, dispatch across waves, ownership overlap, parallelism.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { computeWaves } from '../../plugins/ai-eos/scripts/lib/plan.mjs';
import { criticalPath, parallelism, selectDispatchable } from '../../plugins/ai-eos/scripts/lib/schedule.mjs';
import { aieos, cleanup, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const REQS = '# Requirements\n\n## REQ-001 — Health endpoint\n| Field | Value |\n|---|---|\n| Status | approved |\n';

function task(id, overrides = {}) {
  return {
    task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
    agent: 'backend-engineer', priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`],
    acceptance_criteria: ['It works as specified'],
    validation: [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' }],
    expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...overrides,
  };
}

const stateOf = (map) => ({ state: 'IN_PROGRESS', tasks: Object.fromEntries(Object.entries(map).map(([id, s]) => [id, { state: s }])) });
const lock = (t) => ({ task_id: t.task_id, agent: t.agent, files_owned: t.files_owned });

test('criticalPath ranks by own weight plus the heaviest dependent chain', () => {
  const plan = { tasks: [
    task('A', { complexity: 'S' }), // 2
    task('B', { complexity: 'XL', depends_on: ['A'] }), // 8
    task('C', { complexity: 'XS', depends_on: ['A'] }), // 1
    task('D', { complexity: 'M', depends_on: ['B'] }), // 3
    task('E', { complexity: 'L' }), // 5
  ] };
  const cp = criticalPath(plan);
  assert.deepEqual(cp.rank, { A: 13, B: 11, C: 1, D: 3, E: 5 });
  assert.deepEqual(cp.path, ['A', 'B', 'D']);
  assert.equal(cp.length, 13);
  // With state, VERIFIED tasks weigh nothing: the remaining critical path.
  const rest = criticalPath(plan, { state: stateOf({ A: 'VERIFIED', B: 'VERIFIED' }) });
  assert.equal(rest.rank.A, 3);
  assert.deepEqual(rest.path, ['E']);
  // Deterministic and cycle-safe.
  assert.deepEqual(criticalPath(plan), cp);
  const cyc = criticalPath({ tasks: [task('X', { depends_on: ['Y'] }), task('Y', { depends_on: ['X'] })] });
  assert.ok(Number.isFinite(cyc.length));
});

// Waves: [A], [B, C, F], [D]. A and B are VERIFIED, C runs, F (wave 2) and D (wave 3, depends on B) are ready.
function par1() {
  const tasks = [
    task('TA-001'), task('TB-001', { depends_on: ['TA-001'] }), task('TC-001', { depends_on: ['TA-001'] }), task('TF-001', { depends_on: ['TA-001'] }),
    task('TD-001', { depends_on: ['TB-001'], complexity: 'L' }),
  ];
  const plan = { tasks };
  assert.deepEqual(computeWaves(tasks).waves, [['TA-001'], ['TB-001', 'TC-001', 'TF-001'], ['TD-001']]);
  const state = stateOf({ 'TA-001': 'VERIFIED', 'TB-001': 'VERIFIED', 'TC-001': 'IN_PROGRESS' });
  const locks = { locks: [lock(tasks[2])] };
  return { plan, state, locks, tasks };
}

test('PAR-1: rolling dispatches a wave-3 task while an earlier-wave task still runs', () => {
  const { plan, state, locks } = par1();
  const r = selectDispatchable({ plan, state, locks, config: { max_parallel_agents: 3 } });
  assert.deepEqual(r.ready.sort(), ['TD-001', 'TF-001']);
  assert.equal(r.free_slots, 2);
  assert.deepEqual(r.dispatchable, ['TD-001', 'TF-001'], 'D (rank 5) ahead of F (rank 2), both disjoint from C');
  assert.deepEqual(r.blocked_by_overlap, []);
});

test('PAR-1: scheduling "waves" reproduces 1.5.0 (first wave with a ready task only)', () => {
  const dir = project(par1().tasks, { max_parallel_agents: 3, scheduling: 'waves' });
  // A and B verified, C in progress: written directly, as the engine would have left them.
  const st = readJson(dir, 'engineering/.ai-eos/state.json');
  for (const [id, s] of Object.entries({ 'TA-001': 'VERIFIED', 'TB-001': 'VERIFIED', 'TC-001': 'IN_PROGRESS' })) st.tasks[id] = { updated_at: new Date().toISOString(), history: [], ...(st.tasks[id] || {}), state: s };
  write(dir, 'engineering/.ai-eos/state.json', st);
  const locks = readJson(dir, 'engineering/.ai-eos/locks.json');
  locks.locks = [{ task_id: 'TC-001', agent: 'backend-engineer', files_owned: ['src/tc-001/**'], acquired_at: new Date().toISOString() }];
  write(dir, 'engineering/.ai-eos/locks.json', locks);
  const wr = aieos(dir, ['tasks', 'ready', '--json']);
  assert.ok(wr.json, wr.stderr);
  const waves = wr.json;
  assert.equal(waves.scheduling, 'waves');
  assert.deepEqual(waves.dispatchable, ['TF-001'], 'D waits for wave 2');
  const cfg = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...cfg, scheduling: 'rolling' });
  const rolling = aieos(dir, ['tasks', 'ready', '--json']).json;
  assert.equal(rolling.scheduling, 'rolling');
  assert.deepEqual(rolling.dispatchable, ['TD-001', 'TF-001']);
  assert.deepEqual(rolling.blocked_by_overlap, []);
  assert.ok(Array.isArray(rolling.critical_path));
});

test('PAR-2: the critical path goes first when slots are scarce', () => {
  const tasks = [
    task('A', { complexity: 'S' }), task('B', { complexity: 'XL', depends_on: ['A'] }),
    task('C', { complexity: 'M', priority: 'critical' }), task('E', { complexity: 'XS', priority: 'critical' }),
  ];
  const r = selectDispatchable({ plan: { tasks }, state: stateOf({}), locks: { locks: [] }, config: { max_parallel_agents: 1 } });
  assert.deepEqual(r.dispatchable, ['A'], 'A heads a chain of weight 10; C weighs 3');
  assert.deepEqual(r.critical_path, ['A', 'B']);
  const two = selectDispatchable({ plan: { tasks }, state: stateOf({}), locks: { locks: [] }, config: { max_parallel_agents: 7 }, max: 2 });
  assert.deepEqual(two.dispatchable, ['A', 'C']);
  // Equal rank: priority, then ID.
  const tie = selectDispatchable({ plan: { tasks: [task('Z', { priority: 'critical' }), task('Y', { priority: 'low' }), task('X')] }, state: stateOf({}), locks: { locks: [] }, config: { max_parallel_agents: 3 } });
  assert.deepEqual(tie.dispatchable, ['Z', 'X', 'Y']);
});

test('a candidate overlapping a running lock or an earlier pick is held back', () => {
  const tasks = [
    task('A', { files_owned: ['src/**'] }),
    task('B', { files_owned: ['src/api/**'], complexity: 'L' }),
    task('C', { files_owned: ['docs/**'] }),
    task('D', { files_owned: ['src/api/routes.js'] }),
  ];
  const r = selectDispatchable({ plan: { tasks }, state: stateOf({ A: 'IN_PROGRESS' }), locks: { locks: [lock(tasks[0])] }, config: { max_parallel_agents: 7 } });
  assert.deepEqual(r.dispatchable, ['C']);
  assert.deepEqual(r.blocked_by_overlap, [{ task_id: 'B', conflicts_with: ['A'] }, { task_id: 'D', conflicts_with: ['A'] }]);
  const free = selectDispatchable({ plan: { tasks: tasks.slice(1) }, state: stateOf({}), locks: { locks: [] }, config: { max_parallel_agents: 7 } });
  assert.deepEqual(free.dispatchable, ['B', 'C']);
  assert.deepEqual(free.blocked_by_overlap, [{ task_id: 'D', conflicts_with: ['B'] }]);
  const full = selectDispatchable({ plan: { tasks: tasks.slice(1) }, state: stateOf({}), locks: { locks: [lock(tasks[2])] }, config: { max_parallel_agents: 1 } });
  assert.equal(full.free_slots, 0);
  assert.deepEqual(full.dispatchable, []);
});

test('PAR-7: parallelism numbers', () => {
  const tasks = [
    task('A', { complexity: 'S' }), task('B', { complexity: 'XL', depends_on: ['A'] }),
    task('C', { complexity: 'M' }), task('D', { complexity: 'XS' }),
  ];
  const p = parallelism({ tasks }, computeWaves(tasks).waves);
  assert.deepEqual(p, { tasks: 4, waves: 2, max_width: 3, critical_path: ['A', 'B'], critical_length: 10, total_weight: 14, speedup: 1.4 });
});

function project(tasks, config = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', REQS);
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  const cfg = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...cfg, require_plan_approval: false, ...config });
  return dir;
}

test('PAR-7: plan check reports parallelism and names the globs behind a serialized pair', () => {
  const dir = project([
    task('BE-001', { files_owned: ['src/**'], complexity: 'M' }),
    task('BE-002', { files_owned: ['src/server/**', 'docs/api.md'] }),
    task('BE-003', { files_owned: ['public/**'], depends_on: ['BE-001'] }),
  ]);
  const r = aieos(dir, ['plan', 'check', '--json']).json;
  assert.equal(r.ok, true, r.errors.join('\n'));
  assert.deepEqual(r.parallelism, { tasks: 3, waves: 2, max_width: 2, critical_path: ['BE-001', 'BE-003'], critical_length: 5, total_weight: 7, speedup: 1.4 });
  assert.ok(r.warnings.some((w) => w.includes('BE-002 serialized after BE-001') && w.includes('`src/server/**` ↔ `src/**`')), r.warnings.join('\n'));
  const text = aieos(dir, ['plan', 'check']).stdout;
  assert.match(text, /parallelism: 3 task\(s\), 2 wave\(s\), max width 2; critical path BE-001 → BE-003 \(weight 5 of 7\); speedup ×1\.4/);
});

test('tasks dispatch: rolling takes the critical path, waves keeps priority order; events record the scheduler', () => {
  const tasks = [
    task('TA-001', { complexity: 'S' }), task('TB-001', { complexity: 'XL', depends_on: ['TA-001'] }),
    task('TC-001', { complexity: 'XS', priority: 'critical' }),
  ];
  const run = (scheduling) => {
    const dir = project(tasks, { max_parallel_agents: 1, scheduling });
    aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
    assert.equal(aieos(dir, ['plan', 'check', '--submit']).code, 0);
    const r = aieos(dir, ['tasks', 'dispatch', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    return { dir, json: r.json };
  };
  const rolling = run('rolling');
  assert.equal(rolling.json.scheduling, 'rolling');
  assert.deepEqual(rolling.json.critical_path, ['TA-001', 'TB-001']);
  const [d] = rolling.json.dispatches;
  // rank is minutes of the remaining chain since 1.10.0: TA (S 10 + 2 verify) then TB (XL 60 + 2 verify).
  assert.deepEqual([d.task_id, d.wave, d.rank, d.critical], ['TA-001', 1, 74, true]);
  const events = read(rolling.dir, 'engineering/.ai-eos/events.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  const ev = events.find((e) => e.type === 'dispatch' && e.task_id === 'TA-001');
  assert.deepEqual([ev.scheduling, ev.rank, ev.critical, ev.wave], ['rolling', 74, true, 1]);

  const waves = run('waves');
  assert.equal(waves.json.scheduling, 'waves');
  assert.deepEqual(waves.json.dispatches.map((x) => [x.task_id, x.wave, x.critical]), [['TC-001', 1, false]], '1.5.0: wave 1 by priority');
});

test('models.max_concurrent (default fable/opus/sonnet 5, haiku none) caps each family while other models fill the slots', () => {
  const mk = (id) => ({ task_id: id, files_owned: [`src/${id}/**`], depends_on: [], agent: 'backend-engineer', complexity: 'M', priority: 'normal' });
  const tasks = Array.from({ length: 30 }, (_, i) => mk(`T-${String(i).padStart(3, '0')}`));
  const family = (id) => (Number(id.slice(2)) < 12 ? 'opus' : Number(id.slice(2)) < 24 ? 'sonnet' : 'haiku');
  const r = selectDispatchable({ plan: { tasks }, state: stateOf({}), locks: { locks: [] }, config: { max_parallel_agents: 50 }, modelOf: family });
  const count = (f) => r.dispatchable.filter((id) => family(id) === f).length;
  assert.equal(count('opus'), 5);
  assert.equal(count('sonnet'), 5);
  assert.equal(count('haiku'), 6);
  assert.equal(r.dispatchable.length, 16);
  assert.equal(r.held_by_model.length, 14);
  assert.deepEqual(r.spilled, [], 'no spillOf: nothing spills, over-cap tasks are held back');
  const raised = selectDispatchable({ plan: { tasks }, state: stateOf({}), locks: { locks: [] }, config: { max_parallel_agents: 50, models: { max_concurrent: { opus: 8, sonnet: 8 } } }, modelOf: family });
  assert.equal(raised.dispatchable.filter((id) => family(id) === 'opus').length, 8);
  assert.equal(raised.dispatchable.filter((id) => family(id) === 'sonnet').length, 8);
  const off = selectDispatchable({ plan: { tasks }, state: stateOf({}), locks: { locks: [] }, config: { max_parallel_agents: 25, models: { enabled: false } }, modelOf: family });
  assert.equal(off.dispatchable.length, 25);
});
