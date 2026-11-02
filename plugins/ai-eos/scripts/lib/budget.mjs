// The spending cap (1.9.0, item 7). `budget_usd` (config; `live.budget_usd` of 1.8.x as a fallback) against the
// workflow cost in engineering/.ai-eos/usage.json, which the live view writes while Claude Code runs.
//
// - 80 %: one `budget` notification (lib/notify.mjs).
// - 100 % under a valid autopilot policy: `tasks dispatch` dispatches nothing (reason `budget reached`; running
//   agents finish) and parks one inbox item, kind `budget`, options `raise` (with an amount) and `stop`.
// - Without autopilot, or without usage data, the cap only warns: it never blocks on missing data.
//
// A raise is the developer's typed answer (`/ai-eos:decide D-NNN raise 15`), recorded by the prompt hook in the
// answered inbox item (answer.raise_usd), never in ai-eos.config.json, so the model cannot raise the cap: the inbox
// is an engine record the guards protect and no aieos command answers an item.
import { activePolicy } from './autopilot.mjs';
import { loadInbox, openItem } from './inbox.mjs';
import { readJson } from './io.mjs';
import { notifyEvent } from './notify.mjs';
import { workspace } from './paths.mjs';
import { loadUsage } from './timing.mjs';

export const WARN_SHARE = 0.8;
export const BUDGET_REACHED = 'budget reached';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const usd = (v) => `$${Number(v).toFixed(2)}`;

/** The configured cap (top-level budget_usd, else live.budget_usd), or null. Pure. */
export function configBudget(config) {
  return num(config?.budget_usd) ?? num(config?.live?.budget_usd) ?? null;
}

function workflowId(root) {
  try {
    return readJson(workspace(root).state, null)?.workflow_id ?? null;
  } catch {
    return null;
  }
}

/** Budget items of this workflow (open and answered), oldest first. */
function budgetItems(root, wf) {
  return loadInbox(root).items.filter((i) => i.kind === 'budget' && (i.detail?.workflow_id ?? null) === wf);
}

/**
 * The cap in force: the configured one, or the latest developer raise for this workflow (an answered budget item
 * with answer.raise_usd). { base, limit, raised_by }.
 */
export function budgetLimit(root, config) {
  const base = configBudget(config);
  if (base === null) return { base: null, limit: null, raised_by: null };
  const raises = budgetItems(root, workflowId(root))
    .filter((i) => i.status === 'answered' && i.answer?.option === 'raise' && num(i.answer?.raise_usd) !== null)
    .sort((a, b) => String(a.answer.at).localeCompare(String(b.answer.at)));
  const last = raises.at(-1);
  return last && last.answer.raise_usd > base ? { base, limit: last.answer.raise_usd, raised_by: last.id } : { base, limit: base, raised_by: null };
}

/**
 * { limit, base, raised_by, spent, share, level, enforced, workflow_id } where level is
 * off (no cap) | no_data (no usage.json) | ok | warn (≥ 80 %) | reached (≥ 100 %). enforced: a valid autopilot policy.
 */
export function budgetStatus(root, config, { usage = undefined, enforced = undefined } = {}) {
  const { base, limit, raised_by } = budgetLimit(root, config);
  const wf = workflowId(root);
  const out = { limit, base, raised_by, spent: null, share: null, level: 'off', enforced: false, workflow_id: wf };
  if (limit === null) return out;
  let on = enforced;
  if (on === undefined) {
    try { on = Boolean(activePolicy(root)); } catch { on = false; }
  }
  out.enforced = on;
  const u = usage === undefined ? loadUsage(root) : usage;
  const spent = Number(u?.workflow?.cost_usd);
  if (!u || !Number.isFinite(spent)) return { ...out, level: 'no_data' };
  out.spent = Math.round(spent * 10000) / 10000;
  out.share = spent / limit;
  out.level = spent >= limit ? 'reached' : out.share >= WARN_SHARE ? 'warn' : 'ok';
  return out;
}

/** One line about the budget for `tasks ready|dispatch`, or null when there is nothing to say. */
export function budgetText(s) {
  if (!s || s.level === 'off' || s.level === 'ok') return null;
  if (s.level === 'no_data') return `Budget ${usd(s.limit)}: no usage recorded yet (usage.json is written by the live view), so the cap only warns`;
  const pct = Math.round(s.share * 100);
  if (s.level === 'warn') return `Budget: ${usd(s.spent)} of ${usd(s.limit)} spent (${pct} %)`;
  return `Budget reached: ${usd(s.spent)} of ${usd(s.limit)} spent (${pct} %)${s.enforced ? '' : '; not enforced without a valid autopilot policy'}`;
}

/**
 * The dispatch gate. Notifies at 80 % (once per workflow and cap). At 100 % under autopilot it refuses and, with
 * `park`, opens (or reuses) the budget item, unless the developer answered `stop` for this cap (then it stays
 * refused without a new item). Returns { refuse, reason, status, item, text }. Never throws.
 */
export function budgetGate(root, config, { park = true, usage = undefined, enforced = undefined } = {}) {
  let status;
  try {
    status = budgetStatus(root, config, { usage, enforced });
  } catch {
    return { refuse: false, reason: null, status: null, item: null, text: null };
  }
  const text = budgetText(status);
  if (status.level === 'warn' || status.level === 'reached') {
    notifyEvent(root, 'budget', {
      key: `budget:80:${status.workflow_id}:${status.limit}`,
      title: 'AI-EOS budget',
      text: `${text}. ${status.enforced ? 'Dispatch stops at 100 % and a budget decision is parked.' : 'The cap is not enforced without a valid autopilot policy.'}`,
      config,
    });
  }
  if (status.level !== 'reached' || !status.enforced) return { refuse: false, reason: null, status, item: null, text };
  const items = budgetItems(root, status.workflow_id).filter((i) => i.detail?.limit === status.limit);
  const stopped = items.find((i) => i.status === 'answered' && i.answer?.option === 'stop');
  if (stopped) {
    return { refuse: true, reason: BUDGET_REACHED, status, item: stopped, text: `${text}; the developer chose stop (${stopped.id}), so nothing more is dispatched` };
  }
  let item = items.find((i) => i.status === 'open') || null;
  if (!item && park) {
    try {
      item = openItem(root, {
        kind: 'budget',
        summary: `Budget reached: ${usd(status.spent)} of ${usd(status.limit)} spent; nothing more is dispatched (running agents finish)`,
        detail: { workflow_id: status.workflow_id, limit: status.limit, spent: status.spent, suggested: Math.ceil(status.limit * 1.5) },
        options: ['raise', 'stop'], recommended: 'stop',
        key: `budget:${status.workflow_id}:${status.limit}`, workflowId: status.workflow_id,
      });
    } catch {
      item = null;
    }
  }
  const how = item ? ` Decide: /ai-eos:decide ${item.id} raise <usd> | /ai-eos:decide ${item.id} stop` : '';
  return { refuse: true, reason: BUDGET_REACHED, status, item, text: `${text}.${how}` };
}
