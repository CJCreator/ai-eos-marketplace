// Decision inbox (autopilot): everything that genuinely needs the developer waits here as one item,
// answered only by the developer typing `/ai-eos:decide D-NNN <option>` (UserPromptExpansion hook).
// There is no CLI path to answer an item; `aieos inbox` only lists.
//
// engineering/.ai-eos/inbox.json: { "items": [ { id, kind, summary, detail, options[], recommended, blocks[], key,
//   category (questions), created_at, status: "open" | "answered", answer: { option, text, by, at } | null, grant: { key, used_at } | null } ] }
//
// kinds: permission (a parked guard ask; answering "allow" grants a one-shot allow for the exact command/path),
//        plan (approve records the plan approval), recovery (reopen gives a new attempt budget),
//        question (the answer is written to requirements.md), unblock (leave BLOCKED/FAILED).
import { appendEvent } from './events.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';

const EMPTY = { items: [] };
export const INBOX_KINDS = ['permission', 'plan', 'recovery', 'question', 'unblock', 'other'];
export const DEFAULT_OPTIONS = {
  permission: ['allow', 'deny'],
  plan: ['approve', 'reject'],
  recovery: ['reopen', 'leave'],
  unblock: ['unblock', 'leave'],
  question: [],
  other: ['ok'],
};
// Options of a permission item that grant the one-shot allow.
const GRANTING = new Set(['allow', 'approve', 'yes']);
export const ITEM_ID = /^D-[0-9]{3,}$/;

export function inboxPath(root) {
  return `${workspace(root).dot}/inbox.json`;
}

export function loadInbox(root) {
  try {
    const data = readJson(inboxPath(root), structuredClone(EMPTY));
    return { items: Array.isArray(data?.items) ? data.items : [] };
  } catch {
    return structuredClone(EMPTY);
  }
}

export function openItems(root) {
  return loadInbox(root).items.filter((i) => i.status === 'open');
}

export function getItem(root, id) {
  return loadInbox(root).items.find((i) => i.id === id) || null;
}

function nextId(items) {
  const max = items.reduce((m, i) => Math.max(m, Number(/^D-(\d+)$/.exec(i.id || '')?.[1] || 0)), 0);
  return `D-${String(max + 1).padStart(3, '0')}`;
}

function event(root, type, fields) {
  try { appendEvent(root, type, fields); } catch { /* events are best effort */ }
}

/**
 * Open (park) an item. An open item with the same `key` is reused (its blocks are merged), so a guard
 * that parks the same command twice does not flood the inbox. Returns the item (with `reused: true`
 * when it already existed).
 */
export function openItem(root, { kind = 'other', summary, detail = null, options, recommended = null, blocks = [], key = null, category = null } = {}) {
  if (!INBOX_KINDS.includes(kind)) throw new Error(`Unknown inbox item kind "${kind}" (${INBOX_KINDS.join(', ')})`);
  if (!summary || typeof summary !== 'string') throw new Error('An inbox item needs a summary');
  const opts = Array.isArray(options) && options.length ? options.map(String) : DEFAULT_OPTIONS[kind];
  const result = updateJson(inboxPath(root), EMPTY, (data) => {
    if (!Array.isArray(data.items)) data.items = [];
    if (key) {
      const existing = data.items.find((i) => i.status === 'open' && i.key === key);
      if (existing) {
        existing.blocks = [...new Set([...(existing.blocks || []), ...(blocks || [])])];
        return { item: structuredClone(existing), reused: true };
      }
    }
    const item = {
      id: nextId(data.items), kind, summary, detail, options: opts,
      recommended: recommended ?? (opts[0] || null), blocks: [...new Set(blocks || [])], key,
      created_at: nowIso(), status: 'open', answer: null, grant: null,
    };
    // A question's category (security | data_loss | scope_conflict): autopilot's evaluatePlan treats an open
    // question whose category is in autopilot.questions.ask as blocking plan auto-approval.
    if (category) item.category = String(category);
    data.items.push(item);
    return { item: structuredClone(item), reused: false };
  });
  if (!result.reused) event(root, 'inbox_open', { id: result.item.id, kind, summary, blocks: result.item.blocks });
  return { ...result.item, reused: result.reused };
}

/**
 * Answer an open item. `option` must be one of its options, except for a question (free text is the answer).
 * A permission item answered with allow records a one-shot grant for its key. Returns the answered item.
 */
export function answerItem(root, id, option, { by = null, text = null } = {}) {
  const item = updateJson(inboxPath(root), EMPTY, (data) => {
    const it = (data.items || []).find((i) => i.id === id);
    if (!it) throw new Error(`Unknown inbox item ${id}`);
    if (it.status !== 'open') throw new Error(`${id} is already ${it.status}`);
    const chosen = String(option ?? '').trim();
    if (!chosen) throw new Error(`${id} needs an answer (${(it.options || []).join(' | ') || 'free text'})`);
    const match = (it.options || []).find((o) => o.toLowerCase() === chosen.toLowerCase());
    if (!match && it.kind !== 'question') throw new Error(`${id} options are ${(it.options || []).join(' | ')} (got "${chosen}")`);
    it.status = 'answered';
    it.answer = { option: match || chosen, text: text ?? null, by, at: nowIso() };
    if (it.kind === 'permission' && it.key && GRANTING.has(String(match || '').toLowerCase())) it.grant = { key: it.key, used_at: null };
    return structuredClone(it);
  });
  event(root, 'inbox_answer', { id, kind: item.kind, option: item.answer.option, by });
  return item;
}

/**
 * Use the one-shot grant for `key`, if an answered item holds an unused one. Returns the item id that
 * granted it, or null.
 */
export function consumeGrant(root, key) {
  if (!key) return null;
  const file = inboxPath(root);
  // Cheap read first: most guard calls have no grant to consume and must not take the lock.
  const pending = loadInbox(root).items.some((i) => i.grant && i.grant.key === key && !i.grant.used_at);
  if (!pending) return null;
  return updateJson(file, EMPTY, (data) => {
    const it = (data.items || []).find((i) => i.grant && i.grant.key === key && !i.grant.used_at);
    if (!it) return null;
    it.grant.used_at = nowIso();
    return it.id;
  });
}

/** Tasks held back by open items: { task_id: [D-NNN, ...] }. */
export function parkedTasks(root) {
  const out = {};
  for (const it of openItems(root)) {
    for (const t of it.blocks || []) (out[t] ||= []).push(it.id);
  }
  return out;
}

/** One line per open item for status and the CLI listing. */
export function renderItem(it) {
  const opts = (it.options || []).map((o) => (o === it.recommended ? `${o} (recommended)` : o)).join(' | ') || 'free-text answer';
  const blocks = it.blocks?.length ? ` · blocks ${it.blocks.join(', ')}` : '';
  return `${it.id} [${it.kind}${it.category ? `:${it.category}` : ''}] ${it.summary}${blocks}\n    options: ${opts} → /ai-eos:decide ${it.id} ${it.recommended || '<answer>'}`;
}
