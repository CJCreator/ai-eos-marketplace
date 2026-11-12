// Parking per task (1.11.0): evaluatePlan splits its reasons into plan_reasons and task_reasons (item 4); plan submit
// approves a plan whose only reasons are task-level and parks one permission item per such task; a plan-level reason
// still parks the whole plan; an open question blocks the tasks of its requirements on submit and records its default
// as an assumption (item 3c-d).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { approveAutopilot, evaluatePlan, taskRecommendation } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { loadApprovals } from '../../plugins/ai-eos/scripts/lib/approvals.mjs';
import { openItem, parkedTasks } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { aieos, cleanup, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const REQ1 = '## REQ-001 — Health endpoint\n\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const REQ2 = '\n## REQ-002 — Cache\n\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const CHECK = { check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' };

function task(id, overrides = {}) {
  return {
    task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
    agent: 'backend-engineer', priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`],
    acceptance_criteria: ['It works as specified'], validation: [CHECK], expected_outputs: ['code and tests'],
    complexity: 'S', status: 'PENDING', ...overrides,
  };
}

/** A node-web project with the envelope proposed and approved, the tasks written and the workflow in PLANNING. */
function project(tasks, { maxTasks = null, req2 = false } = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', `# Requirements\n\n${REQ1}${req2 ? REQ2 : ''}`);
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  const p = aieos(dir, ['autopilot', 'propose', '--json']);
  assert.equal(p.code, 0, p.stderr);
  if (maxTasks !== null) {
    const c = readJson(dir, 'engineering/ai-eos.config.json');
    c.autopilot.max_tasks = maxTasks;
    write(dir, 'engineering/ai-eos.config.json', c);
  }
  const a = approveAutopilot(dir, { source: 'UserPromptExpansion', sessionId: 'sess-1' });
  assert.equal(a.ok, true, a.reason);
  assert.equal(aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'test']).code, 0);
  return dir;
}

const state = (dir) => readJson(dir, 'engineering/.ai-eos/state.json');
const inbox = (dir) => (fs.existsSync(path.join(dir, 'engineering/.ai-eos/inbox.json')) ? readJson(dir, 'engineering/.ai-eos/inbox.json').items : []);
const submit = (dir) => aieos(dir, ['plan', 'check', '--submit', '--json']);
const decide = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });

test('evaluatePlan splits reasons: a P2 task owns its task reason, the plan has none, inside is false', () => {
  const dir = project([task('BE-001', { files_owned: ['auth/login.ts'] }), task('FE-001')]);
  const policy = readJson(dir, 'engineering/ai-eos.config.json').autopilot;
  const v = evaluatePlan({ tasks: [task('BE-001', { files_owned: ['auth/login.ts'] }), task('FE-001')] }, policy, null);
  assert.equal(v.inside, false);
  assert.deepEqual(v.plan_reasons, []);
  assert.deepEqual(Object.keys(v.task_reasons), ['BE-001']);
  assert.ok(v.task_reasons['BE-001'].some((r) => /auth\/login\.ts/.test(r) && /P2 kind/.test(r)), v.task_reasons['BE-001'].join('\n'));
  assert.deepEqual(v.reasons, v.task_reasons['BE-001'], 'reasons is plan and task reasons together');
  const big = evaluatePlan({ tasks: [task('BE-001'), task('BE-002'), task('BE-003')] }, { ...policy, max_tasks: 2 }, null);
  assert.deepEqual(big.plan_reasons, ['3 tasks exceed max_tasks 2']);
  assert.deepEqual(big.task_reasons, {});
});

test('taskRecommendation: allow only when the sole reason is outside allowed_paths; deny otherwise', () => {
  assert.equal(taskRecommendation(['BE-003 owns notes/x.md, outside allowed_paths (src/**)']), 'allow');
  assert.equal(taskRecommendation(['BE-001 owns auth/login.ts: P2 kind "authentication/authorization/security code" is not allowed inside the envelope']), 'deny');
  assert.equal(taskRecommendation(['BE-003 owns notes/x.md, outside allowed_paths (src/**)', 'BE-003 deletes a.js, which it does not own']), 'deny');
});

test('one task owning auth/login.ts, the others inside: approved, exactly one permission item blocks that task, the others dispatch', () => {
  const dir = project([
    task('BE-001', { files_owned: ['auth/login.ts'] }),
    task('BE-002', { files_owned: ['src/server/**'] }),
    task('FE-001', { files_owned: ['src/frontend/**'] }),
  ]);
  const r = submit(dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.autopilot.inside, true, 'the plan itself is inside the envelope');
  assert.deepEqual(r.json.autopilot.plan_reasons, []);
  assert.equal(state(dir).state, 'READY');
  const plan = loadApprovals(dir).approvals.find((a) => a.type === 'plan');
  assert.equal(plan.source, 'autopilot');

  const items = inbox(dir).filter((i) => i.status === 'open');
  assert.equal(items.length, 1, JSON.stringify(items));
  assert.equal(items[0].kind, 'permission');
  assert.deepEqual(items[0].blocks, ['BE-001']);
  assert.deepEqual(items[0].options, ['allow', 'deny']);
  assert.equal(items[0].recommended, 'deny', 'P2 reason: deny is recommended');
  assert.match(items[0].summary, /BE-001/);
  assert.equal(r.json.autopilot.task_items['BE-001'], items[0].id);

  const ready = aieos(dir, ['tasks', 'ready', '--json']).json;
  assert.deepEqual(ready.parked, [{ task_id: 'BE-001', items: [items[0].id] }]);
  assert.ok(ready.dispatchable.includes('BE-002') && ready.dispatchable.includes('FE-001'));
  assert.ok(!ready.dispatchable.includes('BE-001'));

  // The developer's allow lets the task run.
  const msg = decide(dir, `${items[0].id} allow`).json?.systemMessage || '';
  assert.match(msg, /BE-001 may run/);
  assert.ok(aieos(dir, ['tasks', 'ready', '--json']).json.dispatchable.includes('BE-001'));
});

test('a task whose only reason is outside allowed_paths is recommended allow', () => {
  const dir = project([task('BE-001'), task('BE-003', { files_owned: ['notes/x.md'] })]);
  const r = submit(dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const items = inbox(dir).filter((i) => i.status === 'open');
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].blocks, ['BE-003']);
  assert.equal(items[0].recommended, 'allow');
});

test('a plan-level reason still parks the whole plan, with no task permission items', () => {
  const dir = project([task('BE-001', { files_owned: ['auth/login.ts'] }), task('BE-002'), task('BE-003'), task('BE-004')], { maxTasks: 3 });
  const r = submit(dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.autopilot.inside, false);
  assert.deepEqual(r.json.autopilot.plan_reasons, ['4 tasks exceed max_tasks 3']);
  assert.equal(state(dir).state, 'AWAITING_APPROVAL');
  const items = inbox(dir);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'plan');
  assert.ok(!items.some((i) => i.kind === 'permission'));
});

test('an open question with requirement_ids blocks the tasks of those requirements on submit; a default becomes an assumption', () => {
  const dir = project([task('BE-001', { requirement_ids: ['REQ-002'] }), task('BE-002'), task('FE-001')], { req2: true });
  const q = aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'scope_conflict', '--summary', 'Which cache TTL?', '--req', 'REQ-002', '--json']);
  assert.equal(q.code, 0, q.stderr);
  const qid = q.json.item.id;
  // A default on the question (set by the orchestrator through the inbox library).
  openItem(dir, { kind: 'question', category: 'scope_conflict', summary: 'Keep the cache per process?', detail: { question: 'Keep the cache per process?', default: 'yes, per process' }, requirement_ids: ['REQ-002'], key: 'question:scope:per-process' });
  const r = submit(dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(state(dir).state, 'READY', 'a question alone does not park the plan');
  assert.equal(r.json.autopilot.inside, true);

  const blocked = parkedTasks(dir);
  assert.ok(blocked['BE-001'].includes(qid));
  assert.equal(blocked['BE-002'], undefined);
  assert.equal(blocked['FE-001'], undefined);
  assert.ok(!inbox(dir).some((i) => i.kind === 'permission' && i.status === 'open'));

  const reqs = fs.readFileSync(path.join(dir, 'engineering/requirements.md'), 'utf8');
  assert.match(reqs, /## Assumptions\n\n- REQ-002: D-\d{3} Keep the cache per process\? Assumed: yes, per process/);
  assert.equal(reqs.match(/^## Assumptions$/gm).length, 1);
  assert.match(reqs, /## REQ-002 — Cache/, 'the requirements are kept');
});

test('a question without requirement_ids blocks nothing', () => {
  const dir = project([task('BE-001'), task('FE-001', { files_owned: ['src/frontend/**'] })]);
  const q = aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'security', '--summary', 'Who may log in?', '--json']);
  assert.equal(q.code, 0, q.stderr);
  const r = submit(dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(state(dir).state, 'READY');
  assert.deepEqual(parkedTasks(dir), {});
});

test('an open waiver question still parks the whole plan, even though other questions park only their tasks', () => {
  const dir = project([task('BE-001'), task('FE-001', { files_owned: ['src/frontend/**'] })]);
  const q = aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'waiver', '--summary', 'typecheck does not apply: plain JavaScript', '--options', 'waive,keep', '--json']);
  assert.equal(q.code, 0, q.stderr);
  const r = submit(dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.autopilot.inside, false);
  assert.ok(r.json.autopilot.plan_reasons.some((x) => /open blocking question .*\(waiver\)/.test(x)), r.json.autopilot.plan_reasons.join('\n'));
  assert.equal(state(dir).state, 'AWAITING_APPROVAL');
  assert.ok(inbox(dir).some((i) => i.kind === 'plan' && i.status === 'open'));
});

test('inbox park --default needs --req and is stored as the question default', () => {
  const dir = project([task('BE-001')]);
  assert.equal(aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'security', '--summary', 'Who may log in?', '--default', 'staff only']).code, 2);
  const q = aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'security', '--summary', 'Who may log in?', '--req', 'REQ-001', '--default', 'staff only', '--json']);
  assert.equal(q.code, 0, q.stderr);
  assert.equal(q.json.item.detail.default, 'staff only');
  assert.equal(submit(dir).code, 0);
  assert.match(fs.readFileSync(path.join(dir, 'engineering/requirements.md'), 'utf8'), /- REQ-001: D-\d{3} Who may log in\? Assumed: staff only/);
});
