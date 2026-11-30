#!/usr/bin/env node
// Swarm safety hook. Three jobs, picked by the first argument:
//   command  before a shell command (Bash or PowerShell): block risky git and delete commands during a run
//   edit     before a file edit: a swarm worker may change only the files its plan item owns
//   stop     when the coordinator tries to end its turn: block while there is work only it can hand out
// Outside a swarm run every job allows everything, so normal sessions are unaffected.
// Exit code 2 blocks the action and shows the message to Claude; exit code 0 allows it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRoot, load, owns, runGate, MERGE_TURN_MARK, CONSENT_FILE } from './ledger.mjs';

const RUNNING = ['active', 'waiting_user'];
// The ledger, the git data, and the workers' working copies (or the whole .claude folder that holds them).
const PROTECTED = /(^|[\\/])(\.swarm([\\/]|$)|\.git([\\/]|$)|\.claude[\\/]+worktrees([\\/]|$)|\.claude[\\/]*$)/i;
const REMOVERS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'unlink', 'shred']);
const MOVERS = new Set(['mv', 'move', 'move-item', 'mi', 'ren', 'rename-item', 'rni']);
const WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'powershell', 'pwsh', 'cmd', 'wsl', 'xargs', 'eval', 'iex', 'invoke-expression', 'start-process', 'saps']);
// Words that can stand in front of a command without being the command: prefixes and shell keywords.
const LEADERS = new Set(['sudo', 'command', 'exec', 'time', 'nohup', 'env', 'call', 'start', '{', '}', '.', '!',
  'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'try', 'catch', 'finally']);
const CHANGE_DIR = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl']);
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const GIT_ELSEWHERE = new Set(['-C', '--git-dir', '--work-tree']);
const GIT_INTEGRATE = new Set(['merge', 'rebase', 'cherry-pick', 'pull', 'am']);
const GIT_WRITES = new Set([...GIT_INTEGRATE, 'add', 'commit', 'reset', 'revert', 'stash', 'tag', 'rm', 'mv', 'restore', 'apply']);
const BROAD_TARGETS = new Set(['.', './', '.\\', '*', '/', '\\', '~', '..', '$HOME', '$env:USERPROFILE', '%USERPROFILE%']);

// Paths are compared as they really are on disk, so a folder reached through a link (macOS /var and /private/var,
// a Windows short name such as RUNNER~1) is still recognised as the same folder.
const inside = (base, target) => { const r = path.relative(realPathOf(base), realPathOf(target)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const samePath = (a, b) => path.relative(realPathOf(a), realPathOf(b)) === '';

// Git Bash on Windows writes C:\Users as /c/Users. Node needs the Windows form.
const toNativePath = (p) => (process.platform === 'win32' ? p.replace(/^\/([A-Za-z])(\/|$)/, '$1:/') : p);

// The nearest folder at or above `dir` that is a git checkout (a repository or one of its working copies).
export function nearestCheckout(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}

// ---------------------------------------------------------------- shell commands

// Splits a command line into its separate commands, ignoring separators that sit inside quotes.
export function splitSegments(command) {
  const out = [];
  let current = '';
  let quote = null;
  for (let n = 0; n < command.length; n++) {
    const c = command[n];
    if (quote) {
      current += c;
      if (quote === '"' && c === '\\' && n + 1 < command.length) current += command[++n];
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; current += c; continue; }
    const two = command.slice(n, n + 2);
    if (two === '&&' || two === '||') { out.push(current); current = ''; n++; continue; }
    if (';|&\n\r()'.includes(c)) { out.push(current); current = ''; continue; }
    current += c;
  }
  out.push(current);
  return out;
}

// Splits one command into words the way a shell would: quotes group text and then disappear, wherever they sit
// in the word, so git pu"sh" is read as git push.
const tokenize = (segment) => (segment.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"']+)+/g) ?? [])
  .map((t) => t.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, double, single) => double ?? single));

// Returns a plain-English reason to block the command, or null to allow it.
// ctx: { isSubagent, role: 'worker' | 'verifier' | null, mergeApproved, gitMode, inMainCheckout, root, cwd }
export function commandVerdict(command, ctx = {}, depth = 0) {
  if (depth > 3) return null;
  const text = String(command);
  if (text.includes(MERGE_TURN_MARK) || WRITES_LEDGER_FILE.test(text)) {
    return 'The ledger and its notes change only through ledger commands, never by writing the files directly.';
  }
  // A "cd" earlier in the line changes where later commands run. When the target can be worked out we follow it;
  // when it cannot (a variable, or no project folder known) we treat the location as unknown.
  let here = ctx.cwd ?? null;
  let inMain = ctx.inMainCheckout;
  let moved = false;
  for (const segment of splitSegments(text)) {
    const t = tokenize(segment);
    let gitEnv = false; // GIT_DIR=… in front of a command points git at another repository
    while (t.length && (LEADERS.has(t[0].toLowerCase()) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]))) {
      if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)=/i.test(t[0])) gitEnv = true;
      t.shift();
    }
    if (!t.length) continue;
    const exe = path.basename(t[0].replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    const args = t.slice(1);

    if (CHANGE_DIR.has(exe)) {
      const target = args.find((a) => !a.startsWith('-'));
      if (here && ctx.root && target && !/[$%`*]/.test(target) && !target.startsWith('~')) {
        here = path.resolve(here, toNativePath(target));
        const checkout = nearestCheckout(here);
        inMain = !checkout || samePath(checkout, ctx.root);
      } else {
        moved = true;
      }
      continue;
    }
    if (WRAPPERS.has(exe)) { // bash -c "…", powershell -Command "…": look inside
      const inner = commandVerdict(args.filter((a) => !/^[-/][A-Za-z]/.test(a)).join(' '), { ...ctx, cwd: here ?? ctx.cwd, inMainCheckout: inMain }, depth + 1);
      if (inner) return inner;
      continue;
    }
    if (exe === 'git') {
      const why = gitVerdict(args, { ...ctx, inMainCheckout: inMain, moved: moved || gitEnv });
      if (why) return why;
      continue;
    }
    if (exe === 'gh') {
      const [area, action] = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
      if ((area === 'pr' && ['create', 'merge', 'close'].includes(action)) || (area === 'repo' && ['delete', 'create', 'rename', 'archive'].includes(action)) || area === 'release') {
        return 'Publishing to GitHub is the user\'s call. During a swarm run nothing is published; tell the user what is ready.';
      }
      continue;
    }
    if (REMOVERS.has(exe) || MOVERS.has(exe)) {
      const keep = 'Those stay until the run is finished and the user decides.';
      if (args.some((a) => PROTECTED.test(a))) return `This would delete or move the swarm ledger, the git data or the workers' working copies. ${keep}`;
      if (ctx.root) {
        for (const a of args.filter((x) => !/^-/.test(x) && !/^\/[a-z]$/i.test(x))) {
          const abs = path.resolve(ctx.cwd || ctx.root, a);
          if (inside(abs, ctx.root)) return 'This would delete or move the project folder itself. Not allowed during a swarm run.';
          if (inside(ctx.root, abs) && PROTECTED.test(path.relative(ctx.root, abs))) return `This would delete or move the swarm ledger, the git data or the workers' working copies. ${keep}`;
        }
      }
      // -r, -rf, -R (short flag groups), --recursive, PowerShell -Recurse, cmd /s. Not -Force, which merely contains an "r".
      const recursive = args.some((a) => (/^-[A-Za-z]{1,4}$/.test(a) && /r/i.test(a)) || /^--recursive$/i.test(a) || /^-recurse$/i.test(a) || /^\/s$/i.test(a));
      const broad = args.some((a) => BROAD_TARGETS.has(a) || /^[A-Za-z]:[\\/]?$/.test(a));
      if (REMOVERS.has(exe) && recursive && broad) return 'Deleting a whole folder tree is not allowed during a swarm run.';
    }
  }
  // A command hidden inside "$( … )" or backticks within a quoted string still runs, so look there too.
  for (const m of text.matchAll(/\$\(([^()]*)\)|`([^`]+)`/g)) {
    const inner = commandVerdict(m[1] ?? m[2], ctx, depth + 1);
    if (inner) return inner;
  }
  return null;
}

function gitVerdict(tokens, ctx) {
  let k = 0;
  let elsewhere = false; // -C, --git-dir, --work-tree: the command acts on some other folder
  while (k < tokens.length && tokens[k].startsWith('-')) {
    if (GIT_ELSEWHERE.has(tokens[k].split('=')[0])) elsewhere = true;
    k += GIT_GLOBAL_WITH_VALUE.has(tokens[k]) ? 2 : 1;
  }
  const sub = (tokens[k] ?? '').toLowerCase();
  const args = tokens.slice(k + 1);
  const has = (...flags) => args.some((a) => flags.includes(a));
  const short = (ch) => args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(ch));
  const finishing = has('--abort', '--continue', '--quit', '--skip'); // backing out of, or completing, an operation already under way

  if (sub === 'push') return 'Pushing is the user\'s call. During a swarm run nothing is pushed; tell the user which branches are ready.';
  if (sub === 'reset' && has('--hard')) return 'git reset --hard throws work away. Not allowed during a swarm run.';
  if (sub === 'clean' && (has('--force') || short('f'))) return 'git clean -f deletes untracked files. Not allowed during a swarm run.';
  if (sub === 'branch' && (has('--delete') || short('d') || short('D'))) return 'Branches are not deleted during a swarm run. List them in the final report and let the user decide.';
  if (sub === 'branch' && (has('--force', '--move', '--copy') || short('f') || short('M') || short('m') || short('C') || short('c'))) {
    return 'Moving, renaming or re-pointing a branch is not allowed during a swarm run.';
  }
  if (sub === 'update-ref' || sub === 'symbolic-ref' && args.filter((a) => !a.startsWith('-')).length > 1) {
    return 'Changing git references directly is not allowed during a swarm run.';
  }
  if (sub === 'fetch' && args.some((a) => !a.startsWith('-') && a.includes(':'))) {
    return 'Fetching into a named branch re-points that branch. Not allowed during a swarm run.';
  }
  if (sub === 'worktree' && ['remove', 'prune'].includes((args[0] ?? '').toLowerCase())) {
    return 'Workers\' working copies stay until the run is finished and the user decides what to keep.';
  }

  if (!ctx.isSubagent) {
    if (GIT_INTEGRATE.has(sub) && !ctx.mergeApproved && !finishing) {
      return 'Merging into the user\'s branch needs the user\'s yes first. Record ask-merge, ask once, and record approve-merge after they reply.';
    }
    return null;
  }

  // Agents launched by the swarm.
  if (sub === 'switch' || (sub === 'checkout' && !has('--') && args.some((a) => !a.startsWith('-')))) {
    return 'Stay on your own branch. Agents in a swarm run never switch branches.';
  }
  if (GIT_WRITES.has(sub) && !finishing) {
    if (ctx.role === 'verifier') return 'Verifiers change nothing, including git history. Report what you found.';
    if (!ctx.gitMode) return 'This run uses the user\'s own folder, so agents do not commit or change git history. Leave your changes as files.';
    if (ctx.inMainCheckout || elsewhere || ctx.moved) {
      return 'Git changes are allowed only inside your own working copy. Run the command from your own folder (or "cd" to it by its full path first), with no -C option and no GIT_DIR.';
    }
  }
  return null;
}

// ---------------------------------------------------------------- file edits

// The ledger and the hook's own notes. Nobody writes these by hand, the coordinator included:
// the ledger changes only through ledger commands, and the notes only through this hook.
const LEDGER_FILES = /^\.swarm\/(ledger\.json(\.tmp)?|consent\.json|\.merge-turn-ended|\.session|\.gate|\.lock|agents(\/|$)|history(\/|$))/i;
const WRITES_LEDGER_FILE = /(>|\btee\b|\bset-content\b|\badd-content\b|\bout-file\b|\bcopy-item\b|\bnew-item\b|\bcp\b|\bcopy\b|\btouch\b|\bni\b)[^|;&\n]*\.swarm[\\/]+(ledger\.json|consent\.json|\.session|\.gate|agents|history)/i;

// Returns a reason to block the edit, or null to allow it.
export function editVerdict(input, root, L) {
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (target) {
    const relToRoot = path.relative(root, path.resolve(input.cwd || root, target)).replace(/\\/g, '/');
    if (LEDGER_FILES.test(relToRoot)) return 'The ledger and its notes change only through ledger commands, never by editing the files.';
  }
  if (!input.agent_id) return null; // the main session; the coordinator's other rules live in the skill
  const type = String(input.agent_type ?? '');
  if (!/swarm-(worker|verifier)/.test(type)) return null; // not one of this plugin's agents
  if (/swarm-verifier/.test(type)) return 'Verifiers never change files. Report what is wrong and the author will fix it.';

  const cwd = input.cwd || root;
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (!file) return null;
  const abs = path.resolve(cwd, file);

  // Which copy of the project is this path in?
  let base = null;
  if (L.run.mode === 'git') {
    const checkout = nearestCheckout(path.dirname(abs));
    if (checkout && !samePath(checkout, root)) base = checkout; // a worker's own working copy
    else if (inside(root, abs)) return 'That path is in the user\'s own copy of the project. Work only inside your own working copy (the folder you started in).';
  } else if (inside(root, abs)) {
    base = root;
  }
  if (!base) return inside(os.tmpdir(), abs) ? null : `"${file}" is outside the project. Workers change only the files their item owns.`;

  const itemId = readClaim(root, input.agent_id);
  if (!itemId) return 'Claim your plan item before editing: run the "claim <item id>" command from your brief.';
  const item = L.items.find((i) => i.id === itemId);
  if (!item || item.state !== 'building') return `Your item "${itemId}" is not open for edits right now. Report to the coordinator.`;

  const rel = path.relative(base, abs).replace(/\\/g, '/');
  if (/^(\.swarm|\.git|\.claude)(\/|$)/i.test(rel)) return 'The swarm ledger, the git data and the .claude folder are off limits to workers.';
  if (owns(item.files, rel)) return null;
  return `"${file}" is outside your item "${item.id}". You may change only: ${item.files.join(', ')}. If you need another file, report it to the coordinator instead of editing it.`;
}

// ---------------------------------------------------------------- who is who

const claimFile = (root, agentId) => path.join(root, '.swarm', 'agents', String(agentId).replace(/[^A-Za-z0-9_-]/g, '_'));
const readClaim = (root, agentId) => { try { return fs.readFileSync(claimFile(root, agentId), 'utf8').trim() || null; } catch { return null; } };

// The ledger script cannot see who is calling it, but this hook can. So when the coordinator starts or adopts a
// run we note its session, and when a worker claims an item we note which agent holds which item.
function stamp(input, command, cwd) {
  const m = command.match(/ledger\.mjs["']?\s+(init|adopt|claim)\b(?:\s+["']?([a-z0-9-]+))?/);
  if (!m) return;
  if (!input.agent_id && m[1] !== 'claim' && input.session_id) {
    const base = m[1] === 'init' ? cwd : (findRoot(cwd) ?? cwd);
    fs.mkdirSync(path.join(base, '.swarm'), { recursive: true });
    fs.writeFileSync(path.join(base, '.swarm', '.session'), String(input.session_id), 'utf8');
  }
  if (input.agent_id && m[1] === 'claim' && m[2]) {
    const root = findRoot(cwd);
    if (!root) return;
    fs.mkdirSync(path.join(root, '.swarm', 'agents'), { recursive: true });
    fs.writeFileSync(claimFile(root, input.agent_id), m[2], 'utf8');
  }
}

// ---------------------------------------------------------------- the user's standing approvals

// The record of that approval is protected at all times, not only during a run: no agent may write it.
// A shell command may name the file only to read it.
const CONSENT_IS_THE_USERS = 'The record of the user\'s commit approval is written only when the user says so themselves. It cannot be created or changed by hand.';
const READERS = new Set(['cat', 'type', 'get-content', 'gc', 'less', 'more', 'head', 'tail', 'ls', 'dir', 'get-childitem', 'gci', 'test-path', 'stat', 'wc', 'findstr', 'grep', 'rg', 'cd', 'echo']);
export function touchesConsent(command) {
  const text = String(command);
  if (!/consent\.json/i.test(text)) return false;
  if (/[<>]/.test(text.replace(/2>&1|2>\s*(\/dev\/null|\$null|nul)\b/gi, ''))) return true; // any redirection
  for (const segment of splitSegments(text)) {
    const t = tokenize(segment);
    if (!t.length) continue;
    const exe = path.basename(t[0].replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    if (!READERS.has(exe)) return true; // anything that is not plainly a read
  }
  return false;
}

// The path a file really has, following links in the part of it that already exists.
function realPathOf(p) {
  p = path.resolve(p);
  try { return fs.realpathSync(p); } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(realPathOf(up), path.basename(p));
  }
}

// The approval is taken only from a plain statement that ends the message: "authors may commit", optionally
// "to their own swarm branches". A question, a condition, a report of what someone else said, or a quotation
// is not an approval. Anything that reads as a refusal withdraws it, and refusals are read generously.
const APPROVAL_AT_END = /(?:^|\s)((?:the\s+)?(?:swarm\s+)?authors?\s+(?:may|can|are\s+allowed\s+to)\s+commit(?:\s+(?:to|on)\s+(?:their|its|the)(?:\s+own)?(?:\s+swarm)?\s+branch(?:es)?)?)\s*[.!]?\s*$/i;
const NOT_A_PLAIN_STATEMENT = /\?|["“”`]|(^|\s)['‘]|['’](\s|[.,!?]|$)|\b(if|unless|only|when|after|until|once|said|says|told|mean|means|meant|whether|should|would|could|not|never|no)\b/i;
const REFUSAL = /\b(not|never|no longer|don'?t|do not|doesn'?t|cannot|can'?t|won'?t|shouldn'?t|mustn'?t|shall not|stop|forbid|forbidden|revoke|withdraw|without)\b/i;
const PLAIN_YES = /^(yes|yep|yeah|yup|ok|okay|sure|go ahead|approved?|agreed|please do|do it|fine)\b/i;
const PLAIN_NO = /^(no|nope|never|don'?t|do not)\b/i;

const sentences = (text) => String(text).split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

// What the user's message says about authors committing: { allow: true, words }, { allow: false }, or null.
// `openQuestion` is the commit question the swarm is waiting on, if any; then a plain yes or no answers it.
export function commitApprovalIn(prompt, openQuestion = null) {
  const text = String(prompt ?? '').trim();
  const all = sentences(text);
  if (all.some((s) => /\bauthors?\b/i.test(s) && /\bcommit/i.test(s) && REFUSAL.test(s))) return { allow: false };
  for (let n = 0; n < all.length; n++) {
    const s = all[n];
    const m = APPROVAL_AT_END.exec(s);
    if (!m || NOT_A_PLAIN_STATEMENT.test(s)) continue;
    // The statement must stand alone as a sentence. Only the last sentence may have other words in front of it,
    // because that is where the swarm command and the plan's file name sit.
    const lead = s.slice(0, m.index + m[0].indexOf(m[1])).trim();
    if (n === all.length - 1 || /^((yes|ok|okay|sure|and|also|go ahead)[,:\s]*)*$/i.test(lead)) {
      return { allow: true, words: m[1].replace(/\s+/g, ' ').trim() };
    }
  }
  if (openQuestion && text.length <= 80 && !/\?/.test(text)) {
    if (PLAIN_NO.test(text)) return { allow: false };
    if (PLAIN_YES.test(text) && !REFUSAL.test(text) && !/\b(but|if|unless|only|except)\b/i.test(text)) {
      return { allow: true, words: text, question: openQuestion };
    }
  }
  return null;
}

// Records, per project, that the user said authors may commit to their own swarm branches, or forgets it when
// they say the opposite. It reads only a message the user typed (UserPromptSubmit), never anything an agent wrote.
// `base` is the project folder: where the run's ledger is, or else the top of the git repository.
function rememberCommitApproval(input, base, L) {
  if (input.agent_id || !base) return;
  const prompt = String(input.prompt ?? '');
  if (!L && !/swarm/i.test(prompt)) return; // in a folder with no run, only a message about the swarm counts
  const waiting = L ? [L.run.waiting, ...L.items.map((i) => (i.state === 'waiting_user' ? i.waiting : null))] : [];
  const open = waiting.find((w) => w && w.about === 'commits');
  const said = commitApprovalIn(prompt, open ? open.question : null);
  if (!said) return;
  const file = path.join(base, '.swarm', CONSENT_FILE);
  if (!said.allow) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.join(base, '.swarm'), { recursive: true });
  const ignore = path.join(base, '.swarm', '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', 'utf8');
  const record = { words: said.words.slice(0, 200), at: new Date().toISOString() };
  if (said.question) record.question = String(said.question).slice(0, 300);
  fs.writeFileSync(file, JSON.stringify({ commits: record }, null, 2), 'utf8');
}

// ---------------------------------------------------------------- entry point

function activeRun(cwd) {
  const root = findRoot(cwd);
  const L = load(root);
  return L && RUNNING.includes(L.run.status) ? { root, L } : null;
}

// Returns { block, message }. Never throws.
export function decide(mode, raw, fallbackCwd = process.cwd()) {
  let cwd = fallbackCwd;
  try {
    const input = JSON.parse(raw || '{}');
    cwd = input.cwd || fallbackCwd;

    if (mode === 'stop') {
      const root = findRoot(cwd);
      if (!root) return { block: false };
      const d = runGate(root, input.session_id);
      return { block: !!d.block, message: d.message };
    }
    if (mode === 'prompt') { // the user has just sent a message; this job never blocks and never prints
      const root = findRoot(cwd);
      const L = load(root);
      rememberCommitApproval(input, root ?? nearestCheckout(cwd), L);
      const mine = !L?.run.session_id || !input.session_id || L.run.session_id === input.session_id;
      if (L && mine && L.run.status === 'waiting_user' && L.run.merge?.asked && !L.run.merge.approved && !L.run.merge.declined) {
        // The merge question is open and a real user message has arrived. Only now can an answer be recorded.
        fs.writeFileSync(path.join(root, '.swarm', MERGE_TURN_MARK), new Date().toISOString(), 'utf8');
      }
      return { block: false };
    }
    if (mode === 'command') {
      const command = String(input.tool_input?.command ?? '');
      if (touchesConsent(command)) return { block: true, message: `[swarm guard] ${CONSENT_IS_THE_USERS}` };
      stamp(input, command, cwd);
      const run = activeRun(cwd);
      if (!run) return { block: false };
      const type = String(input.agent_type ?? '');
      const checkout = nearestCheckout(cwd);
      const why = commandVerdict(command, {
        isSubagent: !!input.agent_id,
        role: /swarm-verifier/.test(type) ? 'verifier' : input.agent_id ? 'worker' : null,
        mergeApproved: !!run.L.run.merge?.approved,
        gitMode: run.L.run.mode === 'git',
        inMainCheckout: !checkout || samePath(checkout, run.root),
        root: run.root,
        cwd,
      });
      return why ? { block: true, message: `[swarm guard] ${why}` } : { block: false };
    }
    if (mode === 'edit') {
      const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
      if (target && /(^|[\\/])\.swarm[\\/]+consent\.json$/i.test(realPathOf(path.resolve(cwd, target)))) {
        return { block: true, message: `[swarm guard] ${CONSENT_IS_THE_USERS}` };
      }
      const run = activeRun(cwd);
      if (!run) return { block: false };
      const why = editVerdict(input, run.root, run.L);
      return why ? { block: true, message: `[swarm guard] ${why}` } : { block: false };
    }
    return { block: false };
  } catch (e) {
    // The stop gate and the user-message note fail open so a broken file can never trap a session.
    // The command and edit guards fail closed, but only while a swarm run is active in this folder.
    if (mode === 'stop' || mode === 'prompt') return { block: false };
    let running;
    try { running = !!activeRun(cwd); } catch { running = fs.existsSync(path.join(cwd, '.swarm', 'ledger.json')); }
    return running
      ? { block: true, message: `[swarm guard] Could not check this action safely (${e.message}), so it is blocked while a swarm run is active.` }
      : { block: false };
  }
}

const isMain = (() => {
  try { return fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase() === fs.realpathSync(process.argv[1]).toLowerCase(); } catch { return false; }
})();

if (isMain) {
  let raw = '';
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    const d = decide(process.argv[2], raw);
    if (d.block) { console.error(d.message); process.exit(2); }
    process.exit(0);
  });
}
