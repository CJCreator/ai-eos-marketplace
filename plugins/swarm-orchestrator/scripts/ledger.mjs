#!/usr/bin/env node
// Swarm ledger: the one record of what the plan asked for and what has been proven.
// One row per plan item. An item is "verified" only when a verifier (never its author)
// records a pass together with the command it ran and the output it saw.
// The coordinator is the only writer. Workers call `claim`; the Stop hook calls runGate().

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const DIFFICULTY_MODEL = { lookup: 'haiku', routine: 'sonnet', hard: 'opus' };
const STEP_DOWN = { fable: 'opus', opus: 'sonnet', sonnet: 'haiku' };
const DEFAULT_LIMITS = { max_parallel_authors: 4, max_agents: 8 };
const MAX_FAILED_VERDICTS = 2; // after this many failed checks the item goes to the user
const GATE_MAX_BLOCKS = 3; // stop-gate gives up after this many blocks with no ledger change
// Written by the UserPromptSubmit hook when the user sends a message while the merge question is open.
// approve-merge and decline-merge need it, so an answer can never be recorded in the turn that asked.
export const MERGE_TURN_MARK = '.merge-turn-ended';
// These never change the ledger. preview is the one exception to "writes nothing": it may create .swarm/.gitignore (`*`) so a
// folder with a plan file in it stays out of git, the same as a real run. Nothing else under .swarm/ is written.
const READ_ONLY = new Set(['status', 'next', 'claim', 'consent', 'leftovers', 'preview']);
const NEEDS_NO_RUN = new Set(['consent', 'leftovers', 'preview']); // these work in a folder that has never had a run

// The user's standing approval for authors to commit to their own swarm branches, kept per project.
// Only the UserPromptSubmit hook writes it, and only from a message the user typed themselves.
export const CONSENT_FILE = 'consent.json';
export function readConsent(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, '.swarm', CONSENT_FILE), 'utf8')).commits ?? null; } catch { return null; }
}

class UserError extends Error {}
const die = (msg) => { throw new UserError(msg); };
const now = () => new Date().toISOString();
const clip = (s, n = 2000) => { s = String(s ?? '').trim(); return s.length > n ? '…' + s.slice(-n) : s; };

// ---------------------------------------------------------------- locations

export function findRoot(startDir = process.cwd()) {
  if (process.env.SWARM_ROOT) return path.resolve(process.env.SWARM_ROOT);
  const hasLedger = (d) => fs.existsSync(path.join(d, '.swarm', 'ledger.json'));
  if (process.env.CLAUDE_PROJECT_DIR && hasLedger(process.env.CLAUDE_PROJECT_DIR)) {
    return path.resolve(process.env.CLAUDE_PROJECT_DIR);
  }
  let dir = path.resolve(startDir);
  for (;;) {
    if (hasLedger(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

const ledgerPath = (root) => path.join(root, '.swarm', 'ledger.json');

export function load(root) {
  if (!root || !fs.existsSync(ledgerPath(root))) return null;
  return JSON.parse(fs.readFileSync(ledgerPath(root), 'utf8'));
}

/** Create <base>/.swarm and its `*` .gitignore (keeps .swarm/ out of git). */
export function ensureSwarmDir(base) {
  fs.mkdirSync(path.join(base, '.swarm'), { recursive: true });
  const ignore = path.join(base, '.swarm', '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', 'utf8');
}

export function save(root, L) {
  ensureSwarmDir(root);
  L.run.updated_at = now();
  const tmp = ledgerPath(root) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(L, null, 2), 'utf8');
  fs.renameSync(tmp, ledgerPath(root));
}

function readSessionStamp(root) {
  try { return fs.readFileSync(path.join(root, '.swarm', '.session'), 'utf8').trim() || null; } catch { return null; }
}

function log(L, text) {
  L.run.log.push({ at: now(), text });
  if (L.run.log.length > 200) L.run.log.splice(0, L.run.log.length - 200);
}

// ---------------------------------------------------------------- file ownership

// Normalises "./src\email/**" to "src/email". A folder owns everything under it.
// A pattern with a wildcard in the middle is cut at the wildcard (the safe, wider reading).
export function normFile(p) {
  const s = String(p).trim().replace(/\\/g, '/');
  const parts = [];
  for (const raw of s.split('/')) {
    const seg = raw.trim(); // spaces around a segment do not make it a different folder
    if (seg === '' || seg === '.') continue; // "." and doubled or trailing slashes name the same folder, wherever they sit
    if (/[*?[\]{}]/.test(seg)) break;
    parts.push(seg);
  }
  return parts.join('/').toLowerCase(); // '' means the whole project
}

// The one rule for a path a plan or amend names: project-relative, no drive letter, no ".." segment.
// Returns the message to show, or null when the path is fine.
export function badFilePath(f) {
  const s = String(f).trim().replace(/\\/g, '/');
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return `"${f}" must be project-relative: no leading "/" and no drive letter such as "C:". Write the path from the project root.`;
  if (s.split('/').some((seg) => seg.trim() === '..')) return `"${f}" goes up a folder with "..". Write the path from the project root.`;
  return null;
}

export function filesOverlap(a, b) {
  const A = normFile(a), B = normFile(b);
  if (A === '' || B === '') return true; // one of them means "the whole project"
  return A === B || A.startsWith(B + '/') || B.startsWith(A + '/');
}

// Does this item's file list cover this concrete path (relative to the project)?
export function owns(files, relPath) {
  const c = normFile(relPath);
  return files.some((f) => { const F = normFile(f); return F === '' || F === c || c.startsWith(F + '/'); });
}

// A folder may be written "src/email/", "src/email/*" or "src/email/**". Any other wildcard is refused,
// because a pattern such as "*.md" would hand one author the whole project.
export const hasWildcard = (f) => /[*?[\]{}]/.test(String(f).trim().replace(/[\\/](\*\*[\\/]\*|\*\*|\*)$/, ''));

// An item must wait for every earlier item that touches the same files, plus anything it names in "needs".
// Items in the same wave share no files and can run together.
export function computeWaves(items) {
  const after = new Map(items.map((it) => [it.id, new Set(it.needs ?? [])]));
  for (let j = 0; j < items.length; j++) {
    for (let i = 0; i < j; i++) {
      const clash = items[i].files.some((a) => items[j].files.some((b) => filesOverlap(a, b)));
      if (clash) after.get(items[j].id).add(items[i].id);
    }
  }
  const wave = new Map();
  const visiting = new Set();
  const waveOf = (id) => {
    if (wave.has(id)) return wave.get(id);
    if (visiting.has(id)) die(`The plan has a loop: "${id}" ends up waiting on itself. Fix the "needs" lists.`);
    visiting.add(id);
    let w = 1;
    for (const dep of after.get(id)) w = Math.max(w, waveOf(dep) + 1);
    visiting.delete(id);
    wave.set(id, w);
    return w;
  };
  items.forEach((it) => waveOf(it.id));
  return { after, wave };
}

// ---------------------------------------------------------------- building a ledger from a plan

export function planFromInput(input, opts = {}) {
  const errors = [];
  const items = Array.isArray(input?.items) ? input.items : [];
  if (!input?.goal?.title || typeof input.goal.title !== 'string') errors.push('The plan needs goal.title (4 to 8 words).');
  if (items.length === 0) errors.push('The plan needs at least one item.');

  const ids = new Set();
  items.forEach((it, n) => {
    const where = `Item ${n + 1}${it?.id ? ` ("${it.id}")` : ''}`;
    if (!/^[a-z0-9-]{1,40}$/.test(it?.id ?? '')) errors.push(`${where}: id must be lowercase letters, numbers and dashes, at most 40 characters.`);
    else if (ids.has(it.id)) errors.push(`${where}: this id is used twice.`);
    else ids.add(it.id);
    if (!it?.title) errors.push(`${where}: needs a title.`);
    if (!Array.isArray(it?.files) || it.files.length === 0 || it.files.some((f) => typeof f !== 'string' || !f.trim())) {
      errors.push(`${where}: needs "files", the list of files or folders this item owns.`);
    }
    if (!it?.check || typeof it.check !== 'string') errors.push(`${where}: needs "check", the command or concrete test that proves it is done.`);
    // Only the map's own keys count: "constructor" or "__proto__" would otherwise pass as a difficulty.
    if (it?.difficulty != null && !(typeof it.difficulty === 'string' && Object.hasOwn(DIFFICULTY_MODEL, it.difficulty))) {
      errors.push(`${where}: difficulty must be lookup, routine or hard.`);
    }
    if (it?.model != null && !MODELS.includes(it.model)) errors.push(`${where}: model must be one of ${MODELS.join(', ')}.`);
    if (it?.model != null && !it?.reason) errors.push(`${where}: a hand-picked model needs a "reason".`);
    // "after" and "wave" are computed from files and needs; a plan that sets them would be silently overwritten.
    for (const computed of ['after', 'wave']) {
      if (it && it[computed] !== undefined) errors.push(`${where}: "${computed}" is worked out by the swarm from "files" and "needs". Use "needs" to say which items this one waits for.`);
    }
    for (const f of Array.isArray(it?.files) ? it.files : []) {
      if (typeof f !== 'string') continue;
      if (hasWildcard(f)) errors.push(`${where}: "${f}" is a wildcard pattern. List files, or folders ending in "/".`);
      const bad = badFilePath(f); // a path outside the project cannot be checked against the work
      if (bad) errors.push(`${where}: ${bad}`);
    }
  });
  items.forEach((it) => {
    for (const need of it?.needs ?? []) {
      if (!ids.has(need)) errors.push(`Item "${it.id}": needs "${need}", which is not in the plan.`);
      if (need === it.id) errors.push(`Item "${it.id}": cannot need itself.`);
    }
  });
  if (errors.length) die('The plan is not ready:\n- ' + errors.join('\n- '));

  const { after, wave } = computeWaves(items);

  const limits = {
    max_parallel_authors: Number(opts.maxAuthors ?? DEFAULT_LIMITS.max_parallel_authors),
    max_agents: Number(opts.maxAgents ?? DEFAULT_LIMITS.max_agents),
  };
  if (!(limits.max_parallel_authors >= 1) || !(limits.max_agents >= 2)) die('Limits must allow at least 1 author at a time and 2 agents in total.');
  const needed = items.length + Math.ceil(items.length / 3); // one author per item, one verifier per ~3
  if (needed > limits.max_agents) {
    die(`This plan needs about ${needed} agents (${items.length} authors plus verifiers) and the cap is ${limits.max_agents}. ` +
        `Ask the user before raising it (--max-agents ${needed}), or combine small items.`);
  }

  const stamp = (opts.now ?? now()).replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  return {
    version: 1,
    run: {
      id: `run-${stamp}`,
      status: 'active', // active | waiting_user | done | aborted
      session_id: opts.sessionId ?? null,
      mode: opts.mode === 'shared' ? 'shared' : 'git', // git: one working copy per author. shared: one author at a time.
      start_commit: opts.startCommit ?? null, // git mode: the commit every author starts from
      started_at: opts.now ?? now(),
      updated_at: opts.now ?? now(),
      goal: { title: input.goal.title, line: input.goal.line ?? '' },
      limits,
      agents: {}, // name -> role, every distinct agent launched in this run
      handles: {}, // name -> the id used to message that agent again
      usage: {}, // name -> { tokens, reports }: the token figure Claude Code reported for that agent
      verifier_model: 'sonnet',
      setup: typeof input.setup === 'string' && input.setup.trim() ? input.setup.trim() : null, // commands every agent runs first in a fresh copy
      final_check: { command: input.final_check || null, state: 'pending', agent: null, output: null, why: null }, // pending | checking | passed | failed | skipped
      merge: { asked: false, approved: false, declined: false, words: null },
      waiting: null,
      log: [],
    },
    items: items.map((it) => {
      const model = it.model ?? DIFFICULTY_MODEL[it.difficulty ?? 'routine'];
      return {
        id: it.id,
        title: it.title,
        files: it.files.map((f) => f.trim()),
        check: it.check,
        difficulty: it.difficulty ?? 'routine',
        model,
        reason: it.reason ?? `${it.difficulty ?? 'routine'} work, so ${model} by policy`,
        derived: it.derived ?? [], // fields the coordinator inferred because the plan did not state them
        needs: it.needs ?? [],
        after: [...after.get(it.id)],
        wave: wave.get(it.id),
        state: 'queued',
        attempts: 0,
        relaunch: false, // true when the next author must be a fresh agent (model changed, or the old one is gone)
        merged: false, // git mode: its branch has been merged into the user's branch
        author: null,
        worker: null, // { report, branch, worktree, at }
        verifier_agent: null,
        verifier_model: null,
        verdicts: [], // every verdict ever recorded, newest last
        waiting: null, // { question, was }
        model_history: [],
      };
    }),
  };
}

// ---------------------------------------------------------------- what should happen next

const allVerified = (L) => L.items.every((i) => i.state === 'verified');
const byId = (L, id) => L.items.find((i) => i.id === id) ?? die(`No item called "${id}". Run status to see the ids.`);

export function nextActions(L) {
  const actions = [];
  if (L.run.status !== 'active') return actions;
  const state = Object.fromEntries(L.items.map((i) => [i.id, i.state]));
  const fc = L.run.final_check;
  const shared = L.run.mode === 'shared';
  const building = L.items.filter((i) => i.state === 'building').length;
  const checking = L.items.filter((i) => i.state === 'checking').length + (fc.state === 'checking' ? 1 : 0);

  const sendBack = (i) => (i.relaunch
    ? { do: 'relaunch-author', id: i.id, model: i.model,
        text: `Record start for "${i.id}", then launch a fresh author on ${i.model} under the same name (${i.author}), with the full brief plus any verifier findings.` }
    : { do: 'send-back', id: i.id, to: i.author, model: i.model,
        text: `Record start for "${i.id}", then continue with its author (${i.author}) by SendMessage: pass on the verifier's findings, or the user's answer, word for word.` });
  const launch = (i) => ({ do: 'launch-author', id: i.id, model: i.model,
    text: `Launch an author for "${i.id}" on ${i.model} (${i.reason}).` });
  const verify = (list) => ({ do: 'launch-verifier', ids: list.map((i) => i.id),
    text: `Send ${list.map((i) => `"${i.id}" (verifier model ${i.verifier_model ?? L.run.verifier_model})`).join(', ')} to a verifier. One verifier takes 2 to 4 items.` });

  // An item may only be started or sent back once every item it waits for is verified. A rework item that is still
  // blocked by its needs is left out, so the coordinator is never told to send it back too early.
  const depsVerified = (i) => i.after.every((d) => state[d] === 'verified');
  const rework = L.items.filter((i) => i.state === 'rework' && depsVerified(i));
  const ready = L.items.filter((i) => i.state === 'queued' && depsVerified(i));
  const built = L.items.filter((i) => i.state === 'built');

  if (shared) {
    // One folder for everyone, so strictly one agent at a time: finish checking an item before the next author starts.
    if (building + checking === 0) {
      if (built.length) actions.push(verify(built));
      else if (rework.length) actions.push(sendBack(rework[0]));
      else if (ready.length) actions.push(launch(ready[0]));
    }
  } else {
    let room = L.run.limits.max_parallel_authors - building;
    for (const i of rework) if (room > 0) { room--; actions.push(sendBack(i)); }
    for (const i of ready) if (room > 0) { room--; actions.push(launch(i)); }
    if (built.length) actions.push(verify(built));
  }

  if (allVerified(L)) {
    const git = L.run.mode === 'git';
    const unmerged = L.items.filter((i) => !i.merged);
    if (fc.state === 'passed' || fc.state === 'skipped') {
      actions.push({ do: 'finish', text: 'Everything is verified. Record finish, then give the user the final report.' });
    } else if (fc.state === 'checking') {
      // a verifier is running the whole-plan check; nothing to hand out
    } else if (git && !L.run.merge.approved && !L.run.merge.declined) {
      actions.push({ do: 'ask-merge', text: 'Every item is verified on its own branch. Record ask-merge with the question, ask the user once, and end your turn.' });
    } else if (git && unmerged.length && !L.run.merge.declined) { // after a decline nothing is merged, so never tell the coordinator to merge
      actions.push({ do: 'merge', ids: unmerged.map((i) => i.id),
        text: `Merge into the user's branch, in this order, one git command at a time, recording "merged <id>" after each: ` +
          [...unmerged].sort((a, b) => a.wave - b.wave).map((i) => `${i.id} (${i.worker?.branch})`).join(', ') + '.' });
    } else if (fc.state === 'failed') {
      actions.push({ do: 'fix-final', text: 'The whole-plan check failed. Reopen the item that caused it, or ask the user.' });
    } else {
      actions.push({ do: 'final-check', text: fc.command
        ? `Record "final --start --agent <verifier>", then have that verifier run the whole-plan check: ${fc.command}`
        : 'No whole-plan check was given. Record "final --skip --why <reason>", or ask the user for one.' });
    }
  }

  const inFlight = building + checking > 0;
  const onUser = L.items.some((i) => i.state === 'waiting_user' || i.state === 'failed');
  if (!actions.length && !inFlight && !onUser) {
    actions.push({ do: 'stuck', text: 'Nothing is running and nothing can start. Show the user the status and ask how to proceed.' });
  }
  return actions;
}

// Decides whether the coordinator may end its turn. Returns { block, message }.
export function gateDecision(L, sessionId) {
  if (!L || L.run.status !== 'active') return { block: false };
  if (L.run.session_id && sessionId && L.run.session_id !== sessionId) return { block: false };
  const actions = nextActions(L);
  if (!actions.length) return { block: false }; // only waiting on running agents or on the user
  return {
    block: true,
    message: `[swarm] The plan is not finished and there is work only you can hand out:\n` +
      actions.map((a) => `- ${a.text}`).join('\n') +
      `\nDo these now. If you need the user instead, record it with "wait" and then ask them.`,
  };
}

// Stateful wrapper used by the Stop hook: gives up after a few blocks with no progress, so it can never loop forever.
export function runGate(root, sessionId) {
  const L = load(root);
  const d = gateDecision(L, sessionId);
  const memo = path.join(root, '.swarm', '.gate');
  if (!d.block) { try { fs.rmSync(memo, { force: true }); } catch { /* the note is only a counter; losing it is harmless */ } return d; }
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(memo, 'utf8')); } catch { /* no note yet, or an unreadable one: start counting again */ }
  const blocks = prev.at === L.run.updated_at ? (prev.blocks ?? 0) + 1 : 1;
  fs.writeFileSync(memo, JSON.stringify({ at: L.run.updated_at, blocks }), 'utf8');
  if (blocks > GATE_MAX_BLOCKS) {
    return { block: false, gaveUp: true, message: '[swarm] Stop allowed: the ledger has not changed after repeated reminders.' };
  }
  return d;
}

// ---------------------------------------------------------------- commands

// The merge answer counts only if the user was asked and has sent a message since. The UserPromptSubmit hook
// leaves a mark when that message arrives, so an approval can never be recorded in the turn that asked.
function requireUserReply(root, L) {
  if (!L.run.merge.asked || L.run.status !== 'waiting_user') die('The user has not been asked yet. Record ask-merge, ask them, and end your turn first.');
  if (!fs.existsSync(path.join(root, '.swarm', MERGE_TURN_MARK))) {
    die('The user\'s answer can only be recorded after they have replied. Ask the question and end your turn. ' +
        'If they have already replied and you still see this, ask them to send their answer again as a new message.');
  }
}

// Asks git whether a branch is already part of the current branch. true or false when git can tell;
// null when this is not a working git repository (then the claim is taken as given).
function branchIsMerged(root, branch) {
  const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  try {
    if (!branch || git('rev-parse', '--git-dir').status !== 0) return null;
    const r = git('merge-base', '--is-ancestor', branch, 'HEAD');
    return r.status === 0 ? true : r.status === 1 || r.status === 128 ? false : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- what a run costs

// Token figures are what Claude Code reports when an agent finishes. They are a guide to relative cost,
// not a bill, and they never include the coordinator's own usage.
export const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

// Reads "85000", "85,000", "85k" or "1.2M" as a number of tokens, or returns null.
export function parseTokens(text) {
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(String(text ?? '').replace(/tokens?\.?$/i, '').replace(/[,_\s]/g, ''));
  if (!m) return null;
  return Math.round(Number(m[1]) * (m[2] ? (m[2].toLowerCase() === 'k' ? 1e3 : 1e6) : 1));
}

function modelOfAgent(L, name) {
  const authored = L.items.find((i) => i.author === name);
  if (authored) return authored.model;
  const verified = L.items.find((i) => i.verifier_agent === name);
  if (verified) return verified.verifier_model ?? L.run.verifier_model;
  return L.run.final_check?.agent === name ? L.run.verifier_model : null;
}

// Every agent of a run with its role, model and recorded tokens, plus totals.
export function usageSummary(L) {
  const rows = Object.entries(L.run.agents ?? {}).map(([name, role]) => ({
    name, role, model: modelOfAgent(L, name), tokens: L.run.usage?.[name]?.tokens ?? null,
  }));
  const known = rows.filter((r) => r.tokens !== null);
  // Each launch is counted under the model it ran on when it was recorded, so a model change part way through a
  // run does not move earlier tokens to the new model.
  const byModel = {};
  const parts = [];
  for (const r of known) {
    const launches = Object.values(L.run.usage[r.name].launches ?? {});
    for (const x of launches.length ? launches : [{ tokens: r.tokens, model: r.model }]) {
      const model = x.model ?? r.model ?? 'unknown';
      byModel[model] = (byModel[model] ?? 0) + x.tokens;
      parts.push({ role: r.role, model, tokens: x.tokens });
    }
  }
  return { rows, parts, total: known.reduce((sum, r) => sum + r.tokens, 0), byModel, missing: rows.filter((r) => r.tokens === null).map((r) => r.name) };
}

// Average recorded tokens per author (by model) and per verifier, across this project's finished runs.
export function pastAverages(root) {
  const ledgers = [];
  const seen = new Set();
  const take = (L) => {
    // Only runs that finished: an abandoned run's agents stopped part way, which would pull the averages down.
    if (!L?.run?.id || seen.has(L.run.id) || L.run.status !== 'done') return;
    seen.add(L.run.id);
    ledgers.push(L);
  };
  try {
    const dir = path.join(root, '.swarm', 'history');
    for (const f of fs.readdirSync(dir)) { try { take(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* skip a history file that cannot be read */ } }
  } catch { /* no history folder yet */ }
  try { take(load(root)); } catch { /* an unreadable current ledger adds nothing to the averages */ }
  const sums = { author: {}, verifier: { n: 0, total: 0 }, agents: 0, runs: 0 };
  for (const L of ledgers) {
    const known = usageSummary(L).parts; // one entry per launched agent, with the model it ran on
    if (known.length) sums.runs += 1;
    for (const r of known) {
      sums.agents += 1;
      if (r.role === 'verifier') { sums.verifier.n += 1; sums.verifier.total += r.tokens; continue; }
      const m = (sums.author[r.model ?? 'unknown'] ??= { n: 0, total: 0 });
      m.n += 1; m.total += r.tokens;
    }
  }
  const avg = (x) => (x && x.n ? Math.round(x.total / x.n) : null);
  const all = Object.values(sums.author).reduce((a, x) => ({ n: a.n + x.n, total: a.total + x.total }), { n: 0, total: 0 });
  return {
    agents: sums.agents, runs: sums.runs,
    author: Object.fromEntries(Object.entries(sums.author).map(([m, x]) => [m, avg(x)])),
    anyAuthor: avg(all), verifier: avg(sums.verifier),
  };
}

const verifiersFor = (itemCount) => Math.ceil(itemCount / 3);

// A rough token figure for a plan, from this project's own past runs. Null when there is nothing to go on.
export function estimateFor(L, avgs) {
  if (!avgs || !avgs.agents || avgs.anyAuthor === null) return null;
  let tokens = 0;
  for (const i of L.items) tokens += avgs.author[i.model] ?? avgs.anyAuthor;
  tokens += verifiersFor(L.items.length) * (avgs.verifier ?? avgs.anyAuthor);
  return { tokens, agents: avgs.agents, runs: avgs.runs };
}

function estimateLine(L, avgs) {
  const e = estimateFor(L, avgs);
  return e
    ? `Estimate: roughly ${fmtTokens(e.tokens)} tokens for the agents, going by ${e.agents} agents in ${e.runs} earlier run${e.runs === 1 ? '' : 's'} here. A failed check that goes back to its author adds to this.`
    : 'Estimate: none yet. This project has no earlier runs with recorded usage to go by. Each agent is a full Claude session of its own, and Opus items cost the most.';
}

// What a plan would launch, without starting anything. `cap` is the agent limit that would apply.
function renderPreview(L, cap, avgs) {
  const shared = L.run.mode === 'shared';
  const lines = [
    'Preview only. Nothing has been started and nothing was recorded.',
    `Goal: ${L.run.goal.title}${L.run.goal.line ? ` (${L.run.goal.line})` : ''}`,
    shared
      ? 'Mode: shared folder. One agent at a time, working in your own folder, no branches and no commits.'
      : `Mode: git. Up to ${L.run.limits.max_parallel_authors} authors at once, each in its own copy on its own branch.`,
    '',
  ];
  const waves = [...new Set(L.items.map((i) => i.wave))].sort((a, b) => a - b);
  for (const w of waves) {
    const items = L.items.filter((i) => i.wave === w);
    lines.push(`Round ${w}${!shared && items.length > 1 ? ' (these run together)' : ''}:`);
    for (const i of items) {
      lines.push(`  - ${i.id}: ${i.title}`);
      lines.push(`      model ${i.model} (${i.reason})`);
      lines.push(`      owns ${i.files.join(', ')}; done when: ${i.check}`);
      if (i.after.length) lines.push(`      waits for ${i.after.join(', ')}`);
      if (i.derived.length) lines.push(`      inferred, not in your plan: ${i.derived.join(', ')}`);
    }
  }
  const perModel = {};
  for (const i of L.items) perModel[i.model] = (perModel[i.model] ?? 0) + 1;
  const verifiers = verifiersFor(L.items.length);
  const needed = L.items.length + verifiers;
  lines.push('',
    `Agents: ${L.items.length} author${L.items.length === 1 ? '' : 's'} (${Object.entries(perModel).map(([m, n]) => `${n} on ${m}`).join(', ')}) ` +
      `plus about ${verifiers} verifier${verifiers === 1 ? '' : 's'} on ${L.run.verifier_model}: ${needed} in all, against a limit of ${cap}.`);
  if (needed > cap) lines.push(`OVER THE LIMIT. Starting this plan will ask you to raise it to ${needed}, or you can say "use up to ${needed} agents" in the command.`);
  lines.push(`Whole-plan check at the end: ${L.run.final_check.command ?? 'none given'}`);
  lines.push(estimateLine(L, avgs));
  return lines.join('\n');
}

// Branches and working folders that finished runs in this project left behind, with what git says about each.
// "safe" means: the branch is already part of the current branch and its folder has nothing uncommitted.
export function findLeftovers(root) {
  const current = load(root);
  if (current && ['active', 'waiting_user'].includes(current.run.status)) return { active: current.run.status, items: [] };
  const ledgers = current ? [current] : [];
  try {
    const dir = path.join(root, '.swarm', 'history');
    for (const f of fs.readdirSync(dir)) {
      try { ledgers.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* skip a history file that cannot be read */ }
    }
  } catch { /* no history folder yet */ }
  const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const same = (a, b) => path.relative(real(a), real(b)) === ''; // real paths, so a linked folder still matches
  let head = null, currentBranch = null;
  try {
    const r = git(root, 'rev-parse', 'HEAD');
    if (r.status === 0) head = r.stdout.trim();
    currentBranch = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim() || null;
  } catch { /* git is not available: treated below as not a repository */ }
  if (!head) return { active: null, items: [] }; // not a git repository: there are no branches or working copies to clean
  const seen = new Set();
  const items = [];
  for (const L of ledgers) {
    for (const i of L.items ?? []) {
      const branch = i.worker?.branch ?? null;
      const worktree = i.worker?.worktree ? path.resolve(root, i.worker.worktree) : null;
      const key = `${branch}|${worktree}`;
      if ((!branch && !worktree) || seen.has(key)) continue;
      seen.add(key);
      if (branch && branch === currentBranch) continue; // the branch the user is on is never a leftover
      if (worktree && same(worktree, root)) continue; // nor is the project folder itself
      let branchExists = false, folderExists = false, dirty = false, merged = null, folderMerged = null;
      try {
        branchExists = !!branch && git(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).status === 0;
        folderExists = !!worktree && fs.existsSync(worktree);
        if (branchExists) merged = branchIsMerged(root, branch);
        if (folderExists) {
          const st = git(worktree, 'status', '--porcelain');
          dirty = st.status !== 0 || st.stdout.trim() !== '';
          // Whatever the folder has checked out, on a branch or not, must already be part of the current branch.
          const anc = git(worktree, 'merge-base', '--is-ancestor', 'HEAD', head);
          folderMerged = anc.status === 0 ? true : anc.status === 1 ? false : null;
        }
      } catch { /* git could not answer: the item keeps its cautious defaults and is not offered as safe */ }
      if (!branchExists && !folderExists) continue; // already cleaned up
      items.push({ id: i.id, run: L.run?.id ?? null, branch, worktree, branchExists, folderExists, dirty, merged, folderMerged,
        safe: (!branchExists || merged === true) && (!folderExists || (!dirty && folderMerged === true)) });
    }
  }
  return { active: null, items };
}

function requireActive(L) {
  if (!L) die('There is no swarm run in this folder. Start one with init.');
  if (L.run.status === 'waiting_user') die('The run is waiting on the user. Record their reply with "answer --run" first.');
  if (L.run.status !== 'active') die(`This run is ${L.run.status}. Start a new one with init.`);
}

function registerAgent(L, name, role) {
  if (!name || name === true) die('Say which agent this is with --agent <name>.');
  if (L.run.agents[name]) {
    if (L.run.agents[name] !== role) die(`${name} is already a ${L.run.agents[name]} in this run and cannot also be a ${role}. Authors and verifiers stay separate.`);
    return;
  }
  const used = Object.keys(L.run.agents).length;
  if (used >= L.run.limits.max_agents) {
    die(`Agent cap reached (${used} of ${L.run.limits.max_agents}). Reuse an existing agent, or ask the user before raising the cap.`);
  }
  L.run.agents[name] = role;
}

const COMMANDS = {
  init({ root, opt }) {
    const existing = load(root);
    if (existing && ['active', 'waiting_user'].includes(existing.run.status)) {
      die(`A run is already in progress here ("${existing.run.goal.title}"). Continue it (see status), or record abort first.`);
    }
    if (!opt.plan) die('Give the plan file: init --plan .swarm/plan-input.json');
    let input;
    try { input = JSON.parse(fs.readFileSync(path.resolve(opt.plan), 'utf8')); } catch (e) { die(`Could not read the plan file as JSON: ${e.message}`); }
    const isGit = fs.existsSync(path.join(root, '.git'));
    const mode = opt.mode ?? (isGit ? 'git' : 'shared');
    if (mode === 'git' && !isGit) die('This folder is not a git repository, so authors cannot get separate working copies. Use --mode shared.');
    const L = planFromInput(input, {
      maxAuthors: opt['max-authors'], maxAgents: opt['max-agents'], mode, sessionId: readSessionStamp(root),
      startCommit: typeof opt.start === 'string' ? opt.start : null,
    });
    log(L, `Run started in ${mode} mode with ${L.items.length} items.`);
    save(root, L);
    return renderStatus(L, readConsent(root)) + '\n' + estimateLine(L, pastAverages(root)) + '\n\n' + renderNext(L);
  },

  adopt({ root }) { // take a run over in a new session, for example after a restart
    const L = load(root) ?? die('There is no swarm run in this folder.');
    L.run.session_id = readSessionStamp(root);
    log(L, 'Run adopted by a new session.');
    save(root, L);
    return renderStatus(L) + '\n\n' + renderNext(L);
  },

  status({ root, opt }) {
    const L = load(root);
    if (!L) return opt.json ? JSON.stringify({ status: 'no_swarm_run' }) : 'No swarm run in this folder.';
    return opt.json ? JSON.stringify(L, null, 2) : renderStatus(L, readConsent(root));
  },

  preview({ root, opt }) { // read-only: what this plan would launch, without starting anything
    if (typeof opt.plan !== 'string') die('Give the plan file: preview --plan .swarm/preview-input.json');
    let input;
    try { input = JSON.parse(fs.readFileSync(path.resolve(opt.plan), 'utf8')); } catch (e) { die(`Could not read the plan file as JSON: ${e.message}`); }
    const isGit = fs.existsSync(path.join(root, '.git'));
    const mode = opt.mode ?? (isGit ? 'git' : 'shared');
    if (mode === 'git' && !isGit) die('This folder is not a git repository, so a real run could not use git mode here. Use --mode shared.');
    const cap = Number(opt['max-agents'] ?? DEFAULT_LIMITS.max_agents);
    if (!(cap >= 2)) die('--max-agents must be at least 2.');
    // The plan file was just written into .swarm/. Make that folder ignore itself in git, as a real run does,
    // so the preview does not leave the repository looking changed and push the next run into shared mode.
    const swarmDir = path.join(root, '.swarm');
    if (fs.existsSync(swarmDir) && !fs.existsSync(path.join(swarmDir, '.gitignore'))) fs.writeFileSync(path.join(swarmDir, '.gitignore'), '*\n', 'utf8');
    // The plan is checked exactly as a real start would check it, except that going over the agent limit is
    // reported in the preview instead of refused.
    const L = planFromInput(input, { maxAuthors: opt['max-authors'], maxAgents: 1e6, mode });
    return renderPreview(L, cap, pastAverages(root));
  },

  consent({ root }) { // read-only: is the user's approval for authors to commit on record for this project?
    const c = readConsent(root);
    if (c) {
      const said = c.question
        ? `On ${String(c.at).slice(0, 10)} the user answered "${c.words}" to the question: "${c.question}"`
        : `On ${String(c.at).slice(0, 10)} the user wrote: "${c.words}"`;
      return `Commit approval is on record for this project. ${said}\n` +
        'Quote that line, with its date, in each author\'s brief. It covers commits on swarm branches only.';
    }
    return 'No commit approval on record for this project.\n' +
      'In git mode, tell the user that authors commit to their own swarm branches, and that saying "authors may commit" once is remembered for this project.\n' +
      'If you must ask, record the question with: wait <id> --question "May the authors commit to their own swarm branches?" --about commits\n' +
      'Never write that approval yourself, in a brief or anywhere else.';
  },

  leftovers({ root, opt }) { // read-only: branches and working folders that finished runs left behind
    const found = findLeftovers(root);
    if (opt.json) return JSON.stringify(found, null, 2);
    if (found.active) return `A run is still ${found.active} in this folder. Finish it, or abandon it, before cleaning up.`;
    if (!found.items.length) return 'Nothing left over: no swarm branches or working folders from finished runs.';
    const lines = [`Left over from finished runs (${found.items.length}):`];
    for (const x of found.items) {
      const unmerged = x.merged === false || x.folderMerged === false;
      const state = unmerged ? 'NOT merged: holds work that is nowhere else'
        : (x.merged === true || (!x.branchExists && x.folderMerged === true)) ? 'merged into the current branch' : 'merge state unknown';
      lines.push(`- ${x.id}: branch ${x.branch ?? '(none)'}${x.branchExists ? '' : ' (already gone)'}, ${state}` +
        `${x.worktree ? `; folder ${x.worktree}${x.folderExists ? (x.dirty ? ' (has uncommitted changes)' : '') : ' (already gone)'}` : ''}`);
    }
    const safe = found.items.filter((x) => x.safe);
    lines.push('', safe.length
      ? `Safe to remove after the user's yes (${safe.length}): ${safe.map((x) => x.id).join(', ')}. For each, one command at a time and never with a force option:\n` +
        safe.map((x) => `${x.folderExists ? `  git worktree remove "${x.worktree}"\n` : ''}${x.branchExists ? `  git branch -d ${x.branch}` : ''}`.trimEnd()).join('\n')
      : 'Nothing here is safe to remove automatically.');
    const keep = found.items.filter((x) => !x.safe);
    if (keep.length) lines.push(`Keep, and tell the user why: ${keep.map((x) => x.id).join(', ')}.`);
    return lines.join('\n');
  },

  next({ root, opt }) {
    const L = load(root) ?? die('There is no swarm run in this folder.');
    return opt.json ? JSON.stringify(nextActions(L), null, 2) : renderNext(L);
  },

  claim({ root, pos }) { // run by a worker as its first step; the safety hook ties the worker to the item
    const L = load(root) ?? die('There is no swarm run here, so there is nothing to claim.');
    const i = byId(L, pos[0]);
    if (i.state !== 'building') die(`"${i.id}" is ${i.state}, not open for work. Tell the coordinator.`);
    return `You own item "${i.id}": ${i.title}\nFiles you may change:\n${i.files.map((f) => `- ${f}`).join('\n')}\nYour work is done when this passes: ${i.check}`;
  },

  start({ root, pos, opt }) {
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    if (!['queued', 'rework'].includes(i.state)) die(`"${i.id}" is ${i.state}; only queued or rework items can start.`);
    const state = Object.fromEntries(L.items.map((x) => [x.id, x.state]));
    const waitingOn = i.after.filter((d) => state[d] !== 'verified');
    if (waitingOn.length) die(`"${i.id}" must wait for ${waitingOn.join(', ')} to be verified first (they touch the same files or it needs them).`);
    const cap = L.run.mode === 'shared' ? 1 : L.run.limits.max_parallel_authors;
    const busy = L.items.filter((x) => x.state === 'building').length;
    if (busy >= cap) die(`${busy} author(s) already running and the limit is ${cap}${L.run.mode === 'shared' ? ' (shared folder: one at a time)' : ''}. Wait for one to finish.`);
    if (L.run.mode === 'shared' && (L.items.some((x) => x.state === 'checking') || L.run.final_check.state === 'checking')) {
      die('A verifier is checking in the shared folder. Wait for its verdict before the next author starts.');
    }
    const agent = typeof opt.agent === 'string' ? opt.agent : null;
    if (i.state === 'rework' && agent && i.author && agent !== i.author) {
      registerAgent(L, agent, 'author'); // a replacement author counts against the cap
    } else if (i.state === 'queued') {
      registerAgent(L, agent, 'author');
    }
    i.author = agent ?? i.author;
    i.relaunch = false;
    i.state = 'building';
    log(L, `${i.id}: author ${i.author} started on ${i.model}.`);
    save(root, L);
    return `Recorded: "${i.id}" is being built by ${i.author} on ${i.model}.`;
  },

  usage({ root, pos, opt }) { // the token figure Claude Code reported when this agent finished a piece of work
    const L = load(root) ?? die('There is no swarm run in this folder.');
    if (!['active', 'waiting_user'].includes(L.run.status)) die(`The run is ${L.run.status}; usage is recorded while it is running.`);
    const name = pos[0];
    if (!name || !L.run.agents[name]) die(`No agent called "${name ?? ''}" in this run. Use the name you gave it in start, review or final --start.`);
    const tokens = parseTokens(opt.tokens);
    if (tokens === null) die('Give the token figure from the agent\'s report with --tokens <number>, for example --tokens 85400.');
    // In our runs Claude Code's figure behaves as a running total for one launched agent: each new report for the
    // same agent is larger. So within one launch the highest figure stands, and a fresh agent launched under the
    // same name (a replacement) is a new launch whose figure is added. A launch is told apart by the agent's id.
    const launch = (typeof opt.id === 'string' && opt.id) || L.run.handles?.[name] || 'first';
    L.run.usage ??= {};
    const u = L.run.usage[name] ?? { tokens: 0, reports: 0, launches: {} };
    u.launches ??= {};
    const one = u.launches[launch] ?? { tokens: 0, model: modelOfAgent(L, name) }; // the model it is on right now
    one.tokens = Math.max(one.tokens, tokens);
    u.launches[launch] = one;
    u.tokens = Object.values(u.launches).reduce((sum, x) => sum + x.tokens, 0);
    u.reports += 1;
    L.run.usage[name] = u;
    save(root, L);
    return `Recorded: ${name} has used ${fmtTokens(u.tokens)} tokens so far.`;
  },

  handle({ root, pos }) { // remember how to reach an agent again (the id the Agent tool returned)
    const L = load(root); requireActive(L);
    const [name, id] = pos;
    if (!name || !id) die('Usage: handle <agent name> <agent id from the launch result>');
    if (!L.run.agents[name]) die(`No agent called "${name}" in this run. Record start or review first.`);
    L.run.handles[name] = id;
    save(root, L);
    return `Recorded: reach ${name} again with SendMessage to ${id}.`;
  },

  built({ root, pos, opt }) {
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    if (i.state !== 'building') die(`"${i.id}" is ${i.state}, not building.`);
    const report = textOpt(opt, 'report') || die('Give the author\'s report with --report "<text>" or --report-file <path>.');
    const branch = textOpt(opt, 'branch') || i.worker?.branch || null;
    if (L.run.mode === 'git' && !branch) die('In git mode, say which branch the work is on with --branch <name>. If the author did not report one, ask it.');
    i.worker = { report: clip(report), branch, worktree: textOpt(opt, 'worktree') || i.worker?.worktree || null, at: now() };
    i.merged = false;
    i.state = 'built';
    log(L, `${i.id}: author reported done; waiting for a verifier.`);
    save(root, L);
    return `Recorded: "${i.id}" is built and needs a verifier. It is NOT verified yet.`;
  },

  review({ root, pos, opt }) {
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    if (i.state !== 'built') die(`"${i.id}" is ${i.state}; only built items can go to a verifier.`);
    if (typeof opt.agent !== 'string') die('Say which verifier with --agent <name>.');
    if (opt.agent === i.author) die('An author cannot verify its own work. Use a different agent.');
    if (L.run.agents[opt.agent] === 'author') die(`${opt.agent} is an author in this run. Verifiers must be separate agents.`);
    if (L.run.mode === 'shared' && L.items.some((x) => x.state === 'building')) {
      die('An author is still working in the shared folder. Wait for it to finish before checking.');
    }
    registerAgent(L, opt.agent, 'verifier');
    i.verifier_agent = opt.agent;
    i.verifier_model = i.verifier_model ?? L.run.verifier_model;
    i.state = 'checking';
    log(L, `${i.id}: verifier ${opt.agent} started on ${i.verifier_model}.`);
    save(root, L);
    return `Recorded: "${i.id}" is being checked by ${opt.agent} on ${i.verifier_model}.`;
  },

  verdict({ root, pos, opt }) {
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    if (i.state !== 'checking') die(`"${i.id}" is ${i.state}; a verdict needs a verifier to be checking it (record review first).`);
    if (!!opt.pass === !!opt.fail) die('Say exactly one of --pass or --fail.');
    const command = textOpt(opt, 'command') || die('Give the command the verifier ran with --command "<cmd>".');
    const output = textOpt(opt, 'output') || die('Give what the verifier saw with --output "<text>" or --output-file <path>. No evidence, no verdict.');
    i.verdicts.push({ verdict: opt.pass ? 'pass' : 'fail', by: i.verifier_agent, model: i.verifier_model, command, output: clip(output), at: now() });
    if (opt.pass) {
      i.state = 'verified';
      log(L, `${i.id}: verified by ${i.verifier_agent}.`);
    } else {
      i.attempts += 1;
      if (i.attempts >= MAX_FAILED_VERDICTS) {
        i.state = 'failed';
        log(L, `${i.id}: failed its check ${i.attempts} times; needs the user.`);
      } else {
        i.state = 'rework';
        log(L, `${i.id}: failed its check; going back to ${i.author}.`);
      }
    }
    save(root, L);
    if (i.state === 'failed') return `"${i.id}" has failed its check ${i.attempts} times. Stop retrying: show the user the evidence and ask what to do (then "retry" or "abort").`;
    return `Recorded: "${i.id}" is ${i.state}.`;
  },

  retry({ root, pos, opt }) { // the user said to try a failed item again
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    if (i.state !== 'failed') die(`"${i.id}" is ${i.state}, not failed.`);
    i.attempts = 0; i.state = 'rework';
    log(L, `${i.id}: user asked for another attempt. ${opt.why ?? ''}`.trim());
    save(root, L);
    return `Recorded: "${i.id}" is back in rework.`;
  },

  requeue({ root, pos, opt }) { // the agent on this item died or returned nothing usable
    const L = load(root); requireActive(L);
    if (!opt.why) die('Say what happened with --why "<text>".');
    if (opt.final) { // the verifier running the whole-plan check was lost
      if (L.run.final_check.state !== 'checking') die(`The whole-plan check is ${L.run.final_check.state}, not running.`);
      L.run.final_check.state = 'pending'; L.run.final_check.agent = null;
      log(L, `Whole-plan check requeued. ${opt.why}`);
      save(root, L);
      return renderNext(L);
    }
    const i = byId(L, pos[0]);
    if (i.state === 'building') { i.state = i.worker ? 'rework' : 'queued'; i.relaunch = true; }
    else if (i.state === 'checking') i.state = 'built';
    else die(`"${i.id}" is ${i.state}; only building or checking items can be requeued.`);
    log(L, `${i.id}: requeued. ${opt.why}`);
    save(root, L);
    return `Recorded: "${i.id}" is ${i.state} again.`;
  },

  fallback({ root, pos, opt }) { // the model was unavailable or out of quota: step down one tier, once
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    if (!opt.why) die('Say what failed with --why "<text>".');
    const role = i.state === 'checking' ? 'verifier' : i.state === 'building' ? 'author' : die(`"${i.id}" is ${i.state}; fallback is for an item whose agent just failed to run.`);
    const key = role === 'author' ? 'model' : 'verifier_model';
    const from = i[key];
    const to = STEP_DOWN[from];
    const already = i.model_history.some((h) => h.role === role && h.by !== 'user');
    if (!to || already) {
      i.waiting = { question: `${from} could not run for the ${role} of "${i.id}" (${opt.why}) and the one allowed step-down is used up. Which model should it use?`, was: role === 'author' ? (i.worker ? 'rework' : 'queued') : 'built', role };
      i.state = 'waiting_user';
      log(L, `${i.id}: no fallback left for the ${role}; needs the user.`);
      save(root, L);
      return `No automatic fallback left for "${i.id}". Ask the user: ${i.waiting.question}`;
    }
    i.model_history.push({ role, from, to, why: opt.why, at: now() });
    i[key] = to;
    if (role === 'author') i.relaunch = true; // a running agent cannot change model; the next author is a fresh agent
    i.state = role === 'author' ? (i.worker ? 'rework' : 'queued') : 'built';
    log(L, `${i.id}: ${role} model changed ${from} -> ${to}. ${opt.why}`);
    save(root, L);
    return `Recorded: the ${role} for "${i.id}" moves from ${from} to ${to}. Tell the user, then relaunch.`;
  },

  wait({ root, pos, opt }) { // something needs the user
    const L = load(root) ?? die('There is no swarm run in this folder.');
    const question = opt.question || die('Give the question for the user with --question "<text>".');
    // --about commits marks the question as the one about authors committing, so a plain yes can be recorded.
    const about = opt.about === 'commits' ? 'commits' : opt.about ? die('--about can only be "commits".') : undefined;
    if (opt.run) {
      if (L.run.status !== 'active') die(`The run is ${L.run.status}.`);
      L.run.status = 'waiting_user'; L.run.waiting = { question, ...(about && { about }) };
      log(L, `Run waiting on the user: ${question}`);
    } else {
      requireActive(L);
      const i = byId(L, pos[0]);
      if (['verified', 'waiting_user'].includes(i.state)) die(`"${i.id}" is ${i.state}.`);
      // A blocked author is still there, waiting for an answer, so the item returns to it (rework), not to the queue.
      i.waiting = { question, was: i.state === 'building' ? (i.author ? 'rework' : 'queued') : i.state === 'checking' ? 'built' : i.state, ...(about && { about }) };
      i.state = 'waiting_user';
      log(L, `${i.id}: waiting on the user: ${question}`);
    }
    save(root, L);
    return 'Recorded. Now ask the user that question and end your turn.';
  },

  answer({ root, pos, opt }) { // the user replied
    const L = load(root) ?? die('There is no swarm run in this folder.');
    if (opt.run) {
      if (L.run.status !== 'waiting_user') die('The run is not waiting on the user.');
      L.run.status = 'active'; L.run.waiting = null;
      log(L, `User answered the run question. ${opt.note ?? ''}`.trim());
    } else {
      requireActive(L);
      const i = byId(L, pos[0]);
      if (i.state !== 'waiting_user') die(`"${i.id}" is not waiting on the user.`);
      const role = i.waiting?.role ?? 'author';
      i.state = i.waiting?.was ?? 'queued'; i.waiting = null;
      if (opt.model) {
        if (!MODELS.includes(opt.model)) die(`model must be one of ${MODELS.join(', ')}.`);
        const key = role === 'verifier' ? 'verifier_model' : 'model';
        i.model_history.push({ role, from: i[key], to: opt.model, why: 'chosen by the user', by: 'user', at: now() });
        i[key] = opt.model;
        if (role === 'author') i.relaunch = true;
      }
      log(L, `${i.id}: user answered. ${opt.note ?? ''}`.trim());
    }
    save(root, L);
    return renderNext(L);
  },

  'ask-merge'({ root, opt }) { // git mode: the one question before anything reaches the user's branch
    const L = load(root); requireActive(L);
    if (L.run.mode !== 'git') die('There is nothing to merge in shared mode; the work is already in the user\'s folder.');
    if (!allVerified(L)) die('Not every item is verified, so there is nothing to merge yet.');
    // Asking again would replace the user's answer, so the question is asked once per run.
    if (L.run.merge.approved || L.run.merge.declined) die('The user has already answered the merge question.');
    // Items already merged mean the question was answered earlier, even if the answer was not recorded.
    if (L.items.some((i) => i.merged)) die('Some items are already merged, so the merge question has already been settled.');
    const question = textOpt(opt, 'question') || die('Give the question for the user with --question "<text>".');
    L.run.merge = { asked: true, approved: false, declined: false, words: null };
    L.run.status = 'waiting_user'; L.run.waiting = { question };
    fs.rmSync(path.join(root, '.swarm', MERGE_TURN_MARK), { force: true });
    log(L, `Asked the user about merging: ${question}`);
    save(root, L);
    return 'Recorded. Now ask the user that question and end your turn. Their answer can only be recorded after your turn has ended.';
  },

  'approve-merge'({ root, opt }) { // only after the user said yes in chat
    const L = load(root) ?? die('There is no swarm run in this folder.');
    const words = textOpt(opt, 'words') || die('Quote the user\'s approval with --words "<what they said>".');
    requireUserReply(root, L);
    L.run.merge = { asked: true, approved: true, declined: false, words };
    L.run.status = 'active'; L.run.waiting = null;
    log(L, `User approved merging: "${words}"`);
    save(root, L);
    return renderNext(L);
  },

  'decline-merge'({ root, opt }) {
    const L = load(root) ?? die('There is no swarm run in this folder.');
    const words = textOpt(opt, 'words') || die('Quote the user with --words "<what they said>".');
    requireUserReply(root, L);
    L.run.merge = { asked: true, approved: false, declined: true, words };
    L.run.status = 'active'; L.run.waiting = null;
    L.run.final_check.state = 'skipped';
    L.run.final_check.why = 'The user chose not to merge; each item is verified on its own branch.';
    log(L, `User declined merging: "${words}"`);
    save(root, L);
    return 'Recorded. Nothing will be merged. Record finish and tell the user where each branch is.';
  },

  merged({ root, pos }) { // git mode: this item's branch is now in the user's branch
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    if (!L.run.merge.approved) die('The user has not approved merging.');
    if (i.state !== 'verified') die(`"${i.id}" is ${i.state}; only verified items are merged.`);
    const proof = branchIsMerged(root, i.worker?.branch);
    if (proof === false) die(`Git says branch ${i.worker?.branch} is not in the current branch yet. Merge it first, then record merged.`);
    i.merged = true;
    log(L, `${i.id}: merged from ${i.worker?.branch}.`);
    save(root, L);
    return renderNext(L);
  },

  final({ root, opt }) {
    const L = load(root); requireActive(L);
    if (!allVerified(L)) die('The whole-plan check comes after every item is verified.');
    const fc = L.run.final_check;
    if (L.run.mode === 'git') {
      // After a decline the check is skipped (decline-merge set it), so there is nothing to run on a merged result.
      if (L.run.merge.declined) die('The user declined the merge, so there is no whole-plan check on the merged result. Record finish.');
      if (!L.run.merge.approved) die('In git mode the whole-plan check runs on the merged result. Ask the user about merging first (ask-merge).');
      const unmerged = L.items.filter((i) => !i.merged).map((i) => i.id);
      if (unmerged.length) die(`Merge these first and record "merged <id>" for each: ${unmerged.join(', ')}.`);
    }
    const picked = ['start', 'pass', 'fail', 'skip'].filter((k) => opt[k]);
    if (picked.length !== 1) die('Say exactly one of --start, --pass, --fail or --skip.');
    if (opt.start) {
      if (!['pending', 'failed'].includes(fc.state)) die(`The whole-plan check is ${fc.state}.`);
      if (typeof opt.agent !== 'string') die('Say which verifier runs it with --agent <name>.');
      registerAgent(L, opt.agent, 'verifier');
      fc.state = 'checking'; fc.agent = opt.agent;
    } else if (opt.skip) {
      fc.why = textOpt(opt, 'why') || die('Say why there is no whole-plan check with --why "<text>".');
      if (fc.command && !textOpt(opt, 'words')) die('A whole-plan check exists, so skipping it is the user\'s decision. Quote them with --words "<what they said>".');
      fc.state = 'skipped';
    } else {
      if (fc.state !== 'checking') die('Record "final --start --agent <verifier>" before the verdict, so the ledger knows who ran it.');
      fc.command = textOpt(opt, 'command') || fc.command || die('Give the command that was run with --command "<cmd>".');
      fc.output = clip(textOpt(opt, 'output') || die('Give what the verifier saw with --output "<text>" or --output-file <path>.'));
      fc.state = opt.pass ? 'passed' : 'failed';
    }
    log(L, `Whole-plan check: ${fc.state}.`);
    save(root, L);
    return renderNext(L);
  },

  reopen({ root, pos, opt }) { // a merge conflict or the whole-plan check showed a verified item is not right after all
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    // After a decline nothing is merged and the run can only finish, so reopening would leave it with no way out.
    if (L.run.merge.declined) die('The user declined the merge for this run; the work stays on its branches. Finish this run and start a new one to rework it.');
    if (i.state !== 'verified') die(`"${i.id}" is ${i.state}, not verified.`);
    if (!opt.why) die('Say why with --why "<text>".');
    i.state = 'rework';
    i.merged = false; // once fixed and verified again, its branch must be merged again
    L.run.final_check.state = 'pending'; L.run.final_check.output = null;
    log(L, `${i.id}: reopened. ${opt.why}`);
    save(root, L);
    return `Recorded: "${i.id}" is back in rework. After it is verified again it is merged again, and the whole-plan check runs again.`;
  },

  limits({ root, opt }) { // only the user can raise a limit
    const L = load(root) ?? die('There is no swarm run in this folder.');
    const words = textOpt(opt, 'words') || die('Limits are the user\'s decision. Quote them with --words "<what they said>".');
    const set = (key, flag, min) => {
      if (opt[flag] === undefined) return;
      const n = Number(opt[flag]);
      if (!Number.isInteger(n) || n < min) die(`--${flag} must be a whole number of at least ${min}.`);
      L.run.limits[key] = n;
    };
    set('max_agents', 'max-agents', 2);
    set('max_parallel_authors', 'max-authors', 1);
    log(L, `Limits now ${L.run.limits.max_parallel_authors} authors at once, ${L.run.limits.max_agents} agents. User said: "${words}"`);
    save(root, L);
    return `Recorded: up to ${L.run.limits.max_parallel_authors} authors at once and ${L.run.limits.max_agents} agents in this run.`;
  },

  amend({ root, pos, opt }) { // the user changed what an item covers or how it is checked
    const L = load(root); requireActive(L);
    const i = byId(L, pos[0]);
    const words = textOpt(opt, 'words') || die('Changing a plan item is the user\'s decision. Quote them with --words "<what they said>".');
    if (!['queued', 'rework', 'failed'].includes(i.state)) {
      die(`"${i.id}" is ${i.state}. An item can be changed only while it is queued, in rework or failed, so a check is never swapped under work that is waiting to be verified.`);
    }
    if (opt.title) i.title = textOpt(opt, 'title');
    if (opt.check) i.check = textOpt(opt, 'check') || die('--check cannot be empty.');
    if (opt.files) {
      const files = textOpt(opt, 'files').split(',').map((f) => f.trim()).filter(Boolean);
      if (!files.length) die('--files needs a comma-separated list of files or folders.');
      const bad = files.filter(hasWildcard);
      if (bad.length) die(`Wildcard patterns are not allowed: ${bad.join(', ')}. List files, or folders ending in "/".`);
      const outside = files.map(badFilePath).find(Boolean); // the same path rule as planFromInput
      if (outside) die(outside);
      const busy = L.items.filter((x) => x.id !== i.id && x.state === 'building' && x.files.some((a) => files.some((b) => filesOverlap(a, b))));
      if (busy.length) die(`${busy.map((x) => x.id).join(', ')} is being built right now in those files. Wait for it to report first.`);
      i.files = files;
      const { after, wave } = computeWaves(L.items);
      for (const x of L.items) { x.after = [...after.get(x.id)]; x.wave = wave.get(x.id); }
    }
    log(L, `${i.id}: amended. User said: "${words}"`);
    save(root, L);
    return `Recorded: "${i.id}" now owns ${i.files.join(', ')} and is checked by: ${i.check}`;
  },

  finish({ root }) {
    const L = load(root); requireActive(L);
    const open = L.items.filter((i) => i.state !== 'verified');
    if (open.length) die(`Not finished. Unverified: ${open.map((i) => `${i.id} (${i.state})`).join(', ')}.`);
    if (!['passed', 'skipped'].includes(L.run.final_check.state)) die(`Not finished. The whole-plan check is ${L.run.final_check.state}.`);
    if (L.run.mode === 'git' && !L.run.merge.declined) {
      if (!L.run.merge.approved) die('Not finished. The user has not been asked about merging (ask-merge).');
      const unmerged = L.items.filter((i) => !i.merged).map((i) => i.id);
      if (unmerged.length) die(`Not finished. Approved but not merged yet: ${unmerged.join(', ')}.`);
    }
    L.run.status = 'done';
    log(L, 'Run finished.');
    save(root, L);
    const hist = path.join(root, '.swarm', 'history');
    fs.mkdirSync(hist, { recursive: true });
    fs.copyFileSync(ledgerPath(root), path.join(hist, `${L.run.id}.json`));
    return renderStatus(L);
  },

  abort({ root, opt }) { // only when the user asks to stop
    const L = load(root) ?? die('There is no swarm run in this folder.');
    if (!opt.why) die('Say why with --why "<text>".');
    L.run.status = 'aborted';
    log(L, `Run aborted. ${opt.why}`);
    save(root, L);
    // Keep a copy, so the cleanup listing still knows this run's branches after a new run starts.
    const hist = path.join(root, '.swarm', 'history');
    fs.mkdirSync(hist, { recursive: true });
    fs.copyFileSync(ledgerPath(root), path.join(hist, `${L.run.id}.json`));
    return 'Recorded: the run is aborted. Nothing was deleted; branches and working copies are untouched.';
  },
};

// Text given either inline (--key "…") or in a file (--key-file path). Always trimmed, so blank text counts as none.
function textOpt(opt, key) {
  const file = opt[`${key}-file`];
  if (file) {
    try { return fs.readFileSync(path.resolve(String(file)), 'utf8').trim(); } catch { die(`Could not read the file given for --${key}-file: ${file}`); }
  }
  return typeof opt[key] === 'string' ? opt[key].trim() : '';
}

// ---------------------------------------------------------------- plain-English output

// The evidence to show for one item. A verifier often reports several items in one reply, and the whole reply
// may be recorded against each of them; show this item's own "[pass] <id> | …" line when there is one.
function proofFor(id, output) {
  const lines = String(output ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const own = lines.find((l) => new RegExp(`\\]\\s*${id}\\s*\\|`).test(l));
  const text = (own ?? lines.join(' ')).replace(/\s+/g, ' ');
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export function renderStatus(L, consent = undefined) {
  const count = (s) => L.items.filter((i) => i.state === s).length;
  const lines = [
    `Goal: ${L.run.goal.title}${L.run.goal.line ? ` (${L.run.goal.line})` : ''}`,
    `Run: ${L.run.status} | ${count('verified')} of ${L.items.length} items verified | ` +
      `${Object.keys(L.run.agents).length} of ${L.run.limits.max_agents} agents used | ${L.run.mode} mode` +
      `${L.run.start_commit ? ` | start commit ${L.run.start_commit}` : ''}`,
  ];
  if (L.run.waiting) lines.push(`Waiting on you: ${L.run.waiting.question}`);
  lines.push('');
  for (const i of L.items) {
    const last = i.verdicts[i.verdicts.length - 1];
    lines.push(`[${i.state}] ${i.id}: ${i.title} (wave ${i.wave}, ${i.model}: ${i.reason})`);
    if (i.derived.length) lines.push(`    inferred, not in your plan: ${i.derived.join(', ')}`);
    if (i.author) {
      const used = L.run.usage?.[i.author]?.tokens;
      lines.push(`    author: ${i.author}${L.run.handles?.[i.author] ? ` (id ${L.run.handles[i.author]})` : ''}` +
        `${i.worker?.branch ? `, branch ${i.worker.branch}` : ''}${i.worker?.worktree ? `, folder ${i.worker.worktree}` : ''}` +
        `${used !== undefined ? `, ${fmtTokens(used)} tokens` : ''}`);
    }
    if (i.verifier_agent) lines.push(`    verifier: ${i.verifier_agent}${L.run.handles?.[i.verifier_agent] ? ` (id ${L.run.handles[i.verifier_agent]})` : ''}`);
    if (last) lines.push(`    last check: ${last.verdict} by ${last.by} on ${last.model}: ${last.command}`);
    if (i.state === 'verified' && last) lines.push(`    proof: ${proofFor(i.id, last.output)}`);
    for (const h of i.model_history) lines.push(`    model change (${h.role}): ${h.from} -> ${h.to}. ${h.why}`);
    if (i.waiting) lines.push(`    waiting on you: ${i.waiting.question}`);
  }
  const fc = L.run.final_check;
  lines.push('', `Whole-plan check: ${fc.state}${fc.command ? ` (${fc.command})` : ''}${fc.agent ? `, by ${fc.agent}` : ''}${fc.why ? `: ${fc.why}` : ''}`);
  if (fc.state === 'passed' && fc.output) lines.push(`    proof: ${clip(fc.output, 200).replace(/\s+/g, ' ')}`);
  if (L.run.setup) lines.push(`Setup each agent runs first: ${L.run.setup}`);
  if (L.run.mode === 'git') {
    const merged = L.items.filter((i) => i.merged).map((i) => i.id);
    if (L.run.merge.approved) lines.push(`Merge: approved by the user ("${L.run.merge.words}"). Merged so far: ${merged.join(', ') || 'none'}.`);
    else if (L.run.merge.declined) lines.push(`Merge: declined by the user ("${L.run.merge.words}"). The work stays on its branches.`);
    else lines.push(`Merge: ${L.run.merge.asked ? 'asked, waiting for the user' : 'not asked yet'}. Nothing has been merged.`);
    if (consent !== undefined) {
      lines.push(consent
        ? `Commit approval: on record since ${String(consent.at).slice(0, 10)} ("${consent.words}")`
        : 'Commit approval: not on record for this project.');
    }
  }
  const use = usageSummary(L);
  if (use.rows.length) {
    lines.push('', 'Agent usage, as Claude Code reported it (the coordinator\'s own usage is not included):');
    for (const r of use.rows) {
      lines.push(`    ${r.name} (${r.role}${r.model ? `, ${r.model}` : ''}): ${r.tokens === null ? 'not recorded' : `${fmtTokens(r.tokens)} tokens`}`);
    }
    if (use.total) {
      lines.push(`    Total recorded: ${fmtTokens(use.total)} tokens (${Object.entries(use.byModel).map(([m, n]) => `${m} ${fmtTokens(n)}`).join(', ')})` +
        `${use.missing.length ? `. Not recorded for ${use.missing.length} agent${use.missing.length === 1 ? '' : 's'}, so the true total is higher.` : ''}`);
    }
  }
  return lines.join('\n');
}

function renderNext(L) {
  if (L.run.status === 'waiting_user') return `Waiting on the user: ${L.run.waiting?.question ?? ''}`;
  if (L.run.status !== 'active') return `The run is ${L.run.status}.`;
  const actions = nextActions(L);
  const flying = L.items.filter((i) => i.state === 'building' || i.state === 'checking').map((i) => `${i.id} (${i.state})`);
  if (L.run.final_check.state === 'checking') flying.push(`the whole-plan check (${L.run.final_check.agent})`);
  const onUser = L.items.filter((i) => i.state === 'waiting_user' || i.state === 'failed').map((i) => `${i.id} (${i.state})`);
  const lines = [];
  if (actions.length) lines.push('Do now:', ...actions.map((a) => `- ${a.text}`));
  if (flying.length) lines.push(`Running, wait for them: ${flying.join(', ')}`);
  if (onUser.length) lines.push(`Needs the user: ${onUser.join(', ')}`);
  if (!actions.length && flying.length) lines.push('Nothing to hand out. End your turn and wait for the running agents to report.');
  return lines.join('\n');
}

// ---------------------------------------------------------------- command line

export function parseArgs(argv) {
  const pos = [], opt = {};
  for (let n = 0; n < argv.length; n++) {
    const a = argv[n];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 2) { opt[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const next = argv[n + 1];
    if (next === undefined || /^--[a-z]/.test(next)) opt[a.slice(2)] = true;
    else { opt[a.slice(2)] = next; n++; }
  }
  return { pos, opt };
}

// How long a changing command waits for a held lock: SWARM_LOCK_WAIT_MS (positive integer, ms), default 8000.
export function lockWaitMs(env = process.env) {
  const raw = env.SWARM_LOCK_WAIT_MS;
  return typeof raw === 'string' && /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : 8000;
}

// Every command reads the ledger, changes it and writes it back. Two at once would lose one change,
// so each takes a lock file first. A lock older than 30 seconds is treated as left over from a crash.
function withLock(root, fn) {
  const dir = path.join(root, '.swarm');
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, '.lock');
  const deadline = Date.now() + lockWaitMs(); // SWARM_LOCK_WAIT_MS, default 8000 ms
  for (;;) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.rmSync(lock, { force: true }); continue; } } catch { /* the lock vanished between the two calls: just try again */ }
      if (Date.now() > deadline) die('The ledger is busy. Run ledger commands one at a time, then try again.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

export function runCli(argv, cwd = process.cwd()) {
  const [name, ...rest] = argv;
  const cmd = COMMANDS[name];
  if (!cmd) {
    return { code: 1, out: `Usage: node ledger.mjs <command>\nCommands: ${Object.keys(COMMANDS).join(', ')}` };
  }
  try {
    const { pos, opt } = parseArgs(rest);
    const here = process.env.SWARM_ROOT ? path.resolve(process.env.SWARM_ROOT) : path.resolve(cwd);
    const root = name === 'init' ? here : (findRoot(cwd) ?? (NEEDS_NO_RUN.has(name) ? here : null));
    if (READ_ONLY.has(name) || !root) return { code: 0, out: cmd({ root, pos, opt }) };
    return { code: 0, out: withLock(root, () => cmd({ root, pos, opt })) };
  } catch (e) {
    if (e instanceof UserError) return { code: 1, out: `Not done: ${e.message}` };
    throw e;
  }
}

const isMain = (() => {
  try { return fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase() === fs.realpathSync(process.argv[1]).toLowerCase(); } catch { return false; }
})();

if (isMain) {
  const { code, out } = runCli(process.argv.slice(2));
  (code === 0 ? console.log : console.error)(out);
  process.exit(code);
}
