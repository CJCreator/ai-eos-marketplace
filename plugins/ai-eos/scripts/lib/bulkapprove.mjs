// Stuck approvals and one-code bulk approval. An approval (a permission, question or recovery item) that has waited
// STUCK_MINUTES is announced once, with a single one-time code. Typing `/ai-eos:decide approve-all <CODE>` answers
// exactly the items that code was issued for, each with its recommended option. Plan, budget and unblock items are
// never part of a code, and neither is a waiver question (category `waiver`): those always need the developer's own typed
// answer. Nothing here performs or stands in for `/ai-eos:decide waive`, `aieos integrate accept` or `aieos task revert`.
import { notifyEvent, newReplyCode, looksLikeCode } from './notify.mjs';
import { inboxPath, openItems } from './inbox.mjs';
import { updateJson } from './io.mjs';

export const STUCK_MINUTES = 30;
export const BULK_KINDS = ['permission', 'question', 'recovery'];
// Question categories a code never covers (a waiver of a mandatory check category is the developer's own decision).
export const BULK_EXCLUDED_CATEGORIES = ['waiver'];
/**
 * Never bulk-answered: a waiver question, and a plan-task permission item (key `plan-task:<id>`, the per-task piece of a
 * plan outside the envelope; a plan item is never bulk-answered, so neither are its pieces).
 */
export function bulkExcluded(item) {
  return BULK_EXCLUDED_CATEGORIES.includes(item?.category) || String(item?.key || '').startsWith('plan-task:');
}
const BULK_TTL_MINUTES = 240;
const EMPTY = { items: [], grants: [] };

/** Open items of the bulk kinds that have waited at least `minutes` (ids, sorted). */
export function stuckItems(root, { now = Date.now(), minutes = STUCK_MINUTES } = {}) {
  return openItems(root)
    .filter((i) => BULK_KINDS.includes(i.kind) && !bulkExcluded(i) && i.recommended && i.created_at && now - Date.parse(i.created_at) >= minutes * 60000)
    .map((i) => i.id)
    .sort();
}

/**
 * The one-time code for exactly these items. An unexpired, unused code for the same set is reused, so a repeated
 * Stop hook does not issue a new code each turn. Returns { code, expires_at, items, reused }.
 */
export function bulkCodeFor(root, ids, { now = Date.now(), ttlMinutes = BULK_TTL_MINUTES } = {}) {
  const set = [...new Set(ids.map(String))].sort();
  const sameSet = (c) => JSON.stringify([...c.items].sort()) === JSON.stringify(set);
  return updateJson(inboxPath(root), EMPTY, (data) => {
    if (!Array.isArray(data.bulk_codes)) data.bulk_codes = [];
    const live = data.bulk_codes.find((c) => !c.used_at && Date.parse(c.expires_at) > now && sameSet(c));
    if (live) return { code: live.code, expires_at: live.expires_at, items: set, reused: true };
    const taken = new Set(data.bulk_codes.map((c) => c.code));
    let code;
    do { code = newReplyCode(); } while (taken.has(code));
    const rec = {
      code, items: set, issued_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlMinutes * 60000).toISOString(), used_at: null,
    };
    data.bulk_codes.push(rec);
    return { code, expires_at: rec.expires_at, items: set, reused: false };
  });
}

/** Spend a bulk code: { ok: true, items } once, or { ok: false, reason } (unknown, used or expired). */
export function takeBulkCode(root, code, { now = Date.now() } = {}) {
  const want = String(code || '').toUpperCase();
  if (!looksLikeCode(want)) return { ok: false, reason: `${want || 'the code'} is not an approval code` };
  return updateJson(inboxPath(root), EMPTY, (data) => {
    const rec = (data.bulk_codes || []).find((c) => c.code === want);
    if (!rec) return { ok: false, reason: `no approval code ${want} in this repository (a notification from another worktree is answered there)` };
    if (rec.used_at) return { ok: false, reason: `code ${want} was already used` };
    if (Date.parse(rec.expires_at) <= now) return { ok: false, reason: `code ${want} expired` };
    rec.used_at = new Date(now).toISOString();
    // Only items of the bulk kinds that are not excluded are ever answered by a code, whatever the code names.
    const byId = new Map((data.items || []).map((i) => [i.id, i]));
    const items = rec.items.filter((id) => {
      const it = byId.get(id);
      return !it || (BULK_KINDS.includes(it.kind) && !bulkExcluded(it));
    });
    return { ok: true, items };
  });
}

/**
 * Announce stuck approvals once (deduplicated by the item set). Returns { code, ids, status } or null when nothing is
 * stuck. Never throws: a notification must not block a turn.
 */
export function notifyStuck(root, { now = Date.now(), config = null, minutes = STUCK_MINUTES } = {}) {
  try {
    const ids = stuckItems(root, { now, minutes });
    if (!ids.length) return null;
    const { code, expires_at } = bulkCodeFor(root, ids, { now });
    const status = notifyEvent(root, 'decision', {
      key: `stuck:${ids.join(',')}`,
      title: `AI-EOS: ${ids.length} approval(s) waiting ${minutes}+ minutes`,
      text: `${ids.join(', ')}: approve all with their recommended options by typing /ai-eos:decide approve-all ${code} (one use, until ${expires_at}).`,
      config,
    });
    return { code, ids, status };
  } catch {
    return null;
  }
}
