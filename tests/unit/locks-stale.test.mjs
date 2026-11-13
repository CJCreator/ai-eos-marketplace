// Dead agents and orphaned reservations (2.1.0): the stale-lock default, reservation expiry (`sweepExpiredReservations`)
// and the dispatch sweep of stale locks (`sweepStaleLocks` in cmd/lock.mjs: through removeLock, never an agent known to be
// alive in the current session).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { bindReservation, loadReservations, RESERVATION_TTL_MS, reserve, sweepExpiredReservations } from '../../plugins/ai-eos/scripts/lib/adhoc.mjs';
import { sweepStaleLocks } from '../../plugins/ai-eos/scripts/cmd/lock.mjs';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { appendEvent, readEvents } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const MIN = 60_000;
const agoIso = (minutes) => new Date(Date.now() - minutes * MIN).toISOString();

// A project with one plan task (FE-001 owns src/a/**), the workflow IN_PROGRESS and FE-001 IN_PROGRESS.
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
  state.tasks['FE-001'] = { state: 'IN_PROGRESS', updated_at: agoIso(0), history: [] };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  return dir;
}

test('stale_lock_minutes defaults to 15 in the engine and in the shipped config template', () => {
  assert.equal(DEFAULTS.stale_lock_minutes, 15);
  const template = JSON.parse(fs.readFileSync(new URL('../../plugins/ai-eos/templates/ai-eos.config.json', import.meta.url), 'utf8'));
  assert.equal(template.stale_lock_minutes, 15);
});

test('a reservation expires ten minutes after it is made; sweeping releases it only while it is unclaimed', () => {
  const dir = tempProject(null);
  dirs.push(dir);
  const review = reserve(dir, 'REVIEW-001', 'ai-eos:code-reviewer');
  assert.equal(Date.parse(review.expires_at) - Date.parse(review.reserved_at), RESERVATION_TTL_MS);
  assert.equal(RESERVATION_TTL_MS, 10 * MIN);
  const sec = reserve(dir, 'SEC-001', 'ai-eos:security-engineer');
  assert.equal(bindReservation(dir, 'SEC-001', 'agent-sec', 'ai-eos:security-engineer').ok, true);

  assert.deepEqual(sweepExpiredReservations(dir, { now: Date.parse(review.reserved_at) + 9 * MIN }), [], 'not expired yet');
  // Claimed reservations are never swept, even long after their expiry.
  const swept = sweepExpiredReservations(dir, { now: Date.parse(sec.reserved_at) + 60 * MIN });
  assert.deepEqual(swept, ['REVIEW-001']);
  assert.deepEqual(loadReservations(dir).map((r) => r.id), ['SEC-001']);
  assert.equal(loadReservations(dir)[0].agent_id, 'agent-sec');
});

test('a reservation written before expiry existed lapses ten minutes after its reserved_at', () => {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/.ai-eos/adhoc.json', {
    reservations: [{ id: 'REPO-001', agent: 'repository-analyst', agent_type: 'ai-eos:repository-analyst', reserved_at: agoIso(30), agent_id: null, bound_at: null }],
  });
  assert.deepEqual(sweepExpiredReservations(dir), ['REPO-001']);
  assert.deepEqual(loadReservations(dir), []);
});

const lockOf = (acquiredMin, agentId) => ({
  task_id: 'FE-001', agent: 'frontend-engineer', agent_type: 'ai-eos:frontend-engineer', files_owned: ['src/a/**'],
  acquired_at: agoIso(acquiredMin), agent_id: agentId, bound_at: agentId ? agoIso(acquiredMin) : null,
});
const LOCKS = 'engineering/.ai-eos/locks.json';
const cfg = { ...DEFAULTS };

test('sweepStaleLocks releases a stale lock through removeLock; its IN_PROGRESS task goes back to READY', () => {
  const dir = project();
  write(dir, LOCKS, { locks: [lockOf(60, 'agent-dead')] });
  const released = sweepStaleLocks(dir, cfg);
  assert.deepEqual(released.map((r) => r.task_id), ['FE-001']);
  assert.deepEqual(readJson(dir, LOCKS).locks, []);
  assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').tasks['FE-001'].state, 'READY');
  assert.ok(readEvents(dir, { types: ['lock'] }).some((e) => e.task_id === 'FE-001' && e.action === 'stale'));
});

test('sweepStaleLocks leaves a lock younger than the threshold, and honours the 15-minute default', () => {
  const dir = project();
  write(dir, LOCKS, { locks: [lockOf(14, 'agent-a')] });
  assert.deepEqual(sweepStaleLocks(dir, cfg), []);
  assert.equal(readJson(dir, LOCKS).locks.length, 1);
  write(dir, LOCKS, { locks: [lockOf(16, 'agent-a')] });
  assert.equal(sweepStaleLocks(dir, cfg).length, 1);
});

test('sweepStaleLocks measures the age from the agent\'s last activity, not from the acquisition', () => {
  const dir = project();
  write(dir, LOCKS, { locks: [lockOf(60, 'agent-busy')] });
  write(dir, 'engineering/.ai-eos/touched.json', { entries: [{ task_id: 'FE-001', agent_id: 'agent-busy', at: agoIso(2), path: 'src/a/x.js' }] });
  assert.deepEqual(sweepStaleLocks(dir, cfg), [], 'recent file activity keeps the lock');
});

test('sweepStaleLocks never releases the lock of an agent that started in this session and has not stopped', () => {
  const dir = project();
  write(dir, 'engineering/.ai-eos/session.json', { session_id: 'sess-1', started_at: agoIso(90), process: ['sess-1'], process_started_at: agoIso(90), previous: [] });
  appendEvent(dir, 'agent', { action: 'start', agent_type: 'ai-eos:frontend-engineer', agent_id: 'agent-alive', session_id: 'sess-1' });
  write(dir, LOCKS, { locks: [lockOf(60, 'agent-alive')] });
  assert.deepEqual(sweepStaleLocks(dir, cfg), [], 'known alive: kept however quiet');
  assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').tasks['FE-001'].state, 'IN_PROGRESS');
  // Once the agent has stopped without a report (lock still there), the age rule applies again.
  appendEvent(dir, 'agent', { action: 'stop', agent_type: 'ai-eos:frontend-engineer', agent_id: 'agent-alive', task_id: 'FE-001' });
  assert.equal(sweepStaleLocks(dir, cfg).length, 1);
});

test('sweepStaleLocks releases the lock of an agent that started in a previous session', () => {
  const dir = project();
  write(dir, 'engineering/.ai-eos/session.json', { session_id: 'sess-2', started_at: agoIso(5), process: ['sess-2'], process_started_at: agoIso(5), previous: [] });
  appendEvent(dir, 'agent', { action: 'start', agent_type: 'ai-eos:frontend-engineer', agent_id: 'agent-old', session_id: 'sess-1' });
  write(dir, LOCKS, { locks: [lockOf(60, 'agent-old')] });
  assert.equal(sweepStaleLocks(dir, cfg).length, 1);
});
