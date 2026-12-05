// Decision inbox (autopilot): everything that genuinely needs the developer waits here as one item,
// answered only by the developer typing `/ai-eos:decide D-NNN <option>` (UserPromptExpansion hook).
// There is no CLI path to answer an item; `aieos inbox` only lists.
//
// engineering/.ai-eos/inbox.json: { "items": [ { id, kind, summary, detail, options[], recommended, blocks[], key,
//   category (questions), similar (permission: { category, scope } | null), workflow_id, created_at,
//   status: "open" | "answered", answer: { option, text, by, at, raise_usd? } | null, grant: { key, used_at } | null,
//   requirement_ids[] (questions: the requirements it concerns; plan submit blocks the tasks tracing to them),
//   reply: { code, issued_at, expires_at } (only when a notification went out, lib/notify.mjs) } ],
//   "bulk_codes": [ { code, items[], issued_at, expires_at, used_at } ] (one-time approve-all codes, lib/bulkapprove.mjs),
//   "grants": [ { id: "G-NNN", from_item, category, scope, workflow_id, created_at, uses, last_used_at } ] }
//
// allow-similar (feature-scoped grants): a parked permission item whose concern has a `similar` descriptor
// offers a third option, allow-similar. Answering it records a grant in grants[] that allows later asks of the
// same category and scope (dependency: same ecosystem, any package; off_plan/removal: inside the same
// directory; command categories: the same first two words) while the workflow_id is unchanged, so it expires
// when the workflow is archived or a new one starts. Every use is counted and logged (event grant_used).
//
// kinds: permission (a parked guard ask; answering "allow" grants a one-shot allow for the exact command/path),
//        plan (approve records the plan approval), recovery (reopen gives a new attempt budget),
//        question (the answer is written to requirements.md), unblock (leave BLOCKED/FAILED),
//        budget (the spending cap was reached under autopilot: raise <usd> records a higher cap for this workflow
//        in the answer, stop keeps dispatch stopped; lib/budget.mjs),
//        environment (a check failed for a reason outside the code, e.g. a missing command or a network error: fixed
//        means the environment was repaired and the check is re-run, leave keeps the failure; lib/checks.mjs).
import { appendEvent } from './events.mjs';
import { nowIso, readJson, updateJson } from './io.mjs';
import { loadLocks, removeLock } from './locks.mjs';
import { notifyItem } from './notify.mjs';
import { workspace } from './paths.mjs';
import { loadState, setTaskState, taskState } from './state.mjs';

const EMPTY = { items: [], grants: [] };
// Workflow states in which answered items free their blocked tasks.
export const RUNNABLE_STATES = ['READY', 'IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING'];
// Answers that refuse the work an item holds back. A refused item keeps its tasks out of dispatch.
export const REFUSALS = new Set(['deny', 'reject', 'leave', 'stop']);
export const INBOX_KINDS = ['permission', 'plan', 'recovery', 'question', 'unblock', 'budget', 'environment', 'other'];
const DEFAULT_OPTIONS = {
  permission: ['allow', 'deny'],
  plan: ['approve', 'reject'],
  recovery: ['reopen', 'leave'],
  unblock: ['unblock', 'leave'],
  budget: ['raise', 'stop'],
  environment: ['fixed', 'leave'],
  question: [],
  other: ['ok'],
};
// Options of a permission item that grant the one-shot allow.
const GRANTING = new Set(['allow', 'approve', 'yes', 'allow-similar']);
export const SIMILAR_OPTION = 'allow-similar';
// Categories that never get a `similar` descriptor (allow/deny only): plan changes, unclassified asks,
// migrations and bulk or irreversible deletions, where "the same kind again" is not a safe generalisation.
export const NO_SIMILAR = new Set([
  'other', 'replan', 'p2:migration', 'migration_destructive', 'shred', 'bulk_delete', 'bulk_write', 'pipe_delete',
  'rsync_delete',
]);
export const ITEM_ID = /^D-[0-9]{3,}$/;

export function inboxPath(root) {
  return `${workspace(root).dot}/inbox.json`;
}

export function loadInbox(root) {
  try {
    const data = readJson(inboxPath(root), structuredClone(EMPTY));
    return { items: Array.isArray(data?.items) ? data.items : [], grants: Array.isArray(data?.grants) ? data.grants : [] };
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
 * Open (park) an item. An open item with the same `key` is reused (its blocks and requirement_ids are merged), so a
 * guard that parks the same command twice does not flood the inbox. `requirement_ids` names the requirements a
 * question concerns: plan submit blocks the tasks that trace to them. Returns the item (with `reused: true`
 * when it already existed).
 */
export function openItem(root, { kind = 'other', summary, detail = null, options, recommended = null, blocks = [], key = null, category = null, similar = null, workflowId = null, requirement_ids = null } = {}) {
  if (!INBOX_KINDS.includes(kind)) throw new Error(`Unknown inbox item kind "${kind}" (${INBOX_KINDS.join(', ')})`);
  if (!summary || typeof summary !== 'string') throw new Error('An inbox item needs a summary');
  const opts = Array.isArray(options) && options.length ? options.map(String) : DEFAULT_OPTIONS[kind];
  const reqs = [...new Set((requirement_ids || []).map(String))];
  const result = updateJson(inboxPath(root), EMPTY, (data) => {
    if (!Array.isArray(data.items)) data.items = [];
    if (key) {
      const existing = data.items.find((i) => i.status === 'open' && i.key === key);
      if (existing) {
        existing.blocks = [...new Set([...(existing.blocks || []), ...(blocks || [])])];
        if (reqs.length) existing.requirement_ids = [...new Set([...(existing.requirement_ids || []), ...reqs])];
        return { item: structuredClone(existing), reused: true };
      }
    }
    const item = {
      id: nextId(data.items), kind, summary, detail, options: opts,
      recommended: recommended ?? (opts[0] || null), blocks: [...new Set(blocks || [])], key,
      created_at: nowIso(), status: 'open', answer: null, grant: null,
    };
    // A question's category (security | data_loss | scope_conflict | waiver): an open
    // question parks the tasks of its requirements (plan submit); only a `waiver` question blocks the whole plan.
    if (category) item.category = String(category);
    // allow-similar: the descriptor a feature-scoped grant is built from, and the workflow it was parked in.
    if (similar) item.similar = structuredClone(similar);
    if (workflowId) item.workflow_id = String(workflowId);
    if (reqs.length) item.requirement_ids = reqs;
    data.items.push(item);
    return { item: structuredClone(item), reused: false };
  });
  if (!result.reused) {
    event(root, 'inbox_open', { id: result.item.id, kind, summary, blocks: result.item.blocks });
    // Notify outside the terminal (no-op without notify channels); the reply code it carries is kept on the item.
    const reply = notifyItem(root, result.item);
    if (reply) {
      try {
        updateJson(inboxPath(root), EMPTY, (data) => {
          const it = (data.items || []).find((i) => i.id === result.item.id);
          if (it) it.reply = reply;
        });
        result.item.reply = reply;
      } catch { /* the notification went out without a code on record: the answer just omits the code */ }
    }
  }
  return { ...result.item, reused: result.reused };
}

/**
 * Answer an open item. `option` must be one of its options, except for a question (free text is the answer).
 * A permission item answered with allow records a one-shot grant for its key; allow-similar also records a
 * feature-scoped grant (grants[]) from the item's `similar` descriptor, bound to `workflowId` (the current
 * workflow). Returns the answered item (with `feature_grant` when one was recorded).
 */
export function answerItem(root, id, option, { by = null, text = null, workflowId = null, raiseUsd = null } = {}) {
  const item = updateJson(inboxPath(root), EMPTY, (data) => {
    const it = (data.items || []).find((i) => i.id === id);
    if (!it) throw new Error(`Unknown inbox item ${id}`);
    if (it.status !== 'open') throw new Error(`${id} is already ${it.status}`);
    const chosen = String(option ?? '').trim();
    if (!chosen) throw new Error(`${id} needs an answer (${(it.options || []).join(' | ') || 'free text'})`);
    const match = (it.options || []).find((o) => o.toLowerCase() === chosen.toLowerCase());
    if (!match && it.kind !== 'question') throw new Error(`${id} options are ${(it.options || []).join(' | ')} (got "${chosen}")`);
    let featureGrant = null;
    if (it.kind === 'permission' && String(match || '').toLowerCase() === SIMILAR_OPTION) {
      if (!it.similar?.category || !it.similar?.scope) throw new Error(`${id} has no similar-kind descriptor; answer allow or deny`);
      if (!workflowId) throw new Error(`${id}: there is no current workflow to scope allow-similar to; answer allow or deny`);
      if (it.workflow_id && it.workflow_id !== String(workflowId)) throw new Error(`${id} was parked in workflow ${it.workflow_id}, not the current ${workflowId}; answer allow or deny`);
      if (!Array.isArray(data.grants)) data.grants = [];
      featureGrant = {
        id: nextGrantId(data.grants), from_item: id, category: it.similar.category, scope: structuredClone(it.similar.scope),
        workflow_id: String(workflowId), created_at: nowIso(), uses: 0, last_used_at: null,
      };
      data.grants.push(featureGrant);
    }
    it.status = 'answered';
    it.answer = { option: match || chosen, text: text ?? null, by, at: nowIso() };
    if (it.kind === 'budget' && raiseUsd !== null) it.answer.raise_usd = raiseUsd;
    if (it.kind === 'permission' && it.key && GRANTING.has(String(match || '').toLowerCase())) it.grant = { key: it.key, used_at: null };
    if (featureGrant) it.feature_grant = featureGrant.id;
    return { ...structuredClone(it), feature_grant: featureGrant ? structuredClone(featureGrant) : null };
  });
  event(root, 'inbox_answer', { id, kind: item.kind, option: item.answer.option, by, ...(item.feature_grant ? { grant_id: item.feature_grant.id } : {}) });
  // The answer frees the tasks the item held back (or keeps them held when it refuses the work).
  const { freed, held, deferred } = freeBlockedTasks(root, item);
  // Outside a runnable workflow nothing is freed yet: the item remembers which BLOCKED tasks wait for it (with the
  // length of their history, so a task that moves in between is left alone), and applyDeferredAnswers frees them
  // when the workflow becomes runnable again.
  if (deferred.length) {
    let state = null;
    try { state = loadState(root); } catch { /* recorded without history below */ }
    const marks = deferred.map((t) => ({ task_id: t, history: state?.tasks?.[t]?.history?.length ?? 0 }));
    updateJson(inboxPath(root), EMPTY, (data) => {
      const it = (data.items || []).find((i) => i.id === id);
      if (it) it.deferred = marks;
    });
    item.deferred = marks;
  }
  return { ...item, freed_tasks: freed, held_tasks: held, deferred_tasks: deferred };
}

/**
 * Apply an answered item to the tasks in its `blocks`. A BLOCKED task goes to READY, with a reason that names the
 * item, while the workflow is runnable (RUNNABLE_STATES) and the answer does not refuse the work. A task the recovery
 * engine blocked is left alone (it needs `/ai-eos:decide reopen`). A refused item sets its PENDING or READY tasks to
 * BLOCKED, so they stay out of dispatch. Appends an `unblock` event with the freed task ids. Returns { freed, held,
 * deferred } (`deferred`: BLOCKED tasks not freed only because the workflow is not runnable; see applyDeferredAnswers).
 */
export function freeBlockedTasks(root, item) {
  const none = { freed: [], held: [], deferred: [] };
  const blocks = [...new Set(item?.blocks || [])];
  if (!blocks.length || item?.status !== 'answered') return none;
  let state;
  try { state = loadState(root); } catch { return none; }
  if (!state) return none;
  const option = String(item.answer?.option ?? '');
  const refused = REFUSALS.has(option.toLowerCase());
  const why = `${item.id} answered "${option}"`;
  const freed = [];
  const held = [];
  const deferred = [];
  for (const taskId of blocks) {
    const current = taskState(state, taskId);
    try {
      if (refused) {
        if (['PENDING', 'READY'].includes(current)) {
          setTaskState(root, taskId, 'BLOCKED', { actor: 'engine:task', reason: `${why}: the work stays blocked` });
          held.push(taskId);
        }
      } else if (current === 'BLOCKED') {
        if (state.tasks?.[taskId]?.history?.at(-1)?.actor === 'engine:recovery') continue;
        if (!RUNNABLE_STATES.includes(state.state)) {
          deferred.push(taskId);
          continue;
        }
        unblockTask(root, taskId, `${why}: unblocked`);
        freed.push(taskId);
      }
    } catch { /* an illegal move is left alone; the task keeps its state */ }
  }
  if (freed.length) event(root, 'unblock', { item: item.id, tasks: freed });
  return { freed, held, deferred };
}

/** BLOCKED -> READY by an answer. A lock the task still holds is a zombie (it is not running): it goes too. */
function unblockTask(root, taskId, reason) {
  setTaskState(root, taskId, 'READY', { actor: 'engine:inbox', reason });
  try {
    if (loadLocks(root).locks.some((l) => l.task_id === taskId)) removeLock(root, taskId, { action: 'zombie' });
  } catch { /* the next sweep drops it */ }
}

/**
 * Apply the answers given while the workflow was not runnable (answerItem records them as `deferred` on the item).
 * Called by setWorkflowState (lib/state.mjs) whenever the workflow enters a runnable state from a non-runnable one:
 * every path back to work goes through that transition. A deferred task goes back to READY when it is still BLOCKED
 * and has not moved since the answer, no open item holds it, and no answered item that names it refused the work.
 * Clears the marks it looked at. Returns the freed task ids.
 */
export function applyDeferredAnswers(root) {
  const pending = loadInbox(root).items.filter((i) => i.status === 'answered' && Array.isArray(i.deferred) && i.deferred.length);
  if (!pending.length) return [];
  let state;
  try { state = loadState(root); } catch { return []; }
  if (!state || !RUNNABLE_STATES.includes(state.state)) return [];
  const items = loadInbox(root).items;
  const parked = parkedTasks(root);
  const refusedFor = (taskId) => items.some((i) => i.status === 'answered' && (i.blocks || []).includes(taskId) && REFUSALS.has(String(i.answer?.option ?? '').toLowerCase()));
  const freed = [];
  for (const item of pending) {
    const tasks = [];
    if (!REFUSALS.has(String(item.answer?.option ?? '').toLowerCase())) {
      for (const mark of item.deferred) {
        const entry = loadState(root).tasks?.[mark.task_id];
        if (entry?.state !== 'BLOCKED' || (entry.history?.length ?? 0) !== mark.history) continue;
        if (parked[mark.task_id] || refusedFor(mark.task_id)) continue;
        try {
          unblockTask(root, mark.task_id, `${item.id} answered "${item.answer.option}" while the workflow was not runnable: unblocked`);
          tasks.push(mark.task_id);
        } catch { /* an illegal move is left alone */ }
      }
    }
    updateJson(inboxPath(root), EMPTY, (data) => {
      const it = (data.items || []).find((i) => i.id === item.id);
      if (it) delete it.deferred;
    });
    if (tasks.length) event(root, 'unblock', { item: item.id, tasks, deferred: true });
    freed.push(...tasks);
  }
  return freed;
}

/** Replace an item's blocks (plan submit links questions to the tasks of their requirements). */
export function setItemBlocks(root, id, blocks) {
  return updateJson(inboxPath(root), EMPTY, (data) => {
    const it = (data.items || []).find((i) => i.id === id);
    if (!it) return null;
    it.blocks = [...new Set((blocks || []).map(String))];
    return structuredClone(it);
  });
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

function nextGrantId(grants) {
  const max = grants.reduce((m, g) => Math.max(m, Number(/^G-(\d+)$/.exec(g.id || '')?.[1] || 0)), 0);
  return `G-${String(max + 1).padStart(3, '0')}`;
}

// ---------------------------------------------------------------- allow-similar

/**
 * The first two words of a command: leading `VAR=value` assignments and `cd <dir> &&|;` prefixes are
 * skipped, so `cd web && npm run build` has the head "npm run". Returns null for an empty command.
 */
export function commandHead(command) {
  let words = String(command ?? '').trim().split(/\s+/).filter(Boolean);
  for (;;) {
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words = words.slice(1);
    if (words[0] === 'cd' && words.length > 2 && ['&&', ';'].includes(words[2])) { words = words.slice(3); continue; }
    if (words[0] === 'cd' && words.length > 1 && /(&&|;)$/.test(words[1])) { words = words.slice(2); continue; }
    break;
  }
  const head = words.slice(0, 2).map((w) => w.replace(/(&&|;|\|)+$/, '')).filter(Boolean);
  return head.length ? head.join(' ') : null;
}

function cleanRel(p) {
  const rel = String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..') || /[*?[{]/.test(rel)) return null;
  return rel;
}

/** The deepest directory holding every path ('' for the project root), or null for an unusable path. */
function commonDir(paths) {
  const dirs = [];
  for (const p of paths) {
    const rel = cleanRel(p);
    if (!rel) return null;
    dirs.push(rel.split('/').slice(0, -1));
  }
  if (!dirs.length) return null;
  let common = dirs[0];
  for (const d of dirs.slice(1)) {
    let i = 0;
    while (i < common.length && i < d.length && common[i] === d[i]) i += 1;
    common = common.slice(0, i);
  }
  return common.join('/');
}

const PATH_CATEGORIES = new Set(['off_plan', 'removal']);

/**
 * The `similar` descriptor of one ask concern ({ category, reason, paths, packages, ecosystem }), or null:
 *   - p2:dependency_* with a known ecosystem → { category, scope: { ecosystem } };
 *   - off_plan / removal with paths under one directory below the root → { category, scope: { dir: 'src/server/**' } };
 *   - any other command category (modified_script, pipe_exec, process_kill, …) → { category, scope: { head: '<first two words>' } }.
 * Categories in NO_SIMILAR, other P2 kinds, and the never-list (passed as `never`) get none.
 */
export function similarOf(concern, { command = null, never = null } = {}) {
  const category = String(concern?.category || '');
  if (!category || NO_SIMILAR.has(category)) return null;
  if (never && (never.has(category) || never.has(category.split(':')[0]))) return null;
  if (category.startsWith('p2:dependency_')) {
    return concern.ecosystem ? { category, scope: { ecosystem: String(concern.ecosystem).toLowerCase() } } : null;
  }
  if (category.startsWith('p2:')) return null;
  if (PATH_CATEGORIES.has(category)) {
    const dir = Array.isArray(concern.paths) && concern.paths.length ? commonDir(concern.paths) : null;
    return dir ? { category, scope: { dir: `${dir}/**` } } : null;
  }
  const head = command ? commandHead(command) : null;
  return head ? { category, scope: { head } } : null;
}

/** Does a feature grant cover one concern? (same category and workflow, and the scope matches) */
export function grantMatches(grant, concern, { command = null, workflowId = null, nocase = false } = {}) {
  if (!grant || !concern || !workflowId || grant.workflow_id !== String(workflowId)) return false;
  if (grant.category !== concern.category) return false;
  const scope = grant.scope || {};
  if (scope.ecosystem) return Boolean(concern.ecosystem) && String(concern.ecosystem).toLowerCase() === scope.ecosystem;
  if (scope.dir) {
    const base = String(scope.dir).replace(/\/\*\*$/, '');
    const fold = (x) => (nocase ? x.toLowerCase() : x);
    const paths = Array.isArray(concern.paths) ? concern.paths : [];
    return paths.length > 0 && paths.every((p) => {
      const rel = cleanRel(p);
      return Boolean(rel) && fold(rel).startsWith(`${fold(base)}/`);
    });
  }
  if (scope.head) return Boolean(command) && commandHead(command) === scope.head;
  return false;
}

/**
 * Use the feature grants (allow-similar) of the current workflow for a set of concerns: every concern must
 * be covered by some grant. On a match each grant used has its `uses` counted and a `grant_used` event is
 * logged. Returns the ids of the grants used, or null when the concerns are not all covered.
 */
export function useFeatureGrants(root, concerns, { command = null, workflowId = null, nocase = false, key = null } = {}) {
  if (!workflowId || !Array.isArray(concerns) || !concerns.length) return null;
  const find = (grants) => {
    const used = [];
    for (const c of concerns) {
      const g = grants.find((x) => grantMatches(x, c, { command, workflowId, nocase }));
      if (!g) return null;
      if (!used.includes(g)) used.push(g);
    }
    return used;
  };
  // Cheap read first: most guard calls have no feature grant and must not take the lock.
  if (!find(loadInbox(root).grants)) return null;
  const used = updateJson(inboxPath(root), EMPTY, (data) => {
    const hit = find(Array.isArray(data.grants) ? data.grants : []);
    if (!hit) return null;
    const at = nowIso();
    for (const g of hit) { g.uses = (Number(g.uses) || 0) + 1; g.last_used_at = at; }
    return hit.map((g) => structuredClone(g));
  });
  if (!used) return null;
  for (const g of used) event(root, 'grant_used', { grant_id: g.id, from_item: g.from_item, category: g.category, scope: g.scope, uses: g.uses, key });
  return used.map((g) => g.id);
}

/** One line describing a descriptor's scope, for messages. */
export function describeSimilar(similar) {
  const s = similar?.scope || {};
  const what = s.ecosystem ? `any ${s.ecosystem} package` : s.dir ? `writes inside ${s.dir}` : s.head ? `commands starting \`${s.head}\`` : 'the same kind';
  return `${similar?.category || '?'} · ${what}`;
}

/** Tasks held back by open items: { task_id: [D-NNN, ...] }. */
export function parkedTasks(root) {
  const out = {};
  for (const it of openItems(root)) {
    for (const t of it.blocks || []) (out[t] ||= []).push(it.id);
  }
  return out;
}

/** How an option is typed: a budget raise needs its amount. */
const typedOption = (it, o) => (it.kind === 'budget' && o === 'raise' ? 'raise <usd>' : o);

/**
 * One line per open item for status and the CLI listing. `feature` (another worktree's item) prefixes `[name]`
 * and says which session answers it: answers are recorded in the session's own workspace.
 */
export function renderItem(it, { feature = null, path: where = null } = {}) {
  const opts = (it.options || []).map((o) => (o === it.recommended ? `${typedOption(it, o)} (recommended)` : typedOption(it, o))).join(' | ') || 'free-text answer';
  const blocks = it.blocks?.length ? ` · blocks ${it.blocks.join(', ')}` : '';
  const code = it.reply?.code ? ` · reply code ${it.reply.code}` : '';
  const answerIn = feature ? `  (answer in a Claude Code session in ${feature === 'main' ? 'the main checkout' : `worktree ${feature}`}${where ? `: ${where}` : ''})` : '';
  return `${feature ? `[${feature}] ` : ''}${it.id} [${it.kind}${it.category ? `:${it.category}` : ''}] ${it.summary}${blocks}${code}\n    options: ${opts} → /ai-eos:decide ${it.id} ${typedOption(it, it.recommended || '<answer>')}${answerIn}`;
}

// ---------------------------------------------------------------- reply codes (1.9.0, item 6)

/**
 * Check a typed reply code against an item: { ok, reason }. The code must be the one the item's notification carried
 * and must not have expired. An item that was never notified has no code, so any code is refused.
 */
export function checkReplyCode(item, code, now = Date.now()) {
  const typed = String(code ?? '').toUpperCase();
  const reply = item?.reply;
  if (!reply?.code) return { ok: false, reason: `${item?.id ?? 'the item'} carries no reply code (no notification went out); answer without the code` };
  if (reply.code.toUpperCase() !== typed) return { ok: false, reason: `reply code ${typed} does not match ${item.id}` };
  if (reply.expires_at && Date.parse(reply.expires_at) <= now) return { ok: false, reason: `reply code ${typed} of ${item.id} expired at ${reply.expires_at}` };
  return { ok: true, reason: null };
}
