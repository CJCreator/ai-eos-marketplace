// Duration estimates (1.6.0, P7/P8): history-based minutes, the scheduler simulation, the time budget,
// overdue locks and progress.eta_ms.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { durationSamples, formatDuration, minutesFromSamples, simulate, taskMinutes } from '../../plugins/ai-eos/scripts/lib/estimate.mjs';
import { aieos, cleanup, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const MIN = 60000;
const MINUTES = { XS: 5, S: 10, M: 20, L: 35, XL: 60 };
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

// Durations with verify 2: A 12, B 62, C 22, D 12, E 12. D and E overlap (src/** vs src/api/**).
// Ranks (minutes, the scheduler ranks by them): A 74 (A then B), B 62, C 22, D 24 (D then E: the overlap serializes
// them, so the pair counts as a chain), E 12.
const FIXTURE = { tasks: [
  task('A', { files_owned: ['a/**'] }),
  task('B', { complexity: 'XL', depends_on: ['A'], files_owned: ['b/**'] }),
  task('C', { complexity: 'M', files_owned: ['c/**'] }),
  task('D', { files_owned: ['src/**'] }),
  task('E', { files_owned: ['src/api/**'] }),
] };
const sim = (opts) => simulate({ plan: FIXTURE, minutes: MINUTES, verify_minutes: 2, ...opts });
const span = (r, id) => [r.by_task[id].start_ms / MIN, r.by_task[id].end_ms / MIN];

test('PAR-9: rolling simulation matches the hand-computed schedule (2 slots)', () => {
  // t0: A (74) and D (24: it heads the D-then-E chain, ahead of C's 22); E overlaps D and waits. t12: A and D done
  // -> B (62) and C (22); E (12) waits for a slot. t34: C done -> E. B ends at 74.
  const r = sim({ slots: 2, scheduling: 'rolling' });
  assert.deepEqual(span(r, 'A'), [0, 12]);
  assert.deepEqual(span(r, 'D'), [0, 12]);
  assert.deepEqual(span(r, 'B'), [12, 74]);
  assert.deepEqual(span(r, 'C'), [12, 34]);
  assert.deepEqual(span(r, 'E'), [34, 46], 'E is serialized after D by the ownership overlap');
  assert.equal(r.makespan_ms, 74 * MIN);
});

test('PAR-9: waves (barrier per wave), serial and the slot limit', () => {
  // computeWaves: [A, C, D] (E serialized after D), [B, E]. Wave 1 on 2 slots: A 0-12, C 0-22, D 12-24.
  // Wave 2 from 24: B 24-86, E 24-36.
  const w = sim({ slots: 2, scheduling: 'waves' });
  assert.deepEqual(span(w, 'D'), [12, 24]);
  assert.deepEqual(span(w, 'B'), [24, 86]);
  assert.deepEqual(span(w, 'E'), [24, 36]);
  assert.equal(w.makespan_ms, 86 * MIN);
  assert.equal(sim({ slots: 2, scheduling: 'serial' }).makespan_ms, 120 * MIN, '12 + 62 + 22 + 12 + 12');
  assert.equal(sim({ slots: 1, scheduling: 'rolling' }).makespan_ms, 120 * MIN, 'one slot is serial');
  // Plenty of slots: A, C, D at 0; E still waits for D (overlap), B for A.
  const wide = sim({ slots: 5, scheduling: 'rolling' });
  assert.deepEqual(span(wide, 'E'), [12, 24]);
  assert.equal(wide.makespan_ms, 74 * MIN);
});

test('simulate from the current state: VERIFIED done, running locks keep their slot and elapsed time counts', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const state = { state: 'IN_PROGRESS', tasks: { A: { state: 'VERIFIED' }, B: { state: 'IN_PROGRESS' } } };
  const locks = { locks: [{ task_id: 'B', files_owned: ['b/**'], acquired_at: new Date(now - 30 * MIN).toISOString() }] };
  const r = sim({ slots: 2, scheduling: 'rolling', state, locks, now });
  assert.deepEqual(span(r, 'B'), [0, 32], '60 - 30 elapsed + 2 verification');
  assert.equal(r.by_task.A, undefined);
  // One free slot: D 0-12 first (it heads the D-then-E chain), C 12-34; E overlaps D and takes B's slot at 32 -> 44.
  assert.deepEqual(span(r, 'D'), [0, 12]);
  assert.deepEqual(span(r, 'C'), [12, 34]);
  assert.deepEqual(span(r, 'E'), [32, 44]);
  assert.equal(r.makespan_ms, 44 * MIN);
  assert.equal(formatDuration(70 * MIN), '~1h10m');
  assert.equal(formatDuration(45 * MIN), '~45m');
});

const iso = (m) => new Date(Date.parse('2026-01-01T00:00:00Z') + m * MIN).toISOString();
const history = (start, end) => [{ at: iso(start), to: 'IN_PROGRESS' }, { at: iso(end), to: 'REPORTED' }];

test('minutes per complexity: median of ≥3 recorded durations, defaults per complexity otherwise', () => {
  const plan = { tasks: [task('S1'), task('S2'), task('S3'), task('M1', { complexity: 'M' }), task('M2', { complexity: 'M' })] };
  const state = { tasks: {
    S1: { history: history(0, 4) }, S2: { history: history(0, 8) }, M1: { history: history(0, 40) }, M2: { history: history(0, 50) },
    // A retry: IN_PROGRESS -> READY -> IN_PROGRESS -> REPORTED counts from the last start only.
    S3: { history: [{ at: iso(0), to: 'IN_PROGRESS' }, { at: iso(30), to: 'READY' }, ...history(40, 46)] },
  } };
  assert.deepEqual(durationSamples(state, plan).map((s) => [s.task_id, s.ms / MIN]).sort(), [['M1', 40], ['M2', 50], ['S1', 4], ['S2', 8], ['S3', 6]]);

  const dir = tempProject('node-web');
  dirs.push(dir);
  // Two archived workflows plus the current one.
  write(dir, 'engineering/archive/WF-1/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'P1', tasks: plan.tasks.slice(0, 2) });
  write(dir, 'engineering/archive/WF-1/.ai-eos/state.json', { tasks: { S1: state.tasks.S1, S2: state.tasks.S2 } });
  write(dir, 'engineering/archive/WF-2/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'P2', tasks: plan.tasks.slice(2) });
  write(dir, 'engineering/archive/WF-2/.ai-eos/state.json', { tasks: { S3: state.tasks.S3, M1: state.tasks.M1, M2: state.tasks.M2 } });
  const est = taskMinutes(dir, { estimates: { XS: 5, S: 10, M: 20, L: 35, XL: 60, verify_minutes: 3 } });
  assert.equal(est.minutes.S, 6, 'median of 4, 6, 8');
  assert.equal(est.minutes.M, 20, 'two samples only: default');
  assert.equal(est.minutes.XL, 60);
  assert.equal(est.verify_minutes, 3);
  assert.equal(est.source, 'history');
  assert.equal(est.samples, 5);
  assert.deepEqual(est.by_complexity.M, { minutes: 20, source: 'defaults', samples: 2 });
  assert.equal(minutesFromSamples({}).source, 'defaults');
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

test('PAR-10: plan check reports the estimate and, over budget, names the L/XL critical-path tasks', () => {
  const tasks = [
    task('BE-001', { complexity: 'S' }), task('BE-002', { complexity: 'XL', depends_on: ['BE-001'] }),
    task('BE-003', { complexity: 'L', depends_on: ['BE-002'] }), task('BE-004', { complexity: 'L' }),
  ];
  const dir = project(tasks, { max_parallel_agents: 7 });
  const ok = aieos(dir, ['plan', 'check', '--json']).json;
  assert.equal(ok.ok, true, ok.errors.join('\n'));
  // Rolling: BE-001 12, BE-002 62, BE-003 37 in a chain = 111; BE-004 alongside.
  assert.equal(ok.estimate.rolling_ms, 111 * MIN);
  assert.equal(ok.estimate.serial_ms, (12 + 62 + 37 + 37) * MIN);
  assert.equal(ok.estimate.waves_ms, (37 + 62 + 37) * MIN, 'waves [BE-001, BE-004], [BE-002], [BE-003]');
  assert.equal(ok.estimate.source, 'defaults');
  assert.equal(ok.estimate.over_budget, false);
  assert.ok(!ok.warnings.some((w) => w.includes('time_budget_minutes')));

  write(dir, 'engineering/ai-eos.config.json', { ...readJson(dir, 'engineering/ai-eos.config.json'), time_budget_minutes: 60 });
  const over = aieos(dir, ['plan', 'check', '--json']).json;
  assert.equal(over.ok, true, 'a budget warning does not fail the plan');
  assert.equal(over.estimate.over_budget, true);
  assert.deepEqual(over.estimate.split, ['BE-002', 'BE-003'], 'BE-004 is L but not on the critical path');
  const warning = over.warnings.find((w) => w.includes('time_budget_minutes 60'));
  assert.ok(warning, over.warnings.join('\n'));
  assert.match(warning, /BE-002 \(XL\), BE-003 \(L\)/);
  assert.ok(!warning.includes('BE-004'));
  const text = aieos(dir, ['plan', 'check']).stdout;
  assert.match(text, /estimate: ~1h51m with 7 slot\(s\) \(waves ~2h16m, one agent ~2h28m; default minutes\)/);
  assert.match(text, /warning: Estimated ~1h51m exceeds time_budget_minutes 60/);
});

test('PAR-11: a lock running past overdue_factor × its estimate is OVERDUE', () => {
  const tasks = [task('BE-001', { complexity: 'S' }), task('BE-002', { complexity: 'XL' })];
  const dir = project(tasks);
  const st = readJson(dir, 'engineering/.ai-eos/state.json');
  st.state = 'IN_PROGRESS';
  for (const id of ['BE-001', 'BE-002']) st.tasks[id] = { state: 'IN_PROGRESS', updated_at: st.updated_at, history: [] };
  write(dir, 'engineering/.ai-eos/state.json', st);
  const ago = (m) => new Date(Date.now() - m * MIN).toISOString();
  write(dir, 'engineering/.ai-eos/locks.json', { locks: [
    // S = 10 min: 25 min > 2 × 10 -> overdue (even with recent activity: bound just now).
    { task_id: 'BE-001', agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: ['src/be-001/**'], acquired_at: ago(25), agent_id: 'a1', bound_at: ago(0) },
    // XL = 60 min: 25 min is fine.
    { task_id: 'BE-002', agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: ['src/be-002/**'], acquired_at: ago(25), agent_id: null, bound_at: null },
  ] });
  const list = aieos(dir, ['lock', 'list', '--json']).json;
  assert.deepEqual(list.overdue, ['BE-001']);
  const l1 = list.locks.find((l) => l.task_id === 'BE-001');
  assert.equal(l1.estimate_ms, 10 * MIN);
  assert.equal(l1.stale, false);
  assert.match(aieos(dir, ['lock', 'list']).stdout, /BE-001 .*OVERDUE \(running 25m, estimate 10m/);
  assert.doesNotMatch(aieos(dir, ['lock', 'list']).stdout, /BE-002 .*OVERDUE/);
  assert.deepEqual(aieos(dir, ['tasks', 'ready', '--json']).json.overdue, ['BE-001']);
  const status = aieos(dir, ['state', 'get', '--json']).json;
  assert.deepEqual(status.overdue, ['BE-001']);
  assert.equal(status.locks.find((l) => l.task_id === 'BE-001').overdue, true);
  // A larger factor: not overdue any more.
  write(dir, 'engineering/ai-eos.config.json', { ...readJson(dir, 'engineering/ai-eos.config.json'), overdue_factor: 3 });
  assert.deepEqual(aieos(dir, ['lock', 'list', '--json']).json.overdue, []);
});

test('dispatch carries estimate_ms and a transition writes progress.eta_ms', () => {
  const tasks = [task('TA-001', { complexity: 'M' }), task('TB-001', { complexity: 'S', depends_on: ['TA-001'] })];
  const dir = project(tasks, { max_parallel_agents: 2 });
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
  assert.equal(aieos(dir, ['plan', 'check', '--submit']).code, 0);
  // READY: nothing runs yet; M 22 + S 12.
  assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').progress.eta_ms, 34 * MIN);
  const r = aieos(dir, ['tasks', 'dispatch', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.dispatches[0].estimate_ms, 20 * MIN);
  const events = read(dir, 'engineering/.ai-eos/events.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.find((e) => e.type === 'dispatch').estimate_ms, 20 * MIN);
  // After the lock: TA-001 runs (≤ 22 min left), TB-001 follows.
  const eta = readJson(dir, 'engineering/.ai-eos/state.json').progress.eta_ms;
  assert.ok(eta > 33 * MIN && eta <= 34 * MIN, String(eta));
  assert.ok(events.filter((e) => e.type === 'progress').some((e) => 'eta_ms' in e));
});
