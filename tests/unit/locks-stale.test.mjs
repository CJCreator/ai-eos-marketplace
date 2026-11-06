// Dead agents and orphaned reservations (1.11.0): the stale-lock default, reservation expiry (`sweepExpiredReservations`),
// and `tasks dispatch` releasing what dead agents left behind before it schedules.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { bindReservation, loadReservations, RESERVATION_TTL_MS, reserve, sweepExpiredReservations } from '../../plugins/ai-eos/scripts/lib/adhoc.mjs';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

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

test('tasks dispatch releases a stale lock (its task goes back to READY) and dispatches the task again', () => {
  const dir = project();
  const oldAcquired = agoIso(60);
  write(dir, 'engineering/.ai-eos/locks.json', {
    locks: [{ task_id: 'FE-001', agent: 'frontend-engineer', agent_type: 'ai-eos:frontend-engineer', files_owned: ['src/a/**'], acquired_at: oldAcquired, agent_id: 'agent-dead', bound_at: oldAcquired }],
  });
  const r = aieos(dir, ['tasks', 'dispatch', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.released_stale, ['FE-001']);
  assert.deepEqual(r.json.dispatches.map((d) => d.task_id), ['FE-001'], 'the released task is dispatched again');
  const lock = readJson(dir, 'engineering/.ai-eos/locks.json').locks.find((l) => l.task_id === 'FE-001');
  assert.ok(lock, 'locked again for the new agent');
  assert.notEqual(lock.acquired_at, oldAcquired);
  assert.equal(lock.agent_id, null);
  const events = fs.readFileSync(path.join(dir, 'engineering/.ai-eos/events.jsonl'), 'utf8');
  assert.match(events, /"action":"stale"/);
});

test('tasks dispatch leaves a fresh lock alone', () => {
  const dir = project();
  const fresh = agoIso(2);
  write(dir, 'engineering/.ai-eos/locks.json', {
    locks: [{ task_id: 'FE-001', agent: 'frontend-engineer', agent_type: 'ai-eos:frontend-engineer', files_owned: ['src/a/**'], acquired_at: fresh, agent_id: 'agent-live', bound_at: fresh }],
  });
  const r = aieos(dir, ['tasks', 'dispatch', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.released_stale, []);
  assert.deepEqual(readJson(dir, 'engineering/.ai-eos/locks.json').locks.map((l) => l.agent_id), ['agent-live']);
  assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').tasks['FE-001'].state, 'IN_PROGRESS');
});

test('tasks dispatch sweeps an expired, unclaimed reservation and reports it in released_stale', () => {
  const dir = project();
  write(dir, 'engineering/.ai-eos/adhoc.json', {
    reservations: [
      { id: 'REVIEW-002', agent: 'code-reviewer', agent_type: 'ai-eos:code-reviewer', reserved_at: agoIso(30), expires_at: agoIso(20), agent_id: null, bound_at: null },
      { id: 'SEC-002', agent: 'security-engineer', agent_type: 'ai-eos:security-engineer', reserved_at: agoIso(30), expires_at: agoIso(20), agent_id: 'agent-sec', bound_at: agoIso(29) },
    ],
  });
  const r = aieos(dir, ['tasks', 'dispatch', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.released_stale, ['REVIEW-002']);
  assert.deepEqual(loadReservations(dir).map((x) => x.id), ['SEC-002'], 'the claimed one stays');
});
