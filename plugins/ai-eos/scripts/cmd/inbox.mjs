// aieos inbox [list] [--all] [--all-features] [--json]: the decisions waiting for the developer. --all-features also
// lists the open items of every other checkout (main checkout and registered worktrees), marked `[feature]`; they are
// answered in a session of that checkout, because the prompt hook records into the session's own workspace.
// aieos inbox park --kind question --category <c> --summary <text> …: the orchestrator parks a blocking
// question (parking only ever restricts: it holds work back until the developer answers).
// There is deliberately NO answer subcommand: an item is answered only by the developer typing
// /ai-eos:decide D-NNN <option> (UserPromptExpansion hook).
import { PARKABLE_CATEGORIES } from '../lib/autopilot.mjs';
import { UsageError } from '../lib/errors.mjs';
import { featureInboxes } from '../lib/features.mjs';
import { loadInbox, openItem, renderItem } from '../lib/inbox.mjs';

const PARK_USAGE = 'aieos inbox park --kind question --category security|data_loss|scope_conflict|waiver --summary <text> [--options a,b] [--recommended a] [--req REQ-001,REQ-002] [--default <text>] [--blocks T1,T2] [--json]';
const USAGE = `Usage: aieos inbox [list] [--all] [--all-features] [--json] · ${PARK_USAGE}  (answers: only the typed /ai-eos:decide D-NNN <option>)`;

const csv = (v) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);

function park({ root, flags, out }) {
  const kind = flags.kind;
  if (kind !== 'question') throw new UsageError(`Only questions can be parked from the CLI (--kind question).\nUsage: ${PARK_USAGE}`);
  const category = flags.category;
  if (!PARKABLE_CATEGORIES.includes(category)) throw new UsageError(`--category must be one of ${PARKABLE_CATEGORIES.join(', ')}.\nUsage: ${PARK_USAGE}`);
  const summary = typeof flags.summary === 'string' ? flags.summary.trim() : '';
  if (summary.length < 5) throw new UsageError(`--summary <text> (at least 5 characters) is required.\nUsage: ${PARK_USAGE}`);
  const options = csv(flags.options);
  const recommended = typeof flags.recommended === 'string' ? flags.recommended.trim() : null;
  if (recommended && options.length && !options.includes(recommended)) throw new UsageError(`--recommended must be one of --options (${options.join(', ')})`);
  const blocks = csv(flags.blocks);
  const reqs = csv(flags.req);
  const badReq = reqs.find((r) => !/^REQ-\d{3,}$/.test(r));
  if (badReq) throw new UsageError(`--req takes requirement IDs (REQ-NNN), got "${badReq}".\nUsage: ${PARK_USAGE}`);
  const assumed = typeof flags.default === 'string' ? flags.default.trim() : '';
  if (assumed && !reqs.length) throw new UsageError(`--default is recorded as an assumption on the requirements named by --req.\nUsage: ${PARK_USAGE}`);
  const item = openItem(root, {
    kind: 'question', category, summary, options, recommended,
    detail: { question: summary, category, ...(assumed ? { default: assumed } : {}) }, blocks, key: `question:${category}:${summary}`, requirement_ids: reqs,
  });
  out.print(
    `${item.reused ? 'Already parked' : 'Parked'} ${item.id} (question, ${category})${reqs.length ? `, requirements ${reqs.join(', ')}` : ''}${blocks.length ? `, blocks ${blocks.join(', ')}` : ''}. The developer answers with /ai-eos:decide ${item.id} ${recommended || '<answer>'}.`,
    { ok: true, item },
  );
  return 0;
}

export async function run({ root, args, flags, out }) {
  const [sub = 'list'] = args;
  if (sub === 'park') return park({ root, flags, out });
  if (sub !== 'list') throw new UsageError(USAGE);
  const { items } = loadInbox(root);
  const open = items.filter((i) => i.status === 'open');
  const shown = flags.all ? items : open;
  const text = open.length
    ? `${open.length} decision${open.length === 1 ? '' : 's'} waiting:\n${open.map(renderItem).join('\n')}`
    : 'Inbox empty: nothing is waiting for a decision.';
  const answered = flags.all ? items.filter((i) => i.status !== 'open').map((i) => `${i.id} [${i.kind}] ${i.summary} → ${i.answer?.option ?? i.status}`) : [];
  const body = answered.length ? `${text}\nAnswered:\n${answered.map((l) => `  ${l}`).join('\n')}` : text;
  if (!flags['all-features']) {
    out.print(body, { open: open.length, items: shown });
    return 0;
  }
  const features = featureInboxes(root).filter((f) => !f.self).map((f) => ({ name: f.name, path: f.path, items: f.items.filter((i) => i.status === 'open') }));
  const others = features.flatMap((f) => f.items.map((it) => renderItem(it, { feature: f.name, path: f.path })));
  const total = open.length + others.length;
  const otherText = others.length
    ? `\nOther features (${others.length} waiting; answer each in a session of its own checkout):\n${others.join('\n')}`
    : features.length ? '\nOther features: nothing waiting.' : '';
  out.print(`${body}${otherText}`, { open: open.length, items: shown, total_open: total, features });
  return 0;
}
