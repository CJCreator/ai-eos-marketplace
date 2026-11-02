import { RuleError, UsageError } from '../lib/errors.mjs';
import { appendEvent } from '../lib/events.mjs';
import { markReviewed, REVIEW_KINDS, reviewStatus } from '../lib/review.mjs';

const USAGE = 'Usage: aieos review pending [--kind code|security] [--json] · aieos review mark <TASK...> [--kind code|security] [--reviewer REVIEW-NNN] · aieos review status [--kind code|security]';

function kindOf(flags) {
  if (flags.kind === undefined) return 'code';
  const kind = typeof flags.kind === 'string' ? flags.kind.toLowerCase() : '';
  if (!REVIEW_KINDS.includes(kind)) throw new UsageError(`--kind must be one of: ${REVIEW_KINDS.join(', ')}\n${USAGE}`);
  return kind;
}

export async function run({ root, args, flags, out }) {
  const [sub = 'pending', ...rest] = args;
  if (sub === 'pending') {
    const kind = kindOf(flags);
    const s = reviewStatus(root, { kind });
    const lines = [];
    for (const p of s.pending) lines.push(`${p.task_id} ${p.agent} (${p.reason}): ${p.files.join(', ') || 'no files'}`);
    if (s.unowned.length) lines.push(`Unowned changes: ${s.unowned.join(', ')}`);
    if (!s.git) lines.push('(not a git repository: only report files are considered)');
    out.print(lines.join('\n') || `Nothing to review (${kind}): every VERIFIED task was reviewed and nothing changed since.`, {
      kind, pending: s.pending, unowned: s.unowned,
    });
    return 0;
  }
  if (sub === 'status') {
    const kind = kindOf(flags);
    const s = reviewStatus(root, { kind });
    const data = { kind, verified: s.verified.length, reviewed: s.reviewed.length, pending: s.pending.length, unowned: s.unowned.length, pending_tasks: s.pending.map((p) => p.task_id) };
    out.print(`Review (${kind}): ${data.reviewed} reviewed · ${data.pending} pending${data.pending ? ` (${data.pending_tasks.join(', ')})` : ''} · ${data.unowned} unowned changed file(s) · ${data.verified} VERIFIED`, data);
    return 0;
  }
  if (sub === 'mark') {
    const kind = kindOf(flags);
    if (!rest.length) throw new UsageError(USAGE);
    const reviewer = typeof flags.reviewer === 'string' ? flags.reviewer : null;
    const { marked, errors } = markReviewed(root, rest, { reviewer, kind });
    if (errors.length) throw new RuleError('Cannot record the review', errors);
    appendEvent(root, 'review', { task_ids: marked.map((m) => m.task_id), reviewer, kind });
    out.print(`Reviewed (${kind}) ${marked.map((m) => m.task_id).join(', ')}${reviewer ? ` by ${reviewer}` : ''}`, { ok: true, kind, reviewer, marked });
    return 0;
  }
  throw new UsageError(USAGE);
}
