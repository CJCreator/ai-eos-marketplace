import { loadConfig, reviewRequired } from '../lib/config.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { appendEvent } from '../lib/events.mjs';
import { openItem } from '../lib/inbox.mjs';
import { describeSlices, markReviewed, pendingScope, REVIEW_KINDS, reviewMinPending, reviewStatus, securityReviewNeeded, sliceScope } from '../lib/review.mjs';
import { loadPlan } from '../lib/plan.mjs';
import { loadState } from '../lib/state.mjs';
import { clockStatus, loadClock, parkClock, startClock, verifyBudgetMinutes } from '../lib/verifyclock.mjs';

const USAGE = 'Usage: aieos review pending [--kind code|security] [--slices N] [--stage incremental|final] [--json] · aieos review mark <TASK...> [--kind code|security] [--reviewer REVIEW-NNN] [--reason skipped-low-risk] · aieos review status [--kind code|security] · aieos review clock [--start | --park --reason <text>] [--json]';
const hhmmss = (iso) => (iso ? new Date(iso).toISOString().slice(11, 19) : '—');
const mmss = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`; };

const PHASE_TEXT = {
  review: (s) => `review phase: reviewers report by ${hhmmss(s.deadlines.review_by)} UTC (${s.minutes.review} min; a partial report is fine) while the mandatory checks run`,
  fix: (s) => `fix phase: correct confirmed blocker/major findings, all in one message, done by ${hhmmss(s.deadlines.fix_by)} UTC; do not fix minor or info findings in this window`,
  verify: (s) => `verify phase: re-run the stale checks together with the delta review, then the gate, by ${hhmmss(s.deadlines.done_by)} UTC`,
  expired: () => 'EXPIRED: start no new review or correction. Finish only what is already running; if a blocker is still open, park the run (`aieos review clock --park --reason "<what is open>"`) and stop for the developer; if nothing blocks the gate, run it',
};

/** `aieos review clock`: the 20-minute (verify_budget_minutes) window for the final review, checks, corrections and gate. */
function clockCommand({ root, flags, out }) {
  const { config } = loadConfig(root);
  const budget = verifyBudgetMinutes(config);
  if (flags.park) {
    const reason = typeof flags.reason === 'string' ? flags.reason : '';
    if (!reason) throw new UsageError(`--park needs --reason "<what is still open>"\n${USAGE}`);
    const parked = parkClock(root, reason);
    if (!parked) throw new RuleError('There is no running verify clock to park (start it with `aieos review clock --start`, or it is already parked).');
    // The developer sees the park in the inbox; answering `continue` is what starts the fresh window.
    const item = openItem(root, { kind: 'other', summary: `verify clock expired: ${parked.park_reason}`.slice(0, 400), detail: { attempt: parked.attempt || 1, budget_minutes: parked.budget_minutes }, options: ['continue'], blocks: [] });
    appendEvent(root, 'clock', { action: 'parked', reason: parked.park_reason, attempt: parked.attempt || 1, item: item.id });
    const data = { ok: true, parked: true, reason: parked.park_reason, item: item.id, ...clockStatus({ record: parked, budgetMinutes: budget }) };
    out.print(`Verify clock parked (${parked.park_reason}) as ${item.id}. Report what is open and the command to continue (\`/ai-eos:go\` starts a fresh window).`, data);
    return 0;
  }
  if (flags.start && budget) {
    const { record, created } = startClock(root, { state: loadState(root), budgetMinutes: budget });
    if (created) appendEvent(root, 'clock', { action: 'started', budget_minutes: budget, attempt: record.attempt || 1 });
  }
  const status = clockStatus({ record: loadClock(root), budgetMinutes: budget });
  let text;
  if (!status.enabled) text = 'Verify clock: off (verify_budget_minutes is 0). No deadlines apply to the final review and checks.';
  else if (!status.started) text = `Verify clock: not started (budget ${status.budget_minutes} min). Run \`aieos review clock --start\` when the final review and checks begin.`;
  else text = `Verify clock: ${mmss(status.elapsed_ms)} of ${status.budget_minutes} min used, ${mmss(status.remaining_ms)} left${status.parked ? ' (parked)' : ''}. ${PHASE_TEXT[status.phase](status)}.`;
  out.print(text, { ok: true, ...status });
  return 0;
}
export const SKIP_REASON = 'skipped-low-risk';

/** Pending code-review tasks that carry the review-required flag (P2, critical or review_required): the review is due for them at once. */
function reviewRequiredPending(root, config, pending) {
  if (!pending.length) return [];
  const { plan } = loadPlan(root);
  const state = loadState(root);
  const required = new Set((plan?.tasks || []).filter((t) => reviewRequired(t, config, state.tasks?.[t.task_id])).map((t) => t.task_id));
  return pending.filter((p) => required.has(p.task_id)).map((p) => p.task_id);
}

function kindOf(flags) {
  if (flags.kind === undefined) return 'code';
  const kind = typeof flags.kind === 'string' ? flags.kind.toLowerCase() : '';
  if (!REVIEW_KINDS.includes(kind)) throw new UsageError(`--kind must be one of: ${REVIEW_KINDS.join(', ')}\n${USAGE}`);
  return kind;
}

// incremental (default): tasks not yet reviewed; final: also the tasks whose only record is a skipped review.
function stageOf(flags) {
  if (flags.stage === undefined) return 'incremental';
  const stage = typeof flags.stage === 'string' ? flags.stage.toLowerCase() : '';
  if (!['incremental', 'final'].includes(stage)) throw new UsageError(`--stage must be incremental or final\n${USAGE}`);
  return stage;
}

function slicesOf(flags) {
  if (flags.slices === undefined) return null;
  const n = Number(flags.slices);
  if (!Number.isInteger(n) || n < 1 || n > 50) throw new UsageError(`--slices must be a whole number from 1 to 50\n${USAGE}`);
  return n;
}

export async function run({ root, args, flags, out }) {
  const [sub = 'pending', ...rest] = args;
  if (sub === 'pending') {
    const kind = kindOf(flags);
    const stage = stageOf(flags);
    const final = stage === 'final';
    const slices = slicesOf(flags);
    const { config } = loadConfig(root);
    const s = reviewStatus(root, { kind, final });
    const minPending = reviewMinPending(config);
    const empty = s.pending.length === 0 && s.unowned.length === 0;
    const flagged = kind === 'code' ? reviewRequiredPending(root, config, s.pending) : [];
    const data = {
      kind, stage, pending: s.pending, unowned: s.unowned,
      min_pending: minPending, due: flagged.length > 0 || s.pending.length >= minPending,
      review_required: flagged,
      needed: !empty, reason: empty ? 'nothing to review' : null,
    };
    const lines = [];
    if (flagged.length) lines.push(`Review required (P2, critical or review_required): ${flagged.join(', ')}`);
    for (const p of s.pending) lines.push(`${p.task_id} ${p.agent} (${p.reason}): ${p.files.join(', ') || 'no files'}`);
    if (s.unowned.length) lines.push(`Unowned changes: ${s.unowned.join(', ')}`);
    if (!s.git) lines.push('(not a git repository: only report files are considered)');
    // Security review only where it is needed (the final review always runs).
    if (kind === 'security' && !final && !empty) {
      const files = [...new Set([...s.pending.flatMap((p) => p.files), ...s.unowned])];
      const risk = securityReviewNeeded(root, { task_ids: s.pending.map((p) => p.task_id), files }, { config });
      data.needed = risk.needed;
      data.reason = risk.reason;
      data.risk = { sensitive: risk.sensitive, p2_tasks: risk.p2_tasks, regulated: risk.regulated };
      if (risk.needed) {
        lines.push(`Security review needed (${risk.reason}).`);
      } else {
        data.skip_reason = SKIP_REASON;
        const ids = s.pending.map((p) => p.task_id);
        lines.push(`Security review not needed (${risk.reason}). Record it: aieos review mark ${ids.join(' ')} --kind security --reason ${SKIP_REASON}`);
      }
    }
    if (slices !== null) {
      const scope = pendingScope(root, { kind, final, config });
      const parts = describeSlices(root, scope, sliceScope(scope, slices), { kind, config, final });
      data.slices = parts;
      data.slice_count = parts.length;
      data.scope = { files: scope.files.length, lines: scope.lines, sensitive: scope.sensitive, base: scope.base };
      for (const p of parts) {
        const who = [...p.task_ids, ...(p.unowned.length ? ['unowned changes'] : [])].join(', ');
        const sens = p.sensitive.length ? `, sensitive: ${p.sensitive.join(', ')}` : '';
        lines.push(`Slice ${p.index}/${parts.length}: ${who} (${p.lines} line(s), ${p.files.length} file(s)${sens}) -> ${p.model}${p.needed ? '' : ` [skip: ${p.needed_reason}]`}`);
      }
    }
    out.print(lines.join('\n') || `Nothing to review (${kind}): every VERIFIED task was reviewed and nothing changed since.`, data);
    return 0;
  }
  if (sub === 'status') {
    const kind = kindOf(flags);
    const { config } = loadConfig(root);
    const s = reviewStatus(root, { kind });
    const min = reviewMinPending(config);
    const data = {
      kind, verified: s.verified.length, reviewed: s.reviewed.length, skipped: s.skipped.length, pending: s.pending.length, unowned: s.unowned.length,
      pending_tasks: s.pending.map((p) => p.task_id), min_pending: min, due: s.pending.length >= min,
    };
    out.print(`Review (${kind}): ${data.reviewed} reviewed${data.skipped ? ` (${data.skipped} skipped as low risk)` : ''} · ${data.pending} pending${data.pending ? ` (${data.pending_tasks.join(', ')})` : ''} · ${data.unowned} unowned changed file(s) · ${data.verified} VERIFIED`, data);
    return 0;
  }
  if (sub === 'mark') {
    const kind = kindOf(flags);
    if (!rest.length) throw new UsageError(USAGE);
    if (flags.reason === true || flags.reason === '') throw new UsageError(`--reason needs a value, for example --reason ${SKIP_REASON}\n${USAGE}`);
    const reviewer = typeof flags.reviewer === 'string' ? flags.reviewer : null;
    const reason = typeof flags.reason === 'string' ? flags.reason : null;
    const { marked, errors } = markReviewed(root, rest, { reviewer, kind, reason });
    if (errors.length) throw new RuleError('Cannot record the review', errors);
    appendEvent(root, 'review', { task_ids: marked.map((m) => m.task_id), reviewer, kind, ...(reason ? { reason } : {}) });
    out.print(`${reason && !reviewer ? 'Recorded without a reviewer' : 'Reviewed'} (${kind}) ${marked.map((m) => m.task_id).join(', ')}${reviewer ? ` by ${reviewer}` : ''}${reason ? ` (${reason})` : ''}`, { ok: true, kind, reviewer, reason, marked });
    return 0;
  }
  if (sub === 'clock') return clockCommand({ root, flags, out });
  throw new UsageError(USAGE);
}
