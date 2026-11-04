// 1.10.0 plan shape: advisory `plan check` warnings (checks without paths/scoped_command, too many XS tasks, an XL
// task on the critical path, an estimate over the time budget that defaults to 480 minutes) and the estimate line.
// None of them is an error: a plan with every one of them still passes `plan check` and can be submitted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { estimateLine } from '../../plugins/ai-eos/scripts/cmd/plan.mjs';
import { DEFAULT_TIME_BUDGET_MINUTES, planShapeWarnings, timeBudgetMinutes, XS_MIN_TASKS, XS_SHARE_LIMIT } from '../../plugins/ai-eos/scripts/lib/plan.mjs';
import { aieos, cleanup, PLUGIN, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const MIN = 60000;
const REQS = '# Requirements\n\n## REQ-001 — Health endpoint\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const SCOPED = { paths: ['src/**', 'test/**'], scoped_command: 'node --test {files}' };

function task(id, overrides = {}) {
  return {
    task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
    agent: 'backend-engineer', priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`],
    acceptance_criteria: ['It works as specified'],
    validation: [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit', ...SCOPED }],
    expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...overrides,
  };
}
const bare = (check = {}) => [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit', ...check }];

function project(tasks, config = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', REQS);
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  const cfg = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...cfg, ...config });
  return dir;
}
const check = (tasks, config) => aieos(project(tasks, config), ['plan', 'check', '--json']).json;
const shape = (r, re) => r.warnings.filter((w) => re.test(w));
const NO_SCOPE = /has neither paths nor scoped_command/;
const XS_WARN = /are XS, more than 40%/;
const XL_WARN = /XL on the critical path/;

/** n tasks, the first `xs` of them XS (each owns its own directory, so the plan is wide). */
const wide = (n, xs) => Array.from({ length: n }, (_, i) => task(`BE-${String(i + 1).padStart(3, '0')}`, { complexity: i < xs ? 'XS' : 'S' }));

describe('(a) checks without paths and scoped_command', () => {
  test('one warning per check names its tasks; the plan still passes', () => {
    const tasks = [1, 2, 3, 4, 5].map((i) => task(`BE-00${i}`, { validation: bare() }));
    const r = check(tasks);
    assert.equal(r.ok, true, r.errors.join('\n'));
    const w = shape(r, NO_SCOPE);
    assert.equal(w.length, 1, `one line for CHK-UNIT, not one per task:\n${r.warnings.join('\n')}`);
    assert.match(w[0], /^CHK-UNIT \(BE-001, BE-002, BE-003 and 2 more\) has neither paths nor scoped_command/);
    assert.match(w[0], /path-fresh PASS/);
    assert.match(w[0], /`paths`.*`scoped_command` with \{files\}/);
    assert.match(aieos(project(tasks), ['plan', 'check']).stdout, /warning: CHK-UNIT \(BE-001, BE-002, BE-003 and 2 more\)/);
  });

  test('paths alone, a scoped_command alone, or both silence it (paths on any task using the check count)', () => {
    for (const impact of [{ paths: ['src/**'] }, { scoped_command: 'node --test {files}' }, SCOPED]) {
      assert.deepEqual(shape(check([task('BE-001', { validation: bare(impact) })]), NO_SCOPE), [], JSON.stringify(impact));
    }
    const mixed = check([task('BE-001', { validation: bare() }), task('BE-002', { validation: bare({ paths: ['src/**'] }) })]);
    assert.deepEqual(shape(mixed, NO_SCOPE), [], 'the catalog unions what every task declares for the same check_id');
  });

  test('a registered check in the config supplies the impact scope for the tasks that use it', () => {
    const registered = [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit', mandatory: true, paths: ['src/**', 'test/**'] }];
    const r = check([task('BE-001', { validation: bare() })], { checks: registered });
    assert.deepEqual(shape(r, NO_SCOPE), []);
    // A registered check no task uses is not this plan's business.
    const other = check([task('BE-001')], { checks: [{ check_id: 'CHK-OTHER', name: 'other', command: 'npm run x', category: 'unit', mandatory: true }] });
    assert.deepEqual(shape(other, NO_SCOPE), []);
  });

  test('whole-repo categories (build, lint, typecheck, dependency, security) are exempt, an unscoped unit check is not', () => {
    const v = (id, category) => ({ check_id: id, name: `${category} check`, command: `run ${category}`, category });
    const exempt = ['build', 'lint', 'typecheck', 'dependency', 'security'].map((c, i) => task(`BE-00${i + 1}`, { validation: [v(`CHK-${c.toUpperCase()}`, c)] }));
    assert.deepEqual(shape(check(exempt), NO_SCOPE), []);
    const r = check([...exempt, task('BE-009', { validation: [v('CHK-E2E', 'e2e')] })]);
    assert.deepEqual(shape(r, NO_SCOPE).map((w) => w.split(' ')[0]), ['CHK-E2E']);
  });

  test('a task with only a validation_waiver has nothing to warn about', () => {
    const r = check([task('BE-001', { validation: [], validation_waiver: 'Manually verified in the browser.' })]);
    assert.equal(r.ok, true, r.errors.join('\n'));
    assert.deepEqual(shape(r, NO_SCOPE), []);
  });

  test('backward compatibility: the legacy plain fixture still passes, with the advisory warning and no new errors', () => {
    const legacy = task('BE-001', { files_owned: ['src/server/**', 'test/api*.test.js'], validation: bare() });
    const r = check([legacy]);
    assert.equal(r.ok, true, r.errors.join('\n'));
    assert.deepEqual(r.errors, []);
    assert.equal(shape(r, NO_SCOPE).length, 1);
    assert.deepEqual(r.warnings.filter((w) => !NO_SCOPE.test(w) && !/does not exist yet/.test(w)), [], r.warnings.join('\n'));
  });
});

describe('(b) more than 40% XS tasks in a plan of more than 8', () => {
  test('constants: strictly more than 40% and strictly more than 8 tasks', () => {
    assert.equal(XS_SHARE_LIMIT, 0.4);
    assert.equal(XS_MIN_TASKS, 8);
  });

  test('warns with the XS tasks named, once the plan has more than 8 tasks', () => {
    const r = check(wide(10, 5));
    assert.equal(r.ok, true, r.errors.join('\n'));
    const w = shape(r, XS_WARN);
    assert.equal(w.length, 1, r.warnings.join('\n'));
    assert.match(w[0], /^5 of 10 tasks \(50%\) are XS, more than 40%: merge adjacent trivial tasks/);
    assert.match(w[0], /BE-001, BE-002, BE-003, BE-004, BE-005/);
    assert.ok(!w[0].includes('BE-006'));
  });

  test('does not warn at exactly 40%, at 8 tasks, or without XS tasks', () => {
    assert.deepEqual(shape(check(wide(10, 4)), XS_WARN), [], '4 of 10 is exactly 40%');
    assert.deepEqual(shape(check(wide(8, 8)), XS_WARN), [], 'a plan of 8 tasks is too small to judge');
    assert.deepEqual(shape(check(wide(12, 0)), XS_WARN), []);
    assert.equal(shape(check(wide(9, 4)), XS_WARN).length, 1, '4 of 9 is 44% of a plan of more than 8');
  });

  test('pure: a long XS list is cut after 8 IDs', () => {
    const tasks = wide(20, 15);
    const [w] = planShapeWarnings(tasks).filter((x) => XS_WARN.test(x));
    assert.match(w, /^15 of 20 tasks \(75%\)/);
    assert.match(w, /BE-001, BE-002, BE-003, BE-004, BE-005, BE-006, BE-007, BE-008 and 7 more/);
  });
});

describe('(c) an XL task on the critical path', () => {
  const chain = (cs) => cs.map((complexity, i) => task(`BE-00${i + 1}`, { complexity, depends_on: i ? [`BE-00${i}`] : [] }));

  test('warns and names the XL task and the path', () => {
    const r = check(chain(['S', 'XL', 'M']));
    assert.equal(r.ok, true, r.errors.join('\n'));
    const w = shape(r, XL_WARN);
    assert.equal(w.length, 1, r.warnings.join('\n'));
    assert.match(w[0], /^BE-002 is XL on the critical path \(BE-001 → BE-002 → BE-003\): split it into S\/M tasks/);
  });

  test('two XL tasks on the path are named in one warning', () => {
    const [w] = shape(check(chain(['XL', 'S', 'XL'])), XL_WARN);
    assert.match(w, /^BE-001, BE-003 are XL on the critical path/);
    assert.match(w, /split them into S\/M tasks/);
  });

  test('an XL task off the critical path, or only L tasks on it, do not warn', () => {
    // BE-004 is XL (weight 8) but nothing depends on it and the chain S, M, L (weight 10) is heavier.
    const off = chain(['S', 'M', 'L']);
    off.push(task('BE-004', { complexity: 'XL' }));
    const r = check(off);
    assert.deepEqual(shape(r, XL_WARN), [], r.warnings.join('\n'));
    assert.deepEqual(shape(check(chain(['L', 'L', 'L'])), XL_WARN), []);
  });
});

describe('(d) the estimate against the time budget (default 480 minutes)', () => {
  test('timeBudgetMinutes: the configured positive number, else the 480 default', () => {
    assert.equal(DEFAULT_TIME_BUDGET_MINUTES, 480);
    assert.deepEqual(timeBudgetMinutes({ time_budget_minutes: 90 }), { minutes: 90, source: 'config' });
    for (const config of [{ time_budget_minutes: null }, {}, null, undefined, { time_budget_minutes: 0 }, { time_budget_minutes: -5 }, { time_budget_minutes: 'soon' }]) {
      assert.deepEqual(timeBudgetMinutes(config), { minutes: 480, source: 'default' }, JSON.stringify(config));
    }
  });

  // 14 chained L tasks: 14 × (35 + 2 verify) = 518 minutes, over 480, with every task on the critical path.
  const longChain = () => Array.from({ length: 14 }, (_, i) => task(`BE-${String(i + 1).padStart(3, '0')}`, { complexity: 'L', depends_on: i ? [`BE-${String(i).padStart(3, '0')}`] : [] }));

  test('without a configured budget the default 480 applies and the existing warning names the L/XL tasks to split', () => {
    const dir = project(longChain(), { time_budget_minutes: null });
    const r = aieos(dir, ['plan', 'check', '--json']).json;
    assert.equal(r.ok, true, 'a budget warning never fails the plan');
    assert.equal(r.estimate.rolling_ms, 518 * MIN);
    assert.equal(r.estimate.time_budget_minutes, 480);
    assert.equal(r.estimate.time_budget_source, 'default');
    assert.equal(r.estimate.over_budget, true);
    const budget = r.warnings.filter((w) => w.includes('time_budget_minutes'));
    assert.equal(budget.length, 1, 'the existing warning is extended, not duplicated');
    assert.match(budget[0], /^Estimated ~8h38m exceeds time_budget_minutes 480 \(the default; set time_budget_minutes in ai-eos\.config\.json to change it\): split the L\/XL task\(s\) on the critical path: BE-001 \(L\), BE-002 \(L\)/);
    assert.match(aieos(dir, ['plan', 'check']).stdout, /warning: Estimated ~8h38m exceeds time_budget_minutes 480/);
  });

  test('a configured budget replaces the default, in both directions', () => {
    const tight = aieos(project(longChain(), { time_budget_minutes: 600 }), ['plan', 'check', '--json']).json;
    assert.equal(tight.estimate.over_budget, false, '518 minutes fit in 600');
    assert.equal(tight.estimate.time_budget_minutes, 600);
    assert.equal(tight.estimate.time_budget_source, 'config');
    assert.deepEqual(tight.warnings.filter((w) => w.includes('time_budget_minutes')), []);
    const short = aieos(project(longChain().slice(0, 4), { time_budget_minutes: 60 }), ['plan', 'check', '--json']).json;
    assert.equal(short.estimate.over_budget, true);
    const [w] = short.warnings.filter((x) => x.includes('time_budget_minutes'));
    assert.match(w, /exceeds time_budget_minutes 60: split the L\/XL task\(s\)/);
    assert.ok(!w.includes('the default'), 'a configured budget is not labelled as the default');
  });

  test('a plan under the default budget has no budget warning (a small plan is never nagged)', () => {
    const r = aieos(project([task('BE-001'), task('BE-002')], { time_budget_minutes: null }), ['plan', 'check', '--json']).json;
    assert.equal(r.estimate.over_budget, false);
    assert.deepEqual(r.warnings.filter((w) => w.includes('time_budget_minutes')), []);
  });

  test('plan check names the speculative estimate next to the others', () => {
    const dir = project(longChain().slice(0, 3), { time_budget_minutes: null });
    const r = aieos(dir, ['plan', 'check', '--json']).json;
    assert.ok(Number.isFinite(r.estimate.speculative_ms) && r.estimate.speculative_ms > 0);
    const line = aieos(dir, ['plan', 'check']).stdout.split('\n').find((l) => l.includes('estimate:'));
    assert.match(line, /estimate: ~1h51m with \d+ slot\(s\) \(waves ~1h51m, one agent ~1h51m; default minutes\); with scheduling "speculative": ~[0-9hm]+$/);
  });
});

describe('estimateLine', () => {
  const e = { rolling_ms: 70 * MIN, waves_ms: 125 * MIN, serial_ms: 270 * MIN, slots: 7, source: 'defaults', samples: 0 };

  test('keeps the established text and appends speculative_ms when the simulation has it', () => {
    assert.equal(estimateLine({ ...e, speculative_ms: 55 * MIN }),
      'estimate: ~1h10m with 7 slot(s) (waves ~2h05m, one agent ~4h30m; default minutes); with scheduling "speculative": ~55m');
    assert.equal(estimateLine(e), 'estimate: ~1h10m with 7 slot(s) (waves ~2h05m, one agent ~4h30m; default minutes)', 'unchanged without it');
    assert.equal(estimateLine({ ...e, source: 'history', samples: 9, speculative_ms: 0 }),
      'estimate: ~1h10m with 7 slot(s) (waves ~2h05m, one agent ~4h30m; minutes from history, 9 recorded duration(s)); with scheduling "speculative": ~0m');
  });
});

describe('advisory only: none of the shape warnings blocks submission', () => {
  test('a plan with every warning is valid and `plan check --submit` still submits it', () => {
    // 10 tasks: 5 XS (more than 40%), an XL on the critical path, a check without paths, an estimate over a 60 minute budget.
    const tasks = [
      ...wide(10, 5).map((t) => ({ ...t, validation: bare() })),
      task('BE-100', { complexity: 'XL', validation: bare() }),
    ];
    tasks.find((t) => t.task_id === 'BE-006').depends_on = ['BE-100'];
    const dir = project(tasks, { time_budget_minutes: 60, require_plan_approval: false });
    aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
    const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.ok, true);
    for (const re of [NO_SCOPE, XS_WARN, XL_WARN, /time_budget_minutes 60/]) assert.equal(shape(r.json, re).length, 1, `${re}\n${r.json.warnings.join('\n')}`);
    assert.match(r.json.next, /^READY/);
  });
});

describe('the planner, plan and analyze procedures state the 1.10 shape (whitespace and line endings normalized)', () => {
  const text = (...parts) => fs.readFileSync(path.join(PLUGIN, ...parts), 'utf8').replace(/\s+/g, ' ');

  test('task-planner: S–M tasks, merge requirements, paths and scoped_command on every check, no per-group QA task', () => {
    const t = text('agents', 'task-planner.md');
    for (const phrase of ['Target **S–M** tasks', 'never XL on the critical path', '`requirement_ids` takes several', '**Every check carries `paths`**', '**and a `scoped_command`**', 'Do not add a QA, documentation or review task per group', 'agreed contract']) {
      assert.ok(t.includes(phrase), `task-planner.md: ${phrase}`);
    }
  });

  test('engineering-planning and its decomposition guide: merge, impact scope, baseline with --if-stale', () => {
    const s = text('skills', 'engineering-planning', 'SKILL.md');
    for (const phrase of ['more than 3 active requirements', '2–4 requirements per group', '`aieos lock reserve --ids PLANDR-NNN', '`{ admitted: [{ id, model, spilled_from? }], queued: [{ id, reason }] }`', 'Merge trivial or adjacent requirements into ONE task', 'aieos check run-many <every registered CHK> --if-stale', '480 when the config sets none']) {
      assert.ok(s.includes(phrase), `engineering-planning: ${phrase}`);
    }
    assert.ok(!s.includes('More than about 6 active requirements'), 'the old threshold is gone');
    const d = text('skills', 'engineering-planning', 'references', 'task-decomposition.md');
    for (const phrase of ['**Target S–M.**', '## Merge, do not multiply', '"scoped_command": "node --test {files}"']) assert.ok(d.includes(phrase), `task-decomposition: ${phrase}`);
  });

  test('plan: more than 3 requirements fan out, groups of 2–4, admitted through lock reserve --ids, not bounded by max_parallel_agents', () => {
    const p = text('skills', 'plan', 'SKILL.md');
    for (const phrase of ['**Small plan** (3 active requirements or fewer)', '**Larger plan** (more than 3 active requirements)', '**2–4 requirements per group**', '`AIEOS lock reserve --ids PLANDR-NNN,PLANDR-NNN,…', '--agent task-planner`', 'one `ai-eos:task-planner` per **admitted** ID', 'Keep the **queued** groups', 'not by `max_parallel_agents`', '--if-stale']) {
      assert.ok(p.includes(phrase), `plan: ${phrase}`);
    }
    assert.ok(!p.includes('at most `max_parallel_agents` groups'), 'groups are no longer bounded by max_parallel_agents');
  });

  test('analyze and go: shards of about 150 files, repository analysts admitted in one batch, the architecture analyst only when needed', () => {
    const a = text('skills', 'analyze', 'SKILL.md');
    for (const phrase of ['about 150 files per shard', 'at most 16 by default', '`AIEOS lock reserve --ids REPO-004,REPO-005,REPO-006 --agent repository-analyst`', 'Launch only the **admitted** IDs', '`AIEOS analyze needs --kind architecture --json`', '`Analysed commit: <git rev-parse HEAD>`', 'only when `analyze needs --kind architecture` said `needed`']) {
      assert.ok(a.includes(phrase), `analyze: ${phrase}`);
    }
    assert.ok(!a.includes('about 300 files each'), 'the old shard size is gone');
    const g = text('skills', 'go', 'SKILL.md');
    for (const phrase of ['`AIEOS analyze needs --kind architecture`', '`needed: true`', 'more than 3 requirements fan out to task-planners']) assert.ok(g.includes(phrase), `go: ${phrase}`);
  });
});
