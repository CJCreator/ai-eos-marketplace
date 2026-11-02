import { RuleError, UsageError } from '../lib/errors.mjs';
import { appendEvent } from '../lib/events.mjs';
import { markReviewed, reviewStatus } from '../lib/review.mjs';

const USAGE = 'Usage: aieos review pending [--json] · aieos review mark <TASK...> [--reviewer REVIEW-NNN] · aieos review status';

export async function run({ root, args, flags, out }) {
  const [sub = 'pending', ...rest] = args;
  if (sub === 'pending') {
    const s = reviewStatus(root);
    const lines = [];
    for (const p of s.pending) lines.push(`${p.task_id} ${p.agent} (${p.reason}): ${p.files.join(', ') || 'no files'}`);
    if (s.unowned.length) lines.push(`Unowned changes: ${s.unowned.join(', ')}`);
    if (!s.git) lines.push('(not a git repository: only report files are considered)');
    out.print(lines.join('\n') || 'Nothing to review: every VERIFIED task was reviewed and nothing changed since.', {
      pending: s.pending, unowned: s.unowned,
    });
    return 0;
  }
  if (sub === 'status') {
    const s = reviewStatus(root);
    const data = { verified: s.verified.length, reviewed: s.reviewed.length, pending: s.pending.length, unowned: s.unowned.length, pending_tasks: s.pending.map((p) => p.task_id) };
    out.print(`Review: ${data.reviewed} reviewed · ${data.pending} pending${data.pending ? ` (${data.pending_tasks.join(', ')})` : ''} · ${data.unowned} unowned changed file(s) · ${data.verified} VERIFIED`, data);
    return 0;
  }
  if (sub === 'mark') {
    if (!rest.length) throw new UsageError(USAGE);
    const reviewer = typeof flags.reviewer === 'string' ? flags.reviewer : null;
    const { marked, errors } = markReviewed(root, rest, { reviewer });
    if (errors.length) throw new RuleError('Cannot record the review', errors);
    appendEvent(root, 'review', { task_ids: marked.map((m) => m.task_id), reviewer });
    out.print(`Reviewed ${marked.map((m) => m.task_id).join(', ')}${reviewer ? ` by ${reviewer}` : ''}`, { ok: true, reviewer, marked });
    return 0;
  }
  throw new UsageError(USAGE);
}
