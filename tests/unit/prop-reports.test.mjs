// P15 (917c404, crash-safety G2): a report from an agent that is not bound to the task's lock never takes the task over
// (lib/reports.mjs storeReport). Whatever it reports (status, findings, files), the task state, the lock, the live report
// file and the findings stay as they were; the report is kept in history only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { storeReport } from '../../plugins/ai-eos/scripts/lib/reports.mjs';
import { array, filter, forAll, pick, record, string, tuple } from '../helpers/prop.mjs';
import { cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const STATE = 'engineering/.ai-eos/state.json';
const LOCKS = 'engineering/.ai-eos/locks.json';
const FINDINGS = 'engineering/.ai-eos/findings.json';
const LIVE = 'engineering/.ai-eos/reports/BE-001.json';

const task = {
  task_id: 'BE-001', requirement_ids: ['REQ-001'], title: 'Task BE-001', description: 'Implement the thing as specified.', agent: 'backend-engineer',
  priority: 'high', depends_on: [], files_owned: ['src/be-001/**'], acceptance_criteria: ['It works'],
  validation: [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' }], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
};

let dir;
let baseState;
let baseLocks;
before(() => {
  dir = tempProject('node-web', { git: false });
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, tasks: [task] });
  baseState = readJson(dir, STATE);
  baseState.state = 'IN_PROGRESS';
  baseState.tasks['BE-001'] = { state: 'IN_PROGRESS', updated_at: new Date().toISOString(), history: [] };
  baseLocks = readJson(dir, LOCKS);
});
after(() => cleanup(dir));

/** The task is running under `owner`'s lock; `live` is the report file the owner already wrote (or none). */
function running(owner, live) {
  write(dir, STATE, baseState);
  write(dir, LOCKS, { ...baseLocks, locks: [{ task_id: 'BE-001', agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: task.files_owned, acquired_at: new Date().toISOString(), agent_id: owner, bound_at: new Date().toISOString() }] });
  write(dir, FINDINGS, { schema_version: 1, findings: [] });
  fs.rmSync(path.join(dir, LIVE), { force: true });
  if (live) write(dir, LIVE, { task_id: 'BE-001', implementation_summary: 'the live agent' });
}

const agentId = string({ chars: 'abcdef0123456789-', minLength: 1, maxLength: 12 });
const input = record({
  ids: filter(tuple(agentId, agentId), ([a, b]) => a !== b),
  live: pick([false, true]),
  status: pick(['completed', 'partial', 'failed', 'blocked']),
  findings: array(record({ severity: pick(['low', 'medium', 'high', 'critical']), title: pick(['SQL injection', 'Missing test', 'Race']) }), { maxLength: 2 }),
});

const snapshot = () => ({
  state: readJson(dir, STATE).tasks['BE-001'],
  workflow: readJson(dir, STATE).state,
  locks: readJson(dir, LOCKS).locks,
  findings: readJson(dir, FINDINGS).findings,
  live: fs.existsSync(path.join(dir, LIVE)) ? fs.readFileSync(path.join(dir, LIVE), 'utf8') : null,
});

const reportOf = (status, findings) => ({
  task_id: 'BE-001', agent: 'backend-engineer', status, requirements_addressed: ['REQ-001'], files_inspected: [], files_created: ['src/be-001/a.js'], files_modified: [],
  implementation_summary: 'the other agent', tests_executed: [], evidence: [], blockers: status === 'blocked' ? ['waiting'] : [], risks: [], handoff: '',
  findings: findings.map((f) => ({ ...f, recommendation: 'fix it' })),
});

test('P15 a report from an agent not bound to the lock changes nothing (80 runs)', () => {
  forAll(input, ({ ids: [owner, reporter], live, status, findings }) => {
    running(owner, live);
    const before = snapshot();
    const result = storeReport(dir, reportOf(status, findings), { agentId: reporter, agentType: 'ai-eos:backend-engineer' });
    assert.equal(result.superseded, true);
    assert.deepEqual(snapshot(), before, `reporter ${reporter} changed the records of ${owner}'s task`);
  }, { runs: 80 });
});

test('control: the bound agent\'s report is taken', () => {
  running('agent-live', false);
  const result = storeReport(dir, reportOf('completed', []), { agentId: 'agent-live', agentType: 'ai-eos:backend-engineer' });
  assert.equal(result.transition, 'IN_PROGRESS -> REPORTED');
  assert.equal(readJson(dir, LOCKS).locks.length, 0);
});

test('P15 a report without an agent id does not take over a task another agent holds', { todo: 'PROP: storeReport(root, report, { agentId: null }) while agent "a" holds the lock moves the task IN_PROGRESS -> REPORTED, overwrites the live report and removes a\'s lock: the superseded check requires both ids (reports.mjs `current?.agent_id && agentId`). Reachable when a SubagentStop payload carries no agent_id.' }, () => {
  running('a', true);
  const before = snapshot();
  storeReport(dir, reportOf('completed', []), { agentId: null, agentType: 'ai-eos:backend-engineer' });
  assert.deepEqual(snapshot(), before);
});
