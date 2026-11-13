// Answered inbox items free their tasks (1.11.0, item 2): a BLOCKED task goes to READY when its blocking item is
// answered (while the workflow is runnable), a refusal keeps it held, `aieos lock release` on a BLOCKED task with an
// answered item frees it, the prompt hook names the tasks, and `inbox park --req` stores requirement_ids (item 3a).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { answerItem, openItem } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { readEvents } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { recordAssumption } from '../../plugins/ai-eos/scripts/lib/requirements.mjs';
import { setTaskState, loadState } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { aieos, cleanup, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const REQS = '# Requirements\n\n## REQ-001 — Health endpoint\n\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const CHECK = { check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' };
const task = (id, owned) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
  agent: 'backend-engineer', priority: 'high', depends_on: [], files_owned: [owned], acceptance_criteria: ['It works'],
  validation: [CHECK], expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING',
});

/** A node-web project with two tasks, submitted (no approval required) so the workflow is READY. */
function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', REQS);
  const config = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...config, require_plan_approval: false });
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [task('BE-001', 'src/server/**'), task('FE-001', 'src/frontend/**')] });
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
  const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return dir;
}

const taskStateOf = (dir, id) => loadState(dir).tasks[id]?.state;
const dispatchable = (dir) => aieos(dir, ['tasks', 'ready', '--json']).json;
const decide = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });
const message = (r) => r.json?.systemMessage || '';

describe('item 2: answered items free their blocked tasks', () => {
  test('park an item that blocks BE-001, set BE-001 BLOCKED, answer the item: BE-001 is READY and dispatchable', () => {
    const dir = project();
    const item = openItem(dir, { kind: 'other', summary: 'Confirm the server port', blocks: ['BE-001'], options: ['ok'] });
    setTaskState(dir, 'BE-001', 'BLOCKED', { actor: 'orchestrator', reason: 'held by D-test' });
    assert.equal(taskStateOf(dir, 'BE-001'), 'BLOCKED');
    assert.deepEqual(dispatchable(dir).dispatchable.includes('BE-001'), false);

    const answered = answerItem(dir, item.id, 'ok', { by: 'dev' });
    assert.deepEqual(answered.freed_tasks, ['BE-001']);
    assert.equal(taskStateOf(dir, 'BE-001'), 'READY');
    const last = loadState(dir).tasks['BE-001'].history.at(-1);
    assert.match(last.reason, new RegExp(`${item.id} answered "ok": unblocked`));
    assert.ok(dispatchable(dir).dispatchable.includes('BE-001'), 'readyTasks / tasks ready include BE-001');

    const unblock = readEvents(dir, { types: ['unblock'], all: true });
    assert.equal(unblock.length, 1);
    assert.deepEqual(unblock[0].tasks, ['BE-001']);
  });

  test('the prompt hook answer names the freed tasks: "back to READY: BE-001"', () => {
    const dir = project();
    const item = openItem(dir, { kind: 'other', summary: 'Confirm the server port', blocks: ['BE-001'], options: ['ok'] });
    setTaskState(dir, 'BE-001', 'BLOCKED', { actor: 'orchestrator', reason: 'held' });
    const msg = message(decide(dir, `${item.id} ok`));
    assert.match(msg, /✅ D-\d+ answered "ok"/);
    assert.match(msg, /back to READY: BE-001/);
    assert.equal(taskStateOf(dir, 'BE-001'), 'READY');
  });

  test('a refusal (deny) keeps the blocked task held: it is not dispatchable and a plain lock release does not free it', () => {
    const dir = project();
    const item = openItem(dir, { kind: 'permission', summary: 'BE-001 needs your permission', blocks: ['BE-001'], options: ['allow', 'deny'] });
    setTaskState(dir, 'BE-001', 'BLOCKED', { actor: 'orchestrator', reason: 'held' });
    const answered = answerItem(dir, item.id, 'deny', { by: 'dev' });
    assert.deepEqual(answered.freed_tasks, []);
    assert.equal(taskStateOf(dir, 'BE-001'), 'BLOCKED');
    assert.equal(dispatchable(dir).dispatchable.includes('BE-001'), false);
    const r = aieos(dir, ['lock', 'release', 'BE-001', '--json']);
    assert.equal(taskStateOf(dir, 'BE-001'), 'BLOCKED', r.stdout);
  });

  test('a refused item sets a PENDING task to BLOCKED, so it stays out of dispatch', () => {
    const dir = project();
    const item = openItem(dir, { kind: 'permission', summary: 'FE-001 needs your permission', blocks: ['FE-001'], options: ['allow', 'deny'] });
    const answered = answerItem(dir, item.id, 'deny', { by: 'dev' });
    assert.deepEqual(answered.held_tasks, ['FE-001']);
    assert.equal(taskStateOf(dir, 'FE-001'), 'BLOCKED');
    assert.equal(dispatchable(dir).dispatchable.includes('FE-001'), false);
  });

  test('a BLOCKED task is not freed while the workflow is not runnable (PLANNING)', () => {
    const dir = project();
    const item = openItem(dir, { kind: 'other', summary: 'Confirm the server port', blocks: ['BE-001'], options: ['ok'] });
    setTaskState(dir, 'BE-001', 'BLOCKED', { actor: 'orchestrator', reason: 'held' });
    assert.equal(aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'replan']).code, 0);
    const answered = answerItem(dir, item.id, 'ok', { by: 'dev' });
    assert.deepEqual(answered.freed_tasks, []);
    assert.equal(taskStateOf(dir, 'BE-001'), 'BLOCKED');
  });

  test('aieos lock release on a BLOCKED task whose blocking item is already answered sets it to READY', () => {
    const dir = project();
    const item = openItem(dir, { kind: 'other', summary: 'Confirm the server port', blocks: ['BE-001'], options: ['ok'] });
    answerItem(dir, item.id, 'ok', { by: 'dev' }); // answered while BE-001 was still READY: nothing to free yet
    setTaskState(dir, 'BE-001', 'BLOCKED', { actor: 'orchestrator', reason: 'blocked later' });
    const r = aieos(dir, ['lock', 'release', 'BE-001', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(taskStateOf(dir, 'BE-001'), 'READY');
    assert.match(loadState(dir).tasks['BE-001'].history.at(-1).reason, new RegExp(`${item.id} answered "ok": unblocked`));
  });

  test('aieos lock release on a BLOCKED task with an open blocking item does not free it', () => {
    const dir = project();
    openItem(dir, { kind: 'other', summary: 'Confirm the server port', blocks: ['BE-001'], options: ['ok'] });
    setTaskState(dir, 'BE-001', 'BLOCKED', { actor: 'orchestrator', reason: 'held' });
    aieos(dir, ['lock', 'release', 'BE-001', '--json']);
    assert.equal(taskStateOf(dir, 'BE-001'), 'BLOCKED');
  });
});

describe('item 3a: inbox park --req stores requirement_ids', () => {
  test('a question parked with --req carries requirement_ids; a malformed ID is a usage error', () => {
    const dir = project();
    const r = aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'scope_conflict', '--summary', 'Which cache TTL?', '--req', 'REQ-001,REQ-002', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.item.requirement_ids, ['REQ-001', 'REQ-002']);
    const stored = readJson(dir, 'engineering/.ai-eos/inbox.json').items.find((i) => i.id === r.json.item.id);
    assert.deepEqual(stored.requirement_ids, ['REQ-001', 'REQ-002']);
    assert.equal(aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'security', '--summary', 'Bad id here', '--req', 'REQ-x']).code, 2);
  });
});

describe('item 3d: recordAssumption writes under an Assumptions heading', () => {
  test('creates the heading when missing, appends under it, and never writes the same line twice', () => {
    const dir = project();
    const file = path.join(dir, 'engineering/requirements.md');
    assert.equal(recordAssumption(dir, 'REQ-001', 'D-001 Which port? Assumed: 8080'), true);
    let text = fs.readFileSync(file, 'utf8');
    assert.match(text, /## Assumptions\n\n- REQ-001: D-001 Which port\? Assumed: 8080\n$/);
    assert.equal(recordAssumption(dir, 'REQ-001', 'D-001 Which port? Assumed: 8080'), false, 'same line is not repeated');
    assert.equal(recordAssumption(dir, 'REQ-001', 'D-002 Which log level? Assumed: info'), true);
    text = fs.readFileSync(file, 'utf8');
    assert.equal(text.match(/^## Assumptions$/gm).length, 1);
    assert.match(text, /- REQ-001: D-001[^\n]*\n- REQ-001: D-002/);
    assert.match(text, /## REQ-001 — Health endpoint/, 'requirements are kept');
  });
});
