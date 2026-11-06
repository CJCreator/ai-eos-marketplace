// Unit tests: the review-and-verify clock (`aieos review clock`, lib/verifyclock.mjs): phase deadlines, budget parsing,
// idempotent start, parking and a fresh window after a resume, the config key, the tail line of `report timing`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand, writeDecision } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { renderTiming } from '../../plugins/ai-eos/scripts/lib/timing.mjs';
import {
  clockPath, clockStatus, DEFAULT_VERIFY_BUDGET_MINUTES, phaseDeadlines, startClock, tailStart, tailTiming, verifyBudgetMinutes,
} from '../../plugins/ai-eos/scripts/lib/verifyclock.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const MIN = 60_000;
const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

let dir;
before(() => { dir = tempProject('node-web'); });
after(() => cleanup(dir));

test('phaseDeadlines: a 20 minute window is 7 / 6 / 7 minutes, ending 7, 13 and 20 minutes after the start', () => {
  const p = phaseDeadlines(T0, 20);
  assert.deepEqual(p.minutes, { review: 7, fix: 6, verify: 7 });
  assert.equal(p.deadlines.review_by, iso(T0 + 7 * MIN));
  assert.equal(p.deadlines.fix_by, iso(T0 + 13 * MIN));
  assert.equal(p.deadlines.done_by, iso(T0 + 20 * MIN));
  assert.deepEqual(phaseDeadlines(T0, 1).minutes, { review: 1, fix: 1, verify: 1 }, 'a tiny budget still gives every phase a minute');
});

test('verifyBudgetMinutes: default 20, 0 turns the clock off, junk falls back to the default', () => {
  assert.equal(DEFAULTS.verify_budget_minutes, DEFAULT_VERIFY_BUDGET_MINUTES);
  assert.equal(verifyBudgetMinutes({}), 20);
  assert.equal(verifyBudgetMinutes(null), 20);
  assert.equal(verifyBudgetMinutes({ verify_budget_minutes: null }), 20);
  assert.equal(verifyBudgetMinutes({ verify_budget_minutes: 0 }), 0);
  assert.equal(verifyBudgetMinutes({ verify_budget_minutes: 15 }), 15);
  assert.equal(verifyBudgetMinutes({ verify_budget_minutes: 7.9 }), 7);
  assert.equal(verifyBudgetMinutes({ verify_budget_minutes: -3 }), 20);
  assert.equal(verifyBudgetMinutes({ verify_budget_minutes: 'soon' }), 20);
});

test('clockStatus: not started, off, then review, fix, verify and expired as time passes', () => {
  assert.deepEqual(clockStatus({ record: null, budgetMinutes: 0 }), { enabled: false, started: false, budget_minutes: 0, phase: null, expired: false, parked: false });
  const idle = clockStatus({ record: null, budgetMinutes: 20 });
  assert.equal(idle.enabled, true);
  assert.equal(idle.started, false);
  const record = { started_at: iso(T0), budget_minutes: 20, attempt: 1 };
  const at = (min) => clockStatus({ record, budgetMinutes: 20, now: T0 + min * MIN });
  assert.equal(at(1).phase, 'review');
  assert.equal(at(6.9).phase, 'review');
  assert.equal(at(7).phase, 'fix');
  assert.equal(at(12.9).phase, 'fix');
  assert.equal(at(13).phase, 'verify');
  assert.equal(at(19.9).phase, 'verify');
  assert.equal(at(20).phase, 'expired');
  assert.equal(at(20).expired, true);
  assert.equal(at(5).elapsed_ms, 5 * MIN);
  assert.equal(at(5).remaining_ms, 15 * MIN);
  assert.equal(at(25).remaining_ms, 0);
  assert.equal(clockStatus({ record: { ...record, parked_at: iso(T0 + 21 * MIN) }, budgetMinutes: 20, now: T0 + 22 * MIN }).parked, true);
  assert.equal(clockStatus({ record: { ...record, budget_minutes: 10 }, budgetMinutes: 20, now: T0 + 11 * MIN }).phase, 'expired', 'the budget stored at start wins over a later config change');
});

test('tailStart: the first INTEGRATING or VERIFYING entry after the last IN_PROGRESS or RECOVERING entry', () => {
  const state = { history: [
    { at: iso(T0), to: 'DRAFT' }, { at: iso(T0 + MIN), to: 'IN_PROGRESS' }, { at: iso(T0 + 5 * MIN), to: 'INTEGRATING' },
    { at: iso(T0 + 6 * MIN), to: 'VERIFYING' }, { at: iso(T0 + 9 * MIN), to: 'IN_PROGRESS' }, { at: iso(T0 + 11 * MIN), to: 'VERIFYING' },
  ] };
  // 1.11.0: the rework at 9 min began a new tail, so the clock restarts with it (was 5 min before).
  assert.equal(tailStart(state), iso(T0 + 11 * MIN));
  // Without a rework the tail starts at its first INTEGRATING entry, not at a later VERIFYING one.
  assert.equal(tailStart({ history: [{ at: iso(T0 + MIN), to: 'IN_PROGRESS' }, { at: iso(T0 + 5 * MIN), to: 'INTEGRATING' }, { at: iso(T0 + 6 * MIN), to: 'VERIFYING' }] }), iso(T0 + 5 * MIN));
  assert.equal(tailStart({ history: [{ at: iso(T0), to: 'IN_PROGRESS' }] }), null);
  assert.equal(tailStart({ history: [{ at: iso(T0), to: 'VERIFYING' }, { at: iso(T0 + MIN), to: 'RECOVERING' }] }), null);
  assert.equal(tailStart(null), null);
});

test('tailTiming: elapsed against the budget, still running, no tail, no budget', () => {
  const done = { history: [{ at: iso(T0), to: 'INTEGRATING' }, { at: iso(T0 + 12 * MIN), to: 'VERIFYING' }, { at: iso(T0 + 18 * MIN), to: 'COMPLETED' }] };
  assert.deepEqual(tailTiming(done, 20), { started_at: iso(T0), ended_at: iso(T0 + 18 * MIN), elapsed_ms: 18 * MIN, budget_minutes: 20, within_budget: true, running: false });
  assert.equal(tailTiming({ history: [{ at: iso(T0), to: 'INTEGRATING' }, { at: iso(T0 + 31 * MIN), to: 'COMPLETED' }] }, 20).within_budget, false);
  const running = tailTiming({ history: [{ at: iso(T0), to: 'VERIFYING' }] }, 20, iso(T0 + 4 * MIN));
  assert.equal(running.running, true);
  assert.equal(running.elapsed_ms, 4 * MIN);
  assert.equal(running.ended_at, null);
  assert.equal(tailTiming({ history: [{ at: iso(T0), to: 'IN_PROGRESS' }] }, 20), null);
  assert.equal(tailTiming(done, 0).within_budget, null);
});

test('renderTiming prints the tail line, over and within budget', () => {
  const base = { workflow: { state: 'COMPLETED', elapsed_ms: 1000 }, stages: {}, concurrency: {}, tasks: [], checks: [], adhoc_agents: [], speculative: null, prompts: { count: 0, by_actor: {}, last: [] } };
  const within = renderTiming({ ...base, tail: { started_at: iso(T0), ended_at: iso(T0 + 18 * MIN), elapsed_ms: 18 * MIN, budget_minutes: 20, within_budget: true, running: false } });
  assert.match(within, /Review and verify tail \(first INTEGRATING\/VERIFYING to COMPLETED\): 18m00s against a 20 min budget \(within budget\)/);
  const over = renderTiming({ ...base, tail: { started_at: iso(T0), ended_at: null, elapsed_ms: 31 * MIN, budget_minutes: 20, within_budget: false, running: true } });
  assert.match(over, /to now\): 31m00s against a 20 min budget \(OVER budget\)/);
  assert.doesNotMatch(renderTiming(base), /Review and verify tail/);
});

test('aieos review clock: not started, start (idempotent), park needs a reason, a resume opens a fresh window', () => {
  const idle = aieos(dir, ['review', 'clock', '--json']);
  assert.equal(idle.code, 0);
  assert.equal(idle.json.started, false);
  assert.equal(idle.json.budget_minutes, 20);

  const first = aieos(dir, ['review', 'clock', '--start', '--json']);
  assert.equal(first.code, 0);
  assert.equal(first.json.started, true);
  assert.equal(first.json.phase, 'review');
  assert.equal(first.json.attempt, 1);
  assert.deepEqual(first.json.minutes, { review: 7, fix: 6, verify: 7 });
  const again = aieos(dir, ['review', 'clock', '--start', '--json']);
  assert.equal(again.json.started_at, first.json.started_at, 'starting a running clock changes nothing');

  const noReason = aieos(dir, ['review', 'clock', '--park', '--json']);
  assert.notEqual(noReason.code, 0);
  const parked = aieos(dir, ['review', 'clock', '--park', '--reason', 'blocker F-001 still open', '--json']);
  assert.equal(parked.code, 0);
  assert.equal(parked.json.parked, true);
  assert.equal(parked.json.reason, 'blocker F-001 still open');
  const parkedItem = readJson(dir, 'engineering/.ai-eos/inbox.json').items.at(-1);
  assert.equal(parkedItem.id, parked.json.item, 'the park opens an inbox item');
  assert.equal(parkedItem.summary, 'verify clock expired: blocker F-001 still open');
  assert.deepEqual(parkedItem.options, ['continue']);
  assert.deepEqual(parkedItem.blocks, []);
  assert.notEqual(aieos(dir, ['review', 'clock', '--park', '--reason', 'again', '--json']).code, 0, 'an already parked clock cannot be parked again');

  const fresh = aieos(dir, ['review', 'clock', '--start', '--json']);
  assert.equal(fresh.json.attempt, 2);
  assert.equal(fresh.json.parked, false);
  assert.notEqual(fresh.json.started_at, first.json.started_at, 'the resume starts a new window now');
  assert.ok(fs.existsSync(path.join(dir, 'engineering', '.ai-eos', 'verify-clock.json')));
  const events = fs.readFileSync(path.join(dir, 'engineering', '.ai-eos', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'clock');
  assert.deepEqual(events.map((e) => e.action), ['started', 'parked', 'started']);
});

test('verify_budget_minutes: 0 turns the clock off; the config accepts 0 and 20 and rejects junk', () => {
  const cfg = path.join('engineering', 'ai-eos.config.json');
  const base = JSON.parse(fs.readFileSync(path.join(dir, cfg), 'utf8'));
  write(dir, cfg, JSON.stringify({ ...base, verify_budget_minutes: 0 }, null, 2));
  assert.equal(aieos(dir, ['config', 'validate', '--json']).code, 0);
  assert.equal(aieos(dir, ['review', 'clock', '--json']).json.enabled, false);
  assert.match(aieos(dir, ['review', 'clock']).stdout, /Verify clock: off/);
  write(dir, cfg, JSON.stringify({ ...base, verify_budget_minutes: 20 }, null, 2));
  assert.equal(aieos(dir, ['config', 'validate', '--json']).code, 0);
  write(dir, cfg, JSON.stringify({ ...base, verify_budget_minutes: 'soon' }, null, 2));
  assert.notEqual(aieos(dir, ['config', 'validate', '--json']).code, 0);
  write(dir, cfg, JSON.stringify(base, null, 2));
});

test('policy: the orchestrator may run review clock, subagents may not', () => {
  const AIEOS = aieosScript();
  const ROOT = toPosix(path.resolve('/repo-under-test'));
  const ctx = (actor) => ({
    actor, config: structuredClone(DEFAULTS), releaseApproved: false, aieosPath: AIEOS, root: ROOT, toolName: 'Bash',
    relToRoot: (abs) => (toPosix(abs).toLowerCase().startsWith(`${ROOT.toLowerCase()}/`) ? toPosix(abs).slice(ROOT.length + 1) : null),
    writeCheck: (rel) => writeDecision({ rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config: DEFAULTS, workflowState: 'VERIFYING', planApprovalValid: true, locks: [] }),
    currentBranch: () => 'feature/x',
  });
  const main = actorOf(null, null);
  for (const cmd of ['review clock', 'review clock --start', 'review clock --park --reason "blocker open"']) {
    assert.equal(evaluateCommand(`node "${AIEOS}" ${cmd}`, ctx(main)).decision, 'allow', cmd);
    assert.equal(evaluateCommand(`node "${AIEOS}" ${cmd}`, ctx(actorOf('ai-eos:code-reviewer', 'a1'))).decision, 'deny', cmd);
  }
});

test('startClock (1.11.0): a rework that begins a new tail restarts the clock at that tail; a parked clock restarts now', () => {
  fs.rmSync(clockPath(dir), { force: true });
  const first = { history: [{ at: iso(T0), to: 'INTEGRATING' }] };
  const a = startClock(dir, { state: first, budgetMinutes: 20, now: T0 + 2 * MIN });
  assert.equal(a.created, true);
  assert.equal(a.record.started_at, iso(T0));
  assert.equal(startClock(dir, { state: first, budgetMinutes: 20, now: T0 + 3 * MIN }).created, false, 'the same tail keeps its clock');
  const reworked = { history: [...first.history, { at: iso(T0 + 4 * MIN), to: 'IN_PROGRESS' }, { at: iso(T0 + 6 * MIN), to: 'VERIFYING' }] };
  const b = startClock(dir, { state: reworked, budgetMinutes: 20, now: T0 + 7 * MIN });
  assert.equal(b.created, true, 'the new tail restarts the clock');
  assert.equal(b.record.started_at, iso(T0 + 6 * MIN));
  assert.equal(b.record.attempt, 2);
  assert.equal(startClock(dir, { state: reworked, budgetMinutes: 20, now: T0 + 8 * MIN }).created, false);
  fs.rmSync(clockPath(dir), { force: true });
});
