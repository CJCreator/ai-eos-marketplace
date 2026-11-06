// SubagentStop after an invalid, blocked or partial report (1.11.0, "dead agents"): the one-time block, the lock release
// with a READY task on the second invalid stop, BLOCKED with an unblock item on the next one, the unblock item of a
// blocked report without a decision reference, and the partial report that re-runs the task with its previous attempt.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { renderPacket } from '../../plugins/ai-eos/scripts/lib/packet.mjs';
import { loadPlan, taskById } from '../../plugins/ai-eos/scripts/lib/plan.mjs';
import { aieos, cleanup, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const AGENT_TYPE = 'ai-eos:frontend-engineer';
const nowIso = () => new Date().toISOString();

// A project with one plan task (FE-001 owns src/a/**) that is IN_PROGRESS in a running workflow.
function project() {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'] });
  write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
  write(dir, 'engineering/.ai-eos/tasks.json', {
    schema_version: 1, plan_id: 'PLAN-001',
    tasks: [{
      task_id: 'FE-001', requirement_ids: ['REQ-001'], title: 'FE-001 work', description: 'Implement FE-001.', agent: 'frontend-engineer',
      priority: 'high', depends_on: [], files_owned: ['src/a/**'], acceptance_criteria: ['It works'], expected_outputs: ['code'],
      complexity: 'S', status: 'PENDING', validation: [{ check_id: 'CHK-FE001', name: 'CHK-FE001', command: 'node chk.cjs', category: 'unit' }],
    }],
  });
  const stateFile = path.join(dir, 'engineering/.ai-eos/state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.state = 'IN_PROGRESS';
  state.tasks['FE-001'] = { state: 'IN_PROGRESS', updated_at: nowIso(), history: [] };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  return dir;
}

/** The lock of FE-001, held by `agentId` (bound, as `aieos claim` would bind it). */
function holdLock(dir, agentId) {
  const at = nowIso();
  write(dir, 'engineering/.ai-eos/locks.json', {
    locks: [{ task_id: 'FE-001', agent: 'frontend-engineer', agent_type: AGENT_TYPE, files_owned: ['src/a/**'], acquired_at: at, agent_id: agentId, bound_at: at }],
  });
}

const stop = (dir, agentId, message, stopHookActive) => hook('subagent-stop', {
  cwd: dir, hook_event_name: 'SubagentStop', agent_type: AGENT_TYPE, agent_id: agentId, stop_hook_active: stopHookActive, last_assistant_message: message,
});

const reportMessage = (report) => `Done.\n\n\`\`\`json\n${JSON.stringify({
  task_id: 'FE-001', agent: 'frontend-engineer', requirements_addressed: ['REQ-001'], files_inspected: [], files_created: [], files_modified: [],
  tests_executed: [], evidence: [], blockers: [], risks: [], handoff: '', ...report,
}, null, 2)}\n\`\`\`\n`;

const taskOf = (dir) => readJson(dir, 'engineering/.ai-eos/state.json').tasks['FE-001'];
const locksOf = (dir) => readJson(dir, 'engineering/.ai-eos/locks.json').locks;
const inboxOf = (dir) => (fs.existsSync(path.join(dir, 'engineering/.ai-eos/inbox.json')) ? readJson(dir, 'engineering/.ai-eos/inbox.json').items : []);

test('a first invalid report is blocked once and changes nothing', () => {
  const dir = project();
  holdLock(dir, 'agent-1');
  const r = stop(dir, 'agent-1', 'All done, tests pass!', false);
  assert.equal(r.json.decision, 'block');
  assert.equal(taskOf(dir).state, 'IN_PROGRESS');
  assert.equal(taskOf(dir).report_invalid, undefined);
  assert.equal(locksOf(dir).length, 1, 'the agent keeps its lock while it fixes its report');
});

test('a second invalid report with no JSON at all releases the lock and sets the task READY, flagged report_invalid', () => {
  const dir = project();
  holdLock(dir, 'agent-1');
  stop(dir, 'agent-1', 'All done, tests pass!', false);
  const r = stop(dir, 'agent-1', 'still no report', true);
  assert.equal(r.json.decision, undefined, 'never loops');
  assert.match(r.json.systemMessage, /without a valid report/);
  assert.match(r.json.systemMessage, /re-dispatched once/);
  assert.deepEqual(locksOf(dir), []);
  assert.equal(taskOf(dir).state, 'READY');
  assert.equal(taskOf(dir).report_invalid, true);
  assert.deepEqual(inboxOf(dir), [], 'no item yet: the loop re-dispatches the task once');
});

test('the re-dispatched attempt that fails again blocks the task and opens an unblock item', () => {
  const dir = project();
  holdLock(dir, 'agent-1');
  stop(dir, 'agent-1', 'no report', false);
  stop(dir, 'agent-1', 'no report', true);
  assert.equal(taskOf(dir).state, 'READY');

  // The orchestrator re-dispatches: the lock is acquired again and bound to the new agent instance.
  const acquired = aieos(dir, ['lock', 'acquire', 'FE-001']);
  assert.equal(acquired.code, 0, acquired.stdout + acquired.stderr);
  holdLock(dir, 'agent-2');
  assert.equal(taskOf(dir).state, 'IN_PROGRESS');

  stop(dir, 'agent-2', 'still no report', false);
  const r = stop(dir, 'agent-2', 'still no report', true);
  assert.match(r.json.systemMessage, /Its task is BLOCKED/);
  assert.equal(taskOf(dir).state, 'BLOCKED');
  assert.equal(taskOf(dir).report_invalid, true);
  assert.deepEqual(locksOf(dir), []);
  const items = inboxOf(dir).filter((i) => i.kind === 'unblock' && i.status === 'open');
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].blocks, ['FE-001']);
  assert.deepEqual(items[0].options, ['unblock', 'leave']);
});

test('a blocked report whose blockers name no D-NNN blocks the task behind an unblock item; one that names a decision does not', () => {
  const dir = project();
  holdLock(dir, 'agent-1');
  const r = stop(dir, 'agent-1', reportMessage({ status: 'blocked', implementation_summary: 'Waiting on the API team', blockers: ['the API schema is not published'] }), false);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.json.systemMessage, /unblock item D-001 opened/);
  assert.equal(taskOf(dir).state, 'BLOCKED');
  const [item] = inboxOf(dir);
  assert.equal(item.kind, 'unblock');
  assert.deepEqual(item.blocks, ['FE-001']);

  const other = project();
  holdLock(other, 'agent-1');
  const decided = stop(other, 'agent-1', reportMessage({ status: 'blocked', implementation_summary: 'Waiting on the API team', blockers: ['needs the call in D-004'] }), false);
  assert.doesNotMatch(decided.json.systemMessage, /unblock item/);
  assert.equal(taskOf(other).state, 'BLOCKED');
  assert.deepEqual(inboxOf(other), []);
});

test('a partial report sends the task back to READY; the next packet names the previous attempt', () => {
  const dir = project();
  holdLock(dir, 'agent-1');
  const r = stop(dir, 'agent-1', reportMessage({ status: 'partial', implementation_summary: 'Wrote the parser and its tests' }), false);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.json.systemMessage, /task IN_PROGRESS -> READY/);
  assert.deepEqual(locksOf(dir), []);
  const task = taskOf(dir);
  assert.equal(task.state, 'READY');
  assert.deepEqual(task.previous_report, { status: 'partial', covered: 'Wrote the parser and its tests' });
  const history = fs.readdirSync(path.join(dir, 'engineering/.ai-eos/reports/history')).filter((f) => f.startsWith('FE-001-'));
  assert.equal(history.length, 1, 'the partial report stays in history');

  const plan = loadPlan(dir).plan;
  const packet = renderPacket(dir, taskById(plan, 'FE-001'));
  assert.match(packet, /Previous attempt covered: Wrote the parser and its tests; continue from there/);
});

test('a packet without an earlier partial attempt says nothing about one', () => {
  const dir = project();
  const packet = renderPacket(dir, taskById(loadPlan(dir).plan, 'FE-001'));
  assert.doesNotMatch(packet, /Previous attempt covered/);
});
