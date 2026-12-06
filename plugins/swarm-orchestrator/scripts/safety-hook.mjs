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
const WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'powershell', 'pwsh', 'cmd', 'wsl', 'eval', 'iex', 'invoke-expression', 'start-process', 'saps']);
// Words that can stand in front of a command without being the command: prefixes and shell keywords.
const LEADERS = new Set(['sudo', 'doas', 'command', 'exec', 'time', 'nohup', 'env', 'call', 'start', 'timeout', 'nice', 'ionice',
  'stdbuf', 'setsid', 'flock', 'chrt', 'taskset', 'builtin', '{', '}', '.', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'try', 'catch', 'finally']);
// Prefixes that take options of their own. Each lists the options that take a separate value (short or long form),
// so the value is not read as the command. The --opt=value form takes no extra word and needs no entry.
const OPTION_LEADERS = {
  env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'],
  sudo: ['-u', '-g', '-C', '-p', '-r', '-t', '-U', '--user', '--group', '--close-from', '--prompt', '--role', '--type', '--other-user'],
  doas: ['-u', '-C'], command: [], exec: ['-a'], time: ['-f', '-o', '--format', '--output'], nohup: [], builtin: [], start: [], call: [],
  setsid: [], nice: ['-n', '--adjustment'], ionice: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid'],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'], timeout: ['-s', '-k', '--signal', '--kill-after'],
  flock: ['-w', '-E', '--timeout', '--conflict-exit-code'], chrt: [], taskset: [],
};
// The one word a prefix takes before the command: timeout's duration, chrt's priority, taskset's CPU mask,
// flock's lock file. Only that word is skipped, so the command after it is read.
const PREFIX_POSITIONAL = {
  timeout: /^\d+(\.\d+)?[smhd]?$/i, chrt: /^\d+$/, taskset: /^[0-9a-fx,-]+$/i, flock: /^[^-]/,
};
// xargs' own options that take a separate value (xargs -I {} rm …, xargs -n 1 rm …).
// (parallel's -j and -S are included too.)
const XARGS_VALUE = new Set(['-I', '-n', '-L', '-P', '-s', '-d', '-E', '-a', '-j', '-S', '--max-args', '--max-procs',
  '--delimiter', '--max-lines', '--max-chars', '--arg-file', '--jobs', '--sshlogin', '--process-slot-var']);
const CHANGE_DIR = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl']);
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const GIT_ELSEWHERE = new Set(['-C', '--git-dir', '--work-tree']);
const GIT_INTEGRATE = new Set(['merge', 'rebase', 'cherry-pick', 'pull', 'am']);
const GIT_WRITES = new Set([...GIT_INTEGRATE, 'add', 'commit', 'reset', 'revert', 'stash', 'tag', 'rm', 'mv', 'restore', 'apply']);
// Targets that name a whole folder tree: the home folder, the current folder, or every file in it.
const BROAD_TARGETS = new Set(['.', '*', '/', '\\', '~', '..', './*', '.*', '.\\*', '$HOME', '${HOME}', '$PWD', '${PWD}',
  '$env:USERPROFILE', '%USERPROFILE%']);
// The same roots with a glob under them: ~/*, $PWD/*, ${HOME}/*. A trailing slash is already dropped by the caller.
const BROAD_ROOT_GLOB = /^(\$PWD|\$\{PWD\}|\$HOME|\$\{HOME\}|~|\.)[\\/]\*$/;
const PROTECTED_NAMES = ['.swarm', '.git', '.claude'];
const GLOB_CHARS = /[*?[\]{}]/;
const exeName = (word) => path.basename(String(word).replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');

// Brace spellings: {a,b} lists and {1..9} or {a..z} ranges. Expansion stops once it would pass MAX_SPELLINGS, and the
// caller then treats the word as possibly naming anything (null), so a long brace list cannot make the check slow.
const MAX_SPELLINGS = 256;
const EXPANDABLE = /\{([^{}]*(?:,|\.\.)[^{}]*)\}/;
function braceAlternatives(body) {
  const num = body.match(/^(-?\d+)\.\.(-?\d+)$/);
  const chr = body.match(/^([a-zA-Z])\.\.([a-zA-Z])$/);
  if (num || chr) {
    const from = num ? Number(num[1]) : chr[1].charCodeAt(0);
    const to = num ? Number(num[2]) : chr[2].charCodeAt(0);
    if (Math.abs(to - from) >= MAX_SPELLINGS) return null; // a large range is not expanded
    const out = [];
    for (let n = from; ; n += from <= to ? 1 : -1) {
      out.push(num ? String(n) : String.fromCharCode(n));
      if (n === to) break;
    }
    return out;
  }
  if (body.includes('..')) return null; // a range this check cannot read
  return body.split(',');
}
function braceExpand(word) {
  let out = [word];
  for (let round = 0; round < 32; round++) { // one group per word per round, so nesting is bounded
    if (!out.some((w) => EXPANDABLE.test(w))) return out;
    const next = [];
    for (const w of out) {
      const m = w.match(EXPANDABLE);
      if (!m) { next.push(w); continue; }
      const alts = braceAlternatives(m[1]);
      if (!alts) return null;
      for (const alt of alts) {
        next.push(w.slice(0, m.index) + alt + w.slice(m.index + m[0].length));
        if (next.length > MAX_SPELLINGS) return null;
      }
    }
    out = next;
  }
  return null;
}

// Shell glob matching (* ? [...]) without a regex, so no pattern can make it slow. Case-insensitive; dot-files match
// too, which is the safe reading. A class that cannot be read exactly (a reversed range, [[:alpha:]]) matches any
// character, so a protected name is never missed because of it.
function classToken(body, neg) {
  if (body.includes('[:')) return { t: 'any' };
  const set = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i + 1] === '-' && i + 2 < body.length) {
      if (body[i] > body[i + 2]) return { t: 'any' }; // reversed range: fail safe
      set.push([body[i], body[i + 2]]);
      i += 2;
    } else set.push([body[i], body[i]]);
  }
  return { t: 'class', set, neg };
}
function parseGlob(glob) {
  const toks = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') { if (toks[toks.length - 1]?.t !== '*') toks.push({ t: '*' }); } // a run of * is one *
    else if (c === '?') toks.push({ t: 'any' });
    else if (c === '[' && glob.startsWith('[[:', i) && glob.indexOf(':]]', i) > 0) { // POSIX class
      toks.push({ t: 'any' });
      i = glob.indexOf(':]]', i) + 2;
    } else if (c === '[' && glob.indexOf(']', i + 1) > 0) {
      const neg = glob[i + 1] === '!' || glob[i + 1] === '^';
      const start = neg ? i + 2 : i + 1;
      const end = glob.indexOf(']', start);
      if (end < 0) { toks.push({ t: 'lit', c: '[' }); continue; }
      toks.push(classToken(glob.slice(start, end).toLowerCase(), neg));
      i = end;
    } else toks.push({ t: 'lit', c: c.toLowerCase() });
  }
  return toks;
}
function tokenMatches(tok, ch) {
  if (tok.t === 'any') return true;
  if (tok.t === 'lit') return tok.c === ch;
  const hit = tok.set.some(([lo, hi]) => ch >= lo && ch <= hi);
  return tok.neg ? !hit : hit;
}
// Two pointers with one saved position for the last *: linear in practice, and never exponential.
function globMatch(glob, name) {
  const toks = parseGlob(glob);
  const s = String(name).toLowerCase();
  let p = 0;
  let i = 0;
  let starP = -1;
  let starI = 0;
  while (i < s.length) {
    if (p < toks.length && toks[p].t === '*') { starP = p++; starI = i; }
    else if (p < toks.length && tokenMatches(toks[p], s[i])) { p++; i++; }
    else if (starP >= 0) { p = starP + 1; i = ++starI; }
    else return false;
  }
  while (p < toks.length && toks[p].t === '*') p++;
  return p === toks.length;
}

// A path segment that could name the ledger, the git data or the .claude folder: a glob or brace that matches one of
// their names and is dot-prefixed or mentions swarm, git or claude (so a plain "*" in a sub-folder is not caught).
const GLOB_PROTECTED = (seg) => {
  if (!GLOB_CHARS.test(seg)) return false;
  const spellings = braceExpand(seg);
  if (!spellings) return true; // too many spellings to check one by one: fail safe
  return spellings.some((e) => (e.startsWith('.') || /swarm|git|claude/i.test(e)) && PROTECTED_NAMES.some((n) => globMatch(e, n)));
};

// -r, -rf, -R (short flag groups), --recursive, PowerShell -Recurse, cmd /s. Not -Force, which merely contains an "r".
const isRecursiveFlag = (a) => (/^-[A-Za-z]{1,4}$/.test(a) && /r/i.test(a)) || /^--recursive$/i.test(a) || /^-recurse$/i.test(a) || /^\/s$/i.test(a);

// True when a command in the text deletes recursively (used for -exec and xargs, whose targets come from elsewhere).
function hasRecursiveRemover(text) {
  // A quoted string such as 'rm -rf x' is one token to the tokenizer, so its words are split out here.
  const words = tokenize(String(text).replace(/[;&|()`]/g, ' ')).flatMap((w) => w.split(/\s+/)).filter(Boolean);
  return words.some((w, i) => REMOVERS.has(exeName(w)) && words.slice(i + 1).some(isRecursiveFlag));
}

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
  // $(pwd) and `pwd` name the current folder, so they are read as $PWD (their parentheses would split the command).
  const text = String(command).replace(/\$\(\s*pwd\s*\)|`\s*pwd\s*`/gi, '$PWD');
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
    let prefix = null; // the prefix whose options we are stepping over (sudo, env, timeout …), if any
    let positionalDone = false; // the prefix's one positional word (timeout's duration, flock's lock file …) is taken
    let lockSeen = false; // flock: its lock file has been taken, so -c may follow
    while (t.length) {
      const word = t[0].toLowerCase();
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) { // NAME=value in front of the command
        if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)=/i.test(t[0])) gitEnv = true;
        t.shift();
      } else if (LEADERS.has(word)) {
        prefix = word in OPTION_LEADERS ? word : null;
        positionalDone = false; // a new prefix takes its own positional word (timeout 5 chrt 10 …)
        lockSeen = false;
        t.shift();
      } else if (prefix && t[0] === '--') { // end of the prefix's options
        prefix = null;
        t.shift();
      } else if (prefix === 'flock' && lockSeen && /^(-c|--command)$/.test(t[0])) { // flock FILE -c "command": the string is a command
        t.shift();
        const why = t.length ? commandVerdict(t[0], { ...ctx, cwd: here ?? ctx.cwd, inMainCheckout: inMain }, depth + 1) : null;
        if (why) return why;
        t.length = 0;
      } else if (prefix && t[0].startsWith('-')) { // an option of the prefix, and its value when it takes one
        const takesValue = OPTION_LEADERS[prefix].includes(t[0]);
        t.shift();
        if (takesValue) t.shift();
      } else if (prefix && !positionalDone && PREFIX_POSITIONAL[prefix]?.test(t[0])) { // the one word the prefix takes before the command
        positionalDone = true;
        if (prefix === 'flock') lockSeen = true; // flock's lock file: -c may still follow it
        else prefix = null;
        t.shift();
      } else break;
    }
    if (!t.length) continue;
    const exe = exeName(t[0]);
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
    if (exe === 'xargs' || exe === 'parallel') { // only the tool's own options come off; the command it runs keeps its flags
      let k = 0;
      while (k < args.length && args[k].startsWith('-')) k += XARGS_VALUE.has(args[k]) ? 2 : 1;
      // xargs -I% / -i / --replace: the command runs once per input line, with the line in place of the placeholder.
      const replaces = args.slice(0, k).some((a) => /^(-I|-i|--replace)/.test(a));
      const run = args.slice(k).map((a) => (a.includes("'") ? a : `'${a}'`)).join(' '); // quoted, so the words stay words
      // A recursive delete run once per piped line (-I, -i, --replace) or inside sh -c / bash -c is not allowed.
      if ((replaces || WRAPPERS.has(exeName(args[k] ?? ''))) && hasRecursiveRemover(run)) return 'A recursive delete run once per piped line (xargs -I, -i, --replace, or inside sh -c) is not allowed during a swarm run. rm the named files instead.';
      const inner = run ? commandVerdict(run, { ...ctx, cwd: here ?? ctx.cwd, inMainCheckout: inMain, piped: true }, depth + 1) : null;
      if (inner) return inner;
      continue;
    }
    if (exe === 'find') { // find deletes what it matches; -exec with a remover does the same. Blocked whatever the path.
      const at = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/i.test(a));
      if (args.some((a) => /^-delete$/i.test(a))) return 'find -delete removes files in bulk, which is not allowed during a swarm run. rm the named files instead.';
      if (at >= 0) {
        const inner = args.slice(at + 1).filter((a) => !/^(;|\+|\\;)$/.test(a));
        if (inner.length && (REMOVERS.has(exeName(inner[0])) || MOVERS.has(exeName(inner[0])))) {
          return 'find -exec with rm or mv removes files in bulk, which is not allowed during a swarm run. rm the named files instead.';
        }
        // A recursive rm hidden in sh -c "…" or bash -c "…" is caught here too, whatever its target.
        if (hasRecursiveRemover(inner.join(' '))) return 'find -exec running a recursive rm is not allowed during a swarm run. rm the named files instead.';
        // Any other command run by -exec (sh -c, git …) is judged as if it were typed directly.
        const why = inner.length ? commandVerdict(inner.map((a) => (a.includes("'") ? a : `'${a}'`)).join(' '), { ...ctx, cwd: here ?? ctx.cwd, inMainCheckout: inMain }, depth + 1) : null;
        if (why) return why;
      }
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
      const ledgerMsg = `This would delete or move the swarm ledger, the git data or the workers' working copies. ${keep}`;
      // A trailing slash changes nothing (rm -rf ~/ is rm -rf ~), so it is dropped before the checks.
      const names = args.map((a) => (a.length > 1 ? a.replace(/[\\/]+$/, '') || a : a));
      // The ledger and the git data by name, or by a glob that could match their names (.sw*, .*).
      if (args.some((a) => PROTECTED.test(a)) || names.some((a) => a.split(/[\\/]/).some((seg) => GLOB_PROTECTED(seg)))) return ledgerMsg;
      if (ctx.root) {
        for (const a of args.filter((x) => !/^-/.test(x) && !/^\/[a-z]$/i.test(x))) {
          const abs = path.resolve(ctx.cwd || ctx.root, a);
          if (inside(abs, ctx.root)) return 'This would delete or move the project folder itself. Not allowed during a swarm run.';
          if (inside(ctx.root, abs) && PROTECTED.test(path.relative(ctx.root, abs))) return ledgerMsg;
        }
      }
      const recursive = args.some(isRecursiveFlag);
      const broad = names.some((a) => BROAD_TARGETS.has(a) || BROAD_ROOT_GLOB.test(a) || /^[A-Za-z]:$/.test(a));
      if (REMOVERS.has(exe) && recursive && broad) return 'Deleting a whole folder tree is not allowed during a swarm run.';
      // Behind xargs with no named target, the files come from a pipe, so a recursive delete could reach anything.
      const named = args.some((a) => !/^-/.test(a) && a !== '{}' && !/^\/[a-z]$/i.test(a));
      if (REMOVERS.has(exe) && recursive && ctx.piped && !named) return 'A recursive delete whose files come from a pipe is not allowed during a swarm run. Name the files to delete.';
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
// Returns a reason to block the command (a worker re-claiming under a second item), or null.
function stamp(input, command, cwd) {
  const m = command.match(/ledger\.mjs["']?\s+(init|adopt|claim)\b(?:\s+["']?([A-Za-z0-9_-]+))?/);
  if (!m) return null;
  if (!input.agent_id && m[1] !== 'claim' && input.session_id) {
    const base = m[1] === 'init' ? cwd : (findRoot(cwd) ?? cwd);
    ensureSwarmDir(base);
    fs.writeFileSync(path.join(base, '.swarm', '.session'), String(input.session_id), 'utf8');
  }
  if (input.agent_id && m[1] === 'claim' && m[2]) {
    const root = findRoot(cwd);
    if (!root) return null;
    // A worker is bound to the first item it claims, so a later claim of another item must not rebind it.
    const bound = readClaim(root, input.agent_id);
    if (bound && bound !== m[2]) return `You are already working on item "${bound}". Claim only that item; report anything else to the coordinator.`;
    ensureSwarmDir(root);
    fs.mkdirSync(path.join(root, '.swarm', 'agents'), { recursive: true });
    fs.writeFileSync(claimFile(root, input.agent_id), m[2], 'utf8');
  }
  return null;
}

// Creates the .swarm folder and, when it is new, a .gitignore that keeps the whole folder out of git.
function ensureSwarmDir(base) {
  fs.mkdirSync(path.join(base, '.swarm'), { recursive: true });
  const ignore = path.join(base, '.swarm', '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', 'utf8');
}

// ---------------------------------------------------------------- the user's standing approvals

// The record of that approval is protected at all times, not only during a run: no agent may write it.
// A shell command may name the file only to read it.
const CONSENT_IS_THE_USERS = 'The record of the user\'s commit approval is written only when the user says so themselves. It cannot be created or changed by hand.';
const READERS = new Set(['cat', 'type', 'get-content', 'gc', 'less', 'more', 'head', 'tail', 'ls', 'dir', 'get-childitem', 'gci', 'test-path', 'stat', 'wc', 'findstr', 'grep', 'rg', 'cd', 'echo']);
// The consent file's name, written out in full. A glob or brace spelling is caught by namesConsent instead.
// The name must end at consent.json, so consent.json.md or consent.json.bak are other files.
const CONSENT_LITERAL = /consent\.json(?![\w.-])/i;
// Does one word name the consent file? A glob or brace spelling counts when it sits in .swarm (or in the
// current folder after "cd .swarm"), so "rm tests/cons*" is not mistaken for a write to the record.
function namesConsent(word, inSwarm) {
  const spellings = braceExpand(word);
  if (!spellings) return true; // too many spellings to check one by one: fail safe
  for (const e of spellings) {
    const parts = e.split(/[\\/]/);
    const base = parts.pop();
    const dirs = parts.filter((p) => p !== '.' && p !== ''); // ./x is the same as x
    const inSwarmDir = dirs.length ? dirs.some((p) => globMatch(p, '.swarm')) : inSwarm;
    if (inSwarmDir && globMatch(base, 'consent.json')) return true;
  }
  return false;
}

export function touchesConsent(command) {
  const text = String(command);
  // A command run inside "$( … )" or backticks runs too, even inside double quotes, so it is checked as well.
  for (const m of text.matchAll(/\$\(([^()]*)\)|`([^`]+)`/g)) if (touchesConsent(m[1] ?? m[2])) return true;
  let inSwarm = false; // true after "cd .swarm", so a bare glob like c* names a file in the ledger folder
  for (const segment of splitSegments(text)) {
    const t = tokenize(segment);
    if (!t.length) continue;
    const exe = exeName(t[0]);
    if (CHANGE_DIR.has(exe)) {
      const target = t.slice(1).find((a) => !a.startsWith('-'));
      inSwarm = !!target && /(^|[\\/])\.swarm[\\/]*$/i.test(target);
      continue;
    }
    // The shell drops quotes and backslashes before it reads a name, so the literal name is checked on that copy too.
    const literal = CONSENT_LITERAL.test(segment.replace(/["'\\]/g, ''));
    if (!literal && !t.slice(1).some((a) => namesConsent(a, inSwarm) || namesConsent(a.replace(/\\/g, ''), inSwarm))) continue;
    if (!READERS.has(exe)) return true; // anything that is not plainly a read
    if (/[<>]/.test(segment.replace(/2>&1|2>\s*(\/dev\/null|\$null|nul)\b/gi, ''))) return true; // a read that redirects into it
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
// Words that also withdraw the approval: "forget that authors may commit" is a refusal.
const REFUSAL = /\b(not|never|no longer|don'?t|do not|doesn'?t|cannot|can'?t|won'?t|shouldn'?t|mustn'?t|shall not|stop|forbid|forbidden|revoke|withdraw|without|forget|ignore|disregard)\b/i;
// The only words that may come before the phrase in its sentence: a yes, a greeting, or the swarm command with its plan file.
const LEAD_IN = /^(?:\/?[\w-]*:?swarm\b(?:\s+[\w-]+(?:[./][\w.-]*)+)?)?[,:\s]*(?:(?:yes|ok|okay|sure|and|also|hi|hello|hey(?: team)?|good morning|thanks|please)\b[,:!.\s]*)*$/i;
// A sentence that may stand beside the grant without spoiling it: a greeting, thanks, or the swarm command with its
// plan file. A bare yes is not one of these: it answers the question only when it is the whole message.
const BENIGN_WORD = '(?:hi|hello|hey(?: team)?|good morning|thanks|thank you|please|yes|ok|okay|sure)';
const BENIGN = new RegExp(`^(?:${BENIGN_WORD}(?:[,:!.\\s]+${BENIGN_WORD})*[,:!.\\s]*|\\/?[\\w-]*:?swarm\\b\\s+[\\w-]+(?:[./][\\w.-]*)+[\\s!.]*)$`, 'i');
const EMOJI = /\p{Extended_Pictographic}|️|‍/gu;
const HAS_EMOJI = /\p{Extended_Pictographic}/u;
// A bare yes or no, alone in the message, while the swarm is asking about commits.
const BARE_YES = /^(yes|yep|yeah|yup|y|ok|okay|sure|fine|approved|agreed|go ahead|do it|please do)([,! ]+(please|thanks|go for it|go ahead|they may|do it))?[.!]*$/i;
const PLAIN_NO = /^(no|nope|never|don'?t|do not)\b/i;

// Curly quotes and apostrophes are read as the straight ones, so “can’t” is the same refusal as "can't".
const normalizeQuotes = (s) => String(s ?? '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

// Splits a message into sentences, one line at a time. A line that starts with ">", or any line inside a ``` fence,
// is a quotation and never grants.
const sentences = (text) => {
  let fenced = false;
  return text.split(/\n+/).flatMap((line) => {
    if (line.trimStart().startsWith('```')) { fenced = !fenced; return []; } // trimStart, not a regex: linear on long lines
    const quoted = fenced || line.trimStart().startsWith('>');
    return line.split(/(?<=[.!?])\s+/).map((s) => ({ text: s.trim(), quoted })).filter((s) => s.text);
  });
};

// The words of a sentence with the decoration that does not change the statement taken off: a trailing emoji,
// ", thanks", "!" or ".", and surrounding ** or _ emphasis.
const core = (sentence) => {
  let c = String(sentence).trim();
  for (let i = 0; i < 3; i++) { // repeated, since the pieces can come in any order
    c = c.replace(/(\s*(\p{Extended_Pictographic}|️|‍))+\s*$/u, '')
      .replace(/[\s,]*\b(thanks|thank you)\b[\s!.]*$/i, '')
      .replace(/[\s!.]+$/, '')
      .replace(/^[*_]+/, '')
      .replace(/[*_]+$/, '');
  }
  return c.trim();
};

// What the user's message says about authors committing: { allow: true, words }, { allow: false }, or null.
// `openQuestion` is the commit question the swarm is waiting on, if any; then a bare yes or no answers it.
export function commitApprovalIn(prompt, openQuestion = null) {
  const text = normalizeQuotes(prompt).trim();
  const all = sentences(text);
  // A refusal withdraws the approval, quoted or not: when in doubt, the swarm asks again.
  if (all.some((s) => /\bauthors?\b/i.test(s.text) && /\bcommit/i.test(s.text) && REFUSAL.test(s.text))) return { allow: false };
  // A long message is never a plain statement. The heavier matching below is then skipped, so it stays fast.
  if (text.length > 2000) return null;
  // A bare reply to the question the swarm asked, when it is the whole message.
  if (openQuestion && text.length <= 80 && !/\?/.test(text)) {
    const c = core(text);
    if (PLAIN_NO.test(c)) return { allow: false };
    if (BARE_YES.test(c)) return { allow: true, words: text, question: openQuestion };
  }
  // Strict: every sentence must be the grant itself or a benign one. Any other sentence, before or after the grant,
  // means the message does not stand alone as an approval, so the swarm asks again.
  let words = null;
  for (const s of all) {
    if (s.quoted) return null; // a quotation is never part of an approval
    const c = core(s.text);
    const m = APPROVAL_AT_END.exec(c);
    if (m && !NOT_A_PLAIN_STATEMENT.test(c) && LEAD_IN.test(c.slice(0, m.index + m[0].indexOf(m[1])).trim())) {
      words = words ?? m[1].replace(/\s+/g, ' ').trim();
      continue;
    }
    const raw = s.text.replace(EMOJI, '').replace(/[*_]/g, '').trim();
    if (raw === '' ? HAS_EMOJI.test(s.text) : BENIGN.test(raw)) continue;
    return null;
  }
  return words ? { allow: true, words } : null;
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
  ensureSwarmDir(base);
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
      const bound = stamp(input, command, cwd);
      if (bound) return { block: true, message: `[swarm guard] ${bound}` };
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
