// The review-and-verify clock (1.10.1): one time budget for everything between the end of implementation and a
// passing gate (final reviews, mandatory checks, corrections, re-verification, delta review).
//
// The budget (config `verify_budget_minutes`, default 20; 0 turns it off) is split into three phases:
//   review  until 35 %  reviewers report (a partial report is fine), the mandatory checks run alongside
//   fix     until 65 %  corrections for confirmed blocker/major findings; minor and info findings are not fixed here
//   verify  until 100 % stale checks re-run together with the delta review, then the gate
// After that the clock is `expired`: no new reviews or corrections start. If a blocker is still open the run parks for
// the developer (`review clock --park`) instead of passing the gate; the gate itself never passes with an open blocker.
//
// The clock starts when the workflow first enters INTEGRATING or VERIFYING and is stored in
// engineering/.ai-eos/verify-clock.json, so a compacted conversation, a resume or a second orchestrator reads the same start.
// A parked clock is replaced by a fresh one the next time it is started (the developer's resume begins a new window).
import { atomicWriteJson, nowIso, readJson } from './io.mjs';
import { workspace } from './paths.mjs';

export const DEFAULT_VERIFY_BUDGET_MINUTES = 20;
export const PHASE_SHARES = Object.freeze({ review: 0.35, fix: 0.3, verify: 0.35 });
const MINUTE = 60_000;

export function clockPath(root) {
  return `${workspace(root).dot}/verify-clock.json`;
}

/** Budget in minutes: a positive whole number from the config, 0 = off, anything else (null, absent, junk) = the default. */
export function verifyBudgetMinutes(config) {
  const v = config?.verify_budget_minutes;
  if (v === 0) return 0;
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULT_VERIFY_BUDGET_MINUTES;
}

/**
 * ISO time the current tail began (1.11.0, per tail): the first INTEGRATING or VERIFYING entry after the last
 * IN_PROGRESS or RECOVERING entry of the history (a rework sends the work back, so the next tail starts afresh).
 * Null when the history has no such entry. Pure.
 */
export function tailStart(state) {
  const history = Array.isArray(state?.history) ? state.history : [];
  let lastRework = -1;
  history.forEach((h, i) => {
    if (h && (h.to === 'IN_PROGRESS' || h.to === 'RECOVERING')) lastRework = i;
  });
  const hit = history.find((h, i) => i > lastRework && h && (h.to === 'INTEGRATING' || h.to === 'VERIFYING'));
  return hit?.at ?? null;
}

/** Phase deadlines (ISO) and the whole minutes each phase gets, for a clock started at `startMs`. Pure. */
export function phaseDeadlines(startMs, budgetMinutes) {
  const total = budgetMinutes * MINUTE;
  const at = (share) => new Date(startMs + Math.round(total * share)).toISOString();
  return {
    deadlines: { review_by: at(PHASE_SHARES.review), fix_by: at(PHASE_SHARES.review + PHASE_SHARES.fix), done_by: at(1) },
    minutes: {
      review: Math.max(1, Math.round(budgetMinutes * PHASE_SHARES.review)),
      fix: Math.max(1, Math.round(budgetMinutes * PHASE_SHARES.fix)),
      verify: Math.max(1, Math.round(budgetMinutes * PHASE_SHARES.verify)),
    },
  };
}

/**
 * Where the clock stands. `record` is the stored clock ({ started_at, budget_minutes, attempt, parked_at? }) or null.
 * Returns { enabled, started, budget_minutes, started_at, elapsed_ms, remaining_ms, phase, expired, parked, attempt,
 * deadlines, minutes }. phase is 'review' | 'fix' | 'verify' | 'expired' (null when not started or off). Pure.
 */
export function clockStatus({ record, budgetMinutes, now = Date.now() }) {
  if (!budgetMinutes) return { enabled: false, started: false, budget_minutes: 0, phase: null, expired: false, parked: false };
  if (!record?.started_at) return { enabled: true, started: false, budget_minutes: budgetMinutes, phase: null, expired: false, parked: false };
  const budget = Number(record.budget_minutes) > 0 ? Number(record.budget_minutes) : budgetMinutes;
  const startMs = Date.parse(record.started_at);
  const { deadlines, minutes } = phaseDeadlines(startMs, budget);
  const elapsed = Math.max(0, now - startMs);
  const left = Math.max(0, budget * MINUTE - elapsed);
  const phase = now < Date.parse(deadlines.review_by) ? 'review' : now < Date.parse(deadlines.fix_by) ? 'fix' : now < Date.parse(deadlines.done_by) ? 'verify' : 'expired';
  return {
    enabled: true, started: true, budget_minutes: budget, started_at: record.started_at, elapsed_ms: elapsed, remaining_ms: left,
    phase, expired: phase === 'expired', parked: Boolean(record.parked_at), attempt: record.attempt || 1, deadlines, minutes,
  };
}

export function loadClock(root) {
  const rec = readJson(clockPath(root), null);
  return rec && typeof rec === 'object' ? rec : null;
}

/**
 * Start the clock, or return the running one (idempotent: calling it again changes nothing). A parked clock is
 * replaced by a fresh window that starts now (attempt + 1). The first clock starts at the tail start recorded in the
 * workflow history (or now when the tail has not begun). 1.11.0: a running clock that started before the current
 * tail (tailStart: a rework began a new tail) restarts at that tail's start (attempt + 1). Returns { record, created }.
 */
export function startClock(root, { state, budgetMinutes, now = Date.now() }) {
  const existing = loadClock(root);
  const first = tailStart(state);
  const newTail = Boolean(existing && !existing.parked_at && first && Date.parse(existing.started_at) < Date.parse(first));
  if (existing && !existing.parked_at && !newTail) return { record: existing, created: false };
  const record = {
    started_at: existing && !existing.parked_at ? first : existing ? new Date(now).toISOString() : (first || new Date(now).toISOString()),
    budget_minutes: budgetMinutes,
    attempt: existing ? (existing.attempt || 1) + 1 : 1,
  };
  atomicWriteJson(clockPath(root), record);
  return { record, created: true };
}

/** Mark the running clock parked (the run stopped for the developer). Returns the record, or null when none is running. */
export function parkClock(root, reason, now = Date.now()) {
  const existing = loadClock(root);
  if (!existing || existing.parked_at) return null;
  const record = { ...existing, parked_at: new Date(now).toISOString(), park_reason: String(reason || '').slice(0, 300) };
  atomicWriteJson(clockPath(root), record);
  return record;
}

/**
 * The tail as `report timing` shows it: from the first INTEGRATING/VERIFYING entry to COMPLETED (or now when it is still
 * running), against the budget. Independent of the stored clock, so it also works on workflows from before 1.10.1.
 */
export function tailTiming(state, budgetMinutes, now = new Date().toISOString()) {
  const started = tailStart(state);
  if (!started) return null;
  const done = (state?.history || []).find((h) => h && h.to === 'COMPLETED' && Date.parse(h.at) >= Date.parse(started));
  const end = done?.at ?? now;
  const elapsed = Math.max(0, Date.parse(end) - Date.parse(started));
  return {
    started_at: started, ended_at: done?.at ?? null, elapsed_ms: elapsed, budget_minutes: budgetMinutes || 0,
    within_budget: budgetMinutes ? elapsed <= budgetMinutes * MINUTE : null, running: !done,
  };
}

export { nowIso };
