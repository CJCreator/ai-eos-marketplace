// The spending cap (1.9.0, item 7): B-1 (under autopilot, dispatch stops at the budget and one budget item parks;
// `raise <usd>` typed by the developer resumes it, `stop` keeps it stopped, the config never changes), B-2 (no usage
// data: the cap only warns), no enforcement without autopilot, the 80 % notification, and the cost estimate with
// the plan-check warning.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { budgetLimit, budgetStatus, configBudget } from '../../plugins/ai-eos/scripts/lib/budget.mjs';
import { costSamples, planCost, usdFromSamples } from '../../plugins/ai-eos/scripts/lib/estimate.mjs';
import { aieos, cleanup, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const REQS = '\n## REQ-001 — Health endpoint\n\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const CHECK = { check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' };
const task = (id, agent, extra) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.', agent, priority: 'high',
  depends_on: [], acceptance_criteria: ['It works as specified'], validation: [CHECK], expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...extra,
});
const ENVELOPE = {
  enabled: true, allowed_paths: ['src/**', 'test/**'], forbidden_paths: ['.github/**'], max_tasks: 12, max_estimate_minutes: 180,
};

/** A running two-task plan with a budget; `autopilot` approves the envelope by the typed command. */
function project({ budget = 10, autopilot = true, notify = null } = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', read(dir, 'engineering/requirements.md') + REQS);
  const config = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', {
    ...config, require_plan_approval: false, budget_usd: budget, ...(autopilot ? { autopilot: ENVELOPE } : {}), ...(notify ? { notify } : {}),
  });
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
    task('BE-001', 'backend-engineer', { files_owned: ['src/server/**'] }),
    task('FE-001', 'frontend-engineer', { files_owned: ['src/frontend/**'] }),
  ] });
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
  assert.equal(aieos(dir, ['plan', 'check', '--submit']).code, 0);
  if (autopilot) assert.match(decide(dir, 'approve autopilot').json?.systemMessage || '', /autopilot policy approved/);
  return dir;
}

const decide = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });
const message = (r) => r.json?.systemMessage || '';
const spend = (dir, usd) => write(dir, 'engineering/.ai-eos/usage.json', { workflow: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: usd, turns: 1 }, by_phase: {}, by_task: {}, by_agent: {}, updated_at: new Date().toISOString() });
const budgetItems = (dir) => (fs.existsSync(path.join(dir, 'engineering/.ai-eos/inbox.json')) ? readJson(dir, 'engineering/.ai-eos/inbox.json').items.filter((i) => i.kind === 'budget') : []);
const dispatch = (dir) => aieos(dir, ['tasks', 'dispatch', '--max', '1', '--json']);

describe('B-1: dispatch stops at the budget under autopilot', () => {
  const dir = project();
  const configBefore = read(dir, 'engineering/ai-eos.config.json');

  test('at 100 %: no dispatch, reason `budget reached`, one budget item parked (reused on the next call)', () => {
    spend(dir, 10.4);
    const r = dispatch(dir);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.dispatches, []);
    assert.equal(r.json.reason, 'budget reached');
    assert.equal(r.json.budget.level, 'reached');
    assert.equal(r.json.budget.enforced, true);
    const [item] = budgetItems(dir);
    assert.deepEqual([item.status, item.options, item.detail.limit], ['open', ['raise', 'stop'], 10]);
    assert.equal(dispatch(dir).json.item.id, item.id);
    assert.equal(budgetItems(dir).length, 1, 'one item, not one per call');
    assert.deepEqual(readJson(dir, 'engineering/.ai-eos/locks.json').locks ?? [], [], 'nothing locked');
    assert.match(aieos(dir, ['inbox']).stdout, /raise <usd> \| stop \(recommended\)/);
    const ready = aieos(dir, ['tasks', 'ready', '--json']).json;
    assert.deepEqual(ready.dispatchable, []);
    assert.equal(ready.reason, 'budget reached');
  });

  test('raise needs an amount above the cap; the raise lives in the answer, never in the config; dispatch resumes', () => {
    const [item] = budgetItems(dir);
    assert.match(message(decide(dir, `${item.id} raise`)), /Usage: \/ai-eos:decide D-\d+ raise <usd>/);
    assert.match(message(decide(dir, `${item.id} raise 8`)), /above the current cap \$10\.00/);
    assert.equal(budgetItems(dir)[0].status, 'open');
    assert.match(message(decide(dir, `${item.id} raise 20`)), /Budget raised to \$20\.00/);
    assert.equal(budgetItems(dir)[0].answer.raise_usd, 20);
    assert.equal(read(dir, 'engineering/ai-eos.config.json'), configBefore, 'config untouched');
    const r = dispatch(dir);
    assert.equal(r.json.dispatches.length, 1);
    assert.equal(r.json.budget.limit, 20);
    assert.equal(r.json.budget.raised_by, item.id);
  });

  test('at the raised cap a new item parks; stop keeps dispatch stopped without parking again', () => {
    spend(dir, 21);
    const r = dispatch(dir);
    assert.equal(r.json.reason, 'budget reached');
    const open = budgetItems(dir).find((i) => i.status === 'open');
    assert.equal(open.detail.limit, 20);
    assert.match(message(decide(dir, `${open.id} stop`)), /stays stopped/);
    const again = dispatch(dir);
    assert.deepEqual(again.json.dispatches, []);
    assert.equal(again.json.item.id, open.id);
    assert.match(aieos(dir, ['tasks', 'dispatch']).stdout, /chose stop/);
    assert.equal(budgetItems(dir).length, 2);
  });

  test('the model has no way to raise the cap: no CLI answers an item, the inbox is an engine record', () => {
    assert.notEqual(aieos(dir, ['inbox', 'answer', 'D-001', 'raise', '99']).code, 0);
    assert.notEqual(aieos(dir, ['inbox', 'park', '--kind', 'budget', '--summary', 'raise it please']).code, 0);
    const w = hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, 'engineering/.ai-eos/inbox.json'), content: '{}' } });
    assert.notEqual(w.json?.hookSpecificOutput?.permissionDecision, 'allow');
  });
});

describe('B-2 and no autopilot: the cap only warns', () => {
  test('no usage data: dispatch proceeds with a warning', () => {
    const dir = project();
    const r = dispatch(dir);
    assert.equal(r.json.dispatches.length, 1);
    assert.equal(r.json.budget.level, 'no_data');
    assert.match(aieos(dir, ['tasks', 'ready']).stdout, /no usage recorded yet/);
    assert.deepEqual(budgetItems(dir), []);
  });

  test('without a valid autopilot policy the cap is reported, not enforced', () => {
    const dir = project({ autopilot: false });
    aieos(dir, ['state', 'set', 'READY', '--reason', 'no approval required']);
    spend(dir, 50);
    const r = dispatch(dir);
    assert.equal(r.json.budget.level, 'reached');
    assert.equal(r.json.budget.enforced, false);
    assert.notEqual(r.json.reason, 'budget reached');
    assert.deepEqual(budgetItems(dir), []);
  });

  test('no budget: nothing about it in the output', () => {
    const dir = project({ budget: null });
    spend(dir, 500);
    const r = dispatch(dir);
    assert.equal(r.json.budget, undefined);
    assert.equal(r.json.dispatches.length, 1);
  });
});

describe('the 80 % notification', () => {
  test('one `budget` notification per workflow and cap', () => {
    const out = path.join(tempProject(null, { git: false, init: false }), 'p.jsonl');
    dirs.push(path.dirname(out));
    const RECORDER = "require('fs').appendFileSync(process.argv[1], require('fs').readFileSync(0, 'utf8'))";
    const dir = project({ notify: { channels: [{ type: 'command', run: [process.execPath, '-e', RECORDER, out] }] } });
    spend(dir, 8.5);
    const env = { AIEOS_NOTIFY_SYNC: '1' };
    assert.equal(aieos(dir, ['tasks', 'ready', '--json'], { env }).json.budget.level, 'warn');
    aieos(dir, ['tasks', 'ready', '--json'], { env });
    const lines = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].event, 'budget');
    assert.match(lines[0].text, /\$8\.50 of \$10\.00 spent \(85 %\)/);
  });
});

describe('limits and the cost estimate', () => {
  test('top-level budget_usd wins over live.budget_usd (1.8.x)', () => {
    assert.equal(configBudget({ budget_usd: 5, live: { budget_usd: 9 } }), 5);
    assert.equal(configBudget({ budget_usd: null, live: { budget_usd: 9 } }), 9);
    assert.equal(configBudget({}), null);
    const dir = project({ budget: null, autopilot: false });
    assert.deepEqual(budgetLimit(dir, { budget_usd: null }), { base: null, limit: null, raised_by: null });
    assert.equal(budgetStatus(dir, { budget_usd: 3 }, { usage: { workflow: { cost_usd: 2.5 } }, enforced: true }).level, 'warn');
  });

  test('USD per complexity: median with 3 samples, else scaled by weight; no history, no estimate', () => {
    assert.equal(usdFromSamples({}), null);
    const costs = usdFromSamples({ S: [1, 2, 3], M: [3] });
    assert.equal(costs.usd.S, 2);
    assert.equal(costs.by_complexity.S.source, 'history');
    assert.equal(costs.by_complexity.XL.source, 'scaled');
    assert.ok(costs.usd.XL > costs.usd.L && costs.usd.L > costs.usd.M);
    assert.deepEqual(costSamples({ by_task: { A: { cost_usd: 1.5 }, B: { cost_usd: 0 }, C: { cost_usd: 2 } } }, { tasks: [{ task_id: 'A', complexity: 'S' }, { task_id: 'B', complexity: 'S' }] }),
      [{ task_id: 'A', complexity: 'S', usd: 1.5 }]);
    assert.equal(planCost({ tasks: [{ task_id: 'X', complexity: 'S' }, { task_id: 'Y', complexity: 'S' }] }, costs).usd, 4);
  });

  test('plan check warns when the estimated cost exceeds the budget', () => {
    const dir = project({ budget: 5, autopilot: false });
    write(dir, 'engineering/.ai-eos/usage.json', { workflow: { cost_usd: 8 }, by_task: { 'BE-001': { cost_usd: 4 }, 'FE-001': { cost_usd: 4 } } });
    const r = aieos(dir, ['plan', 'check', '--json']);
    assert.equal(r.json.estimate.cost.usd, 8);
    assert.equal(r.json.estimate.over_cost_budget, true);
    assert.ok(r.json.warnings.some((w) => /Estimated cost \$8\.00 exceeds budget_usd \$5\.00/.test(w)), r.stdout);
    const cheap = project({ budget: 50, autopilot: false });
    write(cheap, 'engineering/.ai-eos/usage.json', { workflow: { cost_usd: 8 }, by_task: { 'BE-001': { cost_usd: 4 } } });
    assert.equal(aieos(cheap, ['plan', 'check', '--json']).json.estimate.over_cost_budget, false);
  });
});
