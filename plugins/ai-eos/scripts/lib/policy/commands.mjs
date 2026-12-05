// Guard policy, commands: ask categories and the evaluation of one shell/PowerShell command line
// (destructive operations, secrets, scripts, deployments, dependencies, migrations, write targets).
// Part of lib/policy.mjs (split in 1.9.0; pure move).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { matchAny } from '../glob.mjs';
import { normalizeAbs, toPosix } from '../paths.mjs';
import { baseName, benignGitBody, MAX_COMMAND_LENGTH, parseCommand, SHELLS } from '../shell.mjs';
import { GOVERNANCE_FILES, globTouchesSecrets, isSecretPath, isVcsInternal, NOCASE, opts, targetTouchesEngine } from './paths.mjs';
import { hasShortFlag, isFlag, positional, verbArgs } from './args.mjs';
import { gitParse, gitRules } from './git.mjs';
import { cliPositionals, looseAieosArgs, ORCHESTRATOR_AIEOS, PIPE_FILTERS, strictAieosArgs, SUBAGENT_AIEOS } from './aieos.mjs';

// ---------------------------------------------------------------- ask categories
// Every `ask` carries a fine-grained category (the autopilot policy routes on it: allow inside the
// envelope, park, or leave to a person). `tags` keeps the coarse 1.7.0 classification
// (removal, p2, off_plan, replan, governance, script, other) used by guards.concerns.
export const ASK_CATEGORIES = [
  'off_plan', 'replan', 'removal', 'governance', 'p2:dependency_add', 'p2:dependency_remove', 'p2:dependency_update', 'p2:migration',
  'p2:<sensitive path kind>', 'outside_project', 'nesting', 'check_command', 'nonstandard_node', 'temp_script', 'modified_script',
  'stdin_shell_script', 'stdin_script', 'pipe_exec', 'inline_script', 'bulk_write', 'unknown_delete', 'pipe_delete', 'bulk_delete',
  'rsync_delete', 'shred', 'permissions', 'secrets', 'unresolvable', 'secret', 'deploy',
  'git_push', 'git_discard', 'git_branch_delete', 'git_branch_delete_merged', 'git_history', 'git_config', 'git_no_verify', 'git_tag_delete', 'git_remote',
  'pr_merge', 'migration_destructive', 'system_package', 'container_remove', 'process_kill', 'system_service',
  'crontab', 'network_upload', 'remote_exec', 'sensitive_command',
  'runner_exec', 'container_run', 'tree_wide_write', 'script_exec', 'config_invalid', 'mcp_mutation',
];
const SCRIPT_CATEGORIES = new Set(['temp_script', 'modified_script', 'stdin_script', 'inline_script']);
/** The coarse 1.7.0 tag of a category. */
export function coarseTag(category) {
  if (!category) return 'other';
  if (['off_plan', 'replan', 'removal', 'governance', 'p2', 'script', 'other'].includes(category)) return category;
  if (category.startsWith('p2:')) return 'p2';
  if (SCRIPT_CATEGORIES.has(category)) return 'script';
  return 'other';
}

// Package manager -> ecosystem, named as autopilot's p2.ecosystems names them (lib/autopilot.mjs MANIFESTS).
const DEP_ECOSYSTEM = {
  npm: 'npm', pnpm: 'npm', yarn: 'npm', bun: 'npm', pip: 'pypi', pip3: 'pypi', uv: 'pypi', pipx: 'pypi', poetry: 'pypi',
  pipenv: 'pypi', conda: 'pypi', mamba: 'pypi', go: 'go', cargo: 'cargo', composer: 'composer', dotnet: 'nuget', nuget: 'nuget',
  flutter: 'pub', dart: 'pub', gem: 'rubygems', bundle: 'rubygems', bundler: 'rubygems',
};
/** Classify a dependency change: { category, ecosystem, manager, packages[] } (package names without versions). */
export function dependencyInfo(head, args, dep) {
  const verb = String(dep || '').split(' ')[1] || '';
  let category = 'p2:dependency_update';
  if (/^(install|i|add|isntall|in|require|get)$/.test(verb) || (head === 'uv' && verb === 'pip')) category = 'p2:dependency_add';
  if (/^(uninstall|remove|rm|un|r|del|purge|-R|delete|unlink)$/.test(verb)) category = 'p2:dependency_remove';
  if (/^(add|remove)$/.test(verb) && head === 'dotnet') category = verb === 'add' ? 'p2:dependency_add' : 'p2:dependency_remove';
  if (head === 'go' && verb !== 'get') category = 'p2:dependency_update';
  if (head === 'cargo' && verb === 'install') category = 'p2:dependency_update';
  const v = verbArgs(args);
  const skip = new Set(['install', 'i', 'add', 'pip', 'package', 'require', 'get', 'pub', 'in']);
  const packages = positional(v.slice(1)).filter((x) => !skip.has(x)).map((x) => {
    let n = String(x);
    if (/^@[^/]+\/[^@]+/.test(n)) n = n.replace(/^(@[^/]+\/[^@]+)@.*$/, '$1');
    else n = n.replace(/@.*$/, '');
    return n.replace(/\[.*\]$/, '').replace(/[=<>~!;].*$/, '').trim();
  }).filter(Boolean);
  return { category, ecosystem: DEP_ECOSYSTEM[head] || null, manager: head, packages };
}

// ---------------------------------------------------------------- commands

const SEVERITY = { allow: 0, null: 0, ask: 1, deny: 2 };
// Commands that may take a secret file as an argument without exposing its contents.
const SECRET_ARG_OK = new Set([
  'ls', 'dir', 'stat', 'test', '[', 'file', 'touch', 'rm', 'del', 'remove-item', 'ri', 'erase', 'chmod', 'chown',
  'source', '.', 'wc', 'du', 'cd', 'pushd', 'mkdir', 'git', 'test-path', 'get-item', 'gi', 'cp', 'copy', 'copy-item', 'cpi',
]);
// Commands that print the contents of the files they are given: a listing handed to one of them reads those files.
const CONTENT_READERS = new Set(['cat', 'tac', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'od', 'xxd', 'hexdump', 'hd', 'strings', 'base64',
  'base32', 'basenc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'awk', 'gawk', 'mawk', 'nawk', 'zcat', 'bzcat', 'xzcat', 'zstdcat', 'lzcat',
  'lz4cat', 'zstd', 'sed', 'cut', 'sort', 'diff', 'cmp', 'paste', 'pr', 'm4', 'md5sum', 'sha1sum', 'sha224sum', 'sha256sum', 'sha384sum',
  'sha512sum', 'b2sum', 'cksum', 'shasum', 'sum', 'openssl', 'gpg', 'uuencode', 'view', 'ex', 'ed']);
// Commands that read the contents of the files they are given (as arguments, through xargs or -exec): the readers above,
// and the ones that copy, archive, compress or run them.
const FILE_READERS = new Set([...CONTENT_READERS, 'cp', 'tar', 'zip', 'gzip', 'bzip2', 'xz', 'python', 'python3', 'py', 'node',
  'nodejs', 'perl', 'ruby', 'php', 'lua', 'deno', 'bun', ...SHELLS]);
// Pipeline stages that loop over or interpret the names they receive: a listing piped into one reads the files it names.
const STREAM_LOOPS = new Set(['while', 'until', 'for', 'read']);
// Commands whose output names files: find, ls, fd, tree, locate, and `git ls-files` (see isListing).
const LISTING_COMMANDS = new Set(['find', 'ls', 'fd', 'fdfind', 'tree', 'locate']);
const FIND_ACTIONS = /^(-exec|-execdir|-ok|-okdir|-delete|-fprint.*)$/;
const FIND_EXEC = /^-(exec|execdir|ok|okdir)$/;
const FIND_OUTPUT = /^(-print|-print0|-printf|-ls|-fprint.*)$/;
const FIND_NAME = /^-i?name$/;
const FIND_VALUE_PREDICATE = /^-(i?name|i?path|i?regex|i?wholename|i?lname|samefile|newer)$/;
const FIND_PATH_PREDICATE = /^-(i?path|i?wholename|i?regex)$/;
const NEGATION = /^(-not|!)$/;
const GROUPING = /^(\(|\)|\\\(|\\\))$/;

/** Is this path a secret file, in its spelling or in lower case (`.ENV` and `.Env` name `.env` on many systems)? */
function secretPathAnyCase(p, extra) {
  return memoized('path', p, extra, () => isSecretPath(p, extra) || isSecretPath(String(p).toLowerCase(), extra));
}

// Answers shared by one evaluateCommand call (and the calls nested in it): the filesystem lookups and the secret-name
// tests of a word the command repeats (`find . -exec cat {} \; ; …`, `> a > a …`) run once. Null outside a call.
let callMemo = null;
/** fn(), remembered for this call under (kind, extra, value). */
function memoized(kind, value, extra, fn) {
  if (!callMemo) return fn();
  let byExtra = callMemo.get(extra);
  if (!byExtra) callMemo.set(extra, (byExtra = new Map()));
  const key = `${kind}\0${value}`;
  if (!byExtra.has(key)) byExtra.set(key, fn());
  return byExtra.get(key);
}

// The longest word the secret-name check judges; a longer one is treated as secret.
const MAX_SECRET_WORD = 4096;

/**
 * A glob with each bracket expression that holds a character class (`[[:alpha:]]`, `[[=e=]]`) replaced by `?`, which
 * matches the one character it stands for. Linear: an unclosed bracket ends the rewriting.
 */
function bracketClassesToAny(v) {
  let out = '';
  for (let i = 0; i < v.length; i++) {
    if (v[i] !== '[') {
      out += v[i];
      continue;
    }
    let j = i + 1;
    if (v[j] === '!' || v[j] === '^') j++;
    if (v[j] === ']') j++;
    let hasClass = false;
    while (j < v.length && v[j] !== ']') {
      if (v[j] === '[' && /[:=.]/.test(v[j + 1] ?? '')) {
        const close = v.indexOf(`${v[j + 1]}]`, j + 2);
        if (close === -1) break;
        hasClass = true;
        j = close + 2;
      } else j++;
    }
    if (v[j] !== ']') return out + v.slice(i);
    out += hasClass ? '?' : v.slice(i, j + 1);
    i = j;
  }
  return out;
}

/** Could this name or glob select a secret file? Case-insensitive: `.ENV` and `.Env` name the secret file on many systems. */
function mayBeSecretName(value, extra) {
  return memoized('name', value, extra, () => mayBeSecretNameUncached(value, extra));
}

function mayBeSecretNameUncached(value, extra) {
  const v = String(value);
  // A word too long to check cheaply (a glob that size could not even be compiled) may name anything: treat it as secret.
  if (v.length > MAX_SECRET_WORD) return true;
  const lower = v.toLowerCase();
  // No wildcard: the glob test is the plain path test, so run it once per spelling.
  if (!/[*?[{]/.test(v)) return isSecretPath(v, extra) || (lower !== v && isSecretPath(lower, extra));
  // A bracket expression with a character class (`.[[:alpha:]]nv`) matches one character the glob test cannot read: `?`.
  const classless = bracketClassesToAny(v);
  if (classless !== v) return mayBeSecretName(classless, extra);
  return isSecretPath(v, extra) || globTouchesSecrets(v, extra) || isSecretPath(lower, extra) || globTouchesSecrets(lower, extra);
}

/** find's expression as alternatives (-o) of tests, as indices into args (grouping only groups). Null with a comma operator. */
function findAlternatives(args) {
  if (args.includes(',')) return null;
  const alts = [[]];
  args.forEach((x, i) => {
    if (GROUPING.test(x)) return;
    if (x === '-o' || x === '-or') alts.push([]);
    else alts.at(-1).push(i);
  });
  return alts;
}

/** Test i is a positive -name/-iname that selects no secret file (under -not it selects the rest, so it narrows nothing). */
function safeNameTest(args, i, extra) {
  if (!FIND_NAME.test(args[i]) || NEGATION.test(args[i - 1] || '') || args[i + 1] === undefined) return false;
  return !mayBeSecretName(args[i + 1], extra);
}

/** An alternative with a safe -name test before index `before` (an -exec runs only on what came before it). */
function narrowedBefore(args, alt, extra, before = Infinity) {
  return alt.some((i) => i < before && safeNameTest(args, i, extra));
}

/** Every alternative narrows the names find prints; an alternative that only prunes prints nothing when some output is explicit. */
function findOutputNarrowed(args, extra) {
  const alts = findAlternatives(args);
  if (!alts) return false;
  const explicit = args.some((x) => FIND_OUTPUT.test(x) || FIND_EXEC.test(x));
  const prunesOnly = (alt) => alt.some((i) => args[i] === '-prune') && !alt.some((i) => FIND_OUTPUT.test(args[i]) || FIND_EXEC.test(args[i]));
  return alts.every((alt) => narrowedBefore(args, alt, extra) || (explicit && prunesOnly(alt)));
}

/** Every -exec/-execdir/-ok/-okdir runs only on files that a -name test before it selects. */
function findExecNarrowed(args, extra) {
  const alts = findAlternatives(args);
  if (!alts) return false;
  return alts.every((alt) => alt.filter((i) => FIND_EXEC.test(args[i])).every((e) => narrowedBefore(args, alt, extra, e)));
}

/** find runs a file reader (`-exec cat {} +`) on files that no -name test narrows. */
function findExecReads(args, extra) {
  const execHeads = args.flatMap((x, i) => (FIND_EXEC.test(x) ? [baseName(args[i + 1] || '')] : []));
  return execHeads.some((h) => FILE_READERS.has(h)) && !findExecNarrowed(args, extra);
}

/**
 * Is this command a listing of file names? find, ls, fd, tree, locate, `compgen -f`, `git ls-files` / `ls-tree` / `status`,
 * and producers that name every file or the names they are given: `du -a`, `stat x`, `rg --files`, and a file whose lines
 * are names (`cat list.txt | xargs cat`). `du` without -a lists directories only.
 */
function isListing(head, args) {
  if (LISTING_COMMANDS.has(head)) return true;
  if (head === 'compgen') return args.includes('-f');
  if (head === 'git') return ['ls-files', 'ls-tree', 'status'].includes(gitParse(args).args[0]);
  if (head === 'du') return args.some((x) => /^-[A-Za-z]*a|^--all$/.test(x));
  if (head === 'stat') return args.length > 0;
  if (head === 'rg') return args.includes('--files');
  if (head === 'cat') return args.some((x) => !x.startsWith('-'));
  return false;
}

const FD_EXEC = /^(-x|--exec|-X|--exec-batch)$/;
/** Does fd run a file reader on each name (`fd -x cat`, `fd --exec cat`)? */
function fdExecReads(args) {
  return args.some((x, i) => FD_EXEC.test(x) && FILE_READERS.has(baseName(args[i + 1] || '')));
}

/**
 * Does a git pathspec name the whole tree or more than it selects? `.`, `*`, `:/`, `:(top)`, `:(glob)*` name it all; an
 * exclude (`:!x`, `:^x`, `:(exclude)x`) selects everything but x, so it narrows nothing either.
 */
function wholeTreePathspec(p) {
  if (/^:[!^]|^:\([^)]*exclude/.test(p)) return true;
  const bare = p.replace(/^:(\([^)]*\))?\/?/, '');
  return bare === '' || /^(\.\/?|\*|\*\*)$/.test(bare);
}

/** Does the listing name files that no -name test or pathspec narrows? */
function listingUnnarrowed(head, args, extra) {
  if (head === 'find') return !findOutputNarrowed(args, extra);
  if (head === 'git') {
    const { args: g } = gitParse(args);
    const operands = g.slice(1).filter((x) => !x.startsWith('-'));
    // `git ls-tree <tree-ish> [paths]`: the first operand names the tree, not a path.
    const pathspecs = g[0] === 'ls-tree' ? operands.slice(1) : operands;
    return !(pathspecs.length && pathspecs.every((p) => !wholeTreePathspec(p) && !mayBeSecretName(p, extra)));
  }
  return true; // ls, fd, tree, locate, du -a, stat, rg --files, a name list: every name they produce
}

/** A pipeline stage that opens the files its input names: a loop, a shell, parallel, or xargs running a file reader. */
function opensListedFiles(stage) {
  if (STREAM_LOOPS.has(stage.head) || SHELLS.has(stage.head) || stage.head === 'parallel') return true;
  return stage.via.includes('xargs') && FILE_READERS.has(stage.head);
}

// Pipeline stages that never open the names they are fed: a loop made only of these prints or tests them.
const BENIGN_STAGES = new Set(['echo', 'printf', 'test', '[', '[[', 'true', 'false', ':', 'read', 'for']);
/** A redirection that opens no file (`2>&1`, `>/dev/null`). */
const harmlessRedirect = (r) => /^(\/dev\/null|&?\d+|-)$/.test(String(r.target ?? '')) && !/<$/.test(r.op);
/**
 * Is a pipeline stage benign: it only prints or tests the names (not through xargs), a `read` whose variable nothing after
 * the pipeline uses, and every redirection on it opens no file or writes a project file the write rules allow
 * (`redirectOk`; without it, any such redirection counts against it).
 */
function benignStage(s, redirectOk) {
  if (!BENIGN_STAGES.has(s.head) || s.via.includes('xargs') || (s.head === 'read' && s.readUsedLater)) return false;
  return (s.redirects || []).every((r) => harmlessRedirect(r) || Boolean(redirectOk?.(r)));
}
/** Does a stage further down the pipeline open the names (and not every stage merely prints or tests them)? */
function pipelineOpens(seg, redirectOk = null) {
  const stages = seg.pipeline || [];
  return stages.some(opensListedFiles) && !stages.every((s) => benignStage(s, redirectOk));
}

/** A listing whose names reach, through the pipeline, a stage that opens them (`find . | sort | xargs cat`). */
function listingFeedsReader(seg, head, args, extra, redirectOk) {
  // Accepted residual: `git diff --name-only | xargs cat` is not a listing (diff names tracked files only).
  if (!isListing(head, args) || !listingUnnarrowed(head, args, extra)) return false;
  // A file piped as names (`cat list | xargs cat`) reaches readers through xargs, parallel and loops; a shell reading it is
  // judged by its own pipe rule.
  if (head === 'cat') return pipelineOpens({ pipeline: (seg.pipeline || []).filter((s) => !SHELLS.has(s.head)) }, redirectOk);
  return pipelineOpens(seg, redirectOk);
}

/** A listing spliced into a reader or loop: `cat $(find …)`, `` cat `ls -a` ``, `for f in $(find …)`. */
function listingSplicedInto(seg, head, extra) {
  if (!(FILE_READERS.has(head) || STREAM_LOOPS.has(head) || head === 'parallel') || !/\$\(|`|<\(/.test(seg.raw || '')) return false;
  return parseCommand(seg.raw).some((s) => {
    const sh = baseName(s.words[0] || '');
    return s.nested && isListing(sh, s.words.slice(1)) && listingUnnarrowed(sh, s.words.slice(1), extra);
  });
}

/**
 * Could a content reader print secret files it never names? A listing (find, ls -a, git ls-files, fd …) whose names
 * no -name test or pathspec narrows, handed to a reader through a pipe, -exec, xargs, a loop or a substitution.
 */
function feedsFileReader(seg, head, args, extra, redirectOk) {
  if (head === 'find' && findExecReads(args, extra)) return true;
  // fd runs its -x/--exec command on every name it lists (`fd -H env -x cat`).
  if ((head === 'fd' || head === 'fdfind') && fdExecReads(args) && listingUnnarrowed(head, args, extra)) return true;
  return listingFeedsReader(seg, head, args, extra, redirectOk) || listingSplicedInto(seg, head, extra);
}

/** A find only lists when no action runs on its results and its output is neither piped into a stage that opens files nor spliced. */
function findMerelyLists(seg, args, redirectOk) {
  if (seg.nested || args.some((x) => FIND_ACTIONS.test(x))) return false;
  return !pipelineOpens(seg, redirectOk);
}

/**
 * find's name/path predicate values that a secret check must not read as file names: all of them when the find only
 * lists; otherwise the negated tests (they exclude) and path tests under a directory (`-path './src/*'`, whose glob
 * base is `*`, not a file name).
 */
function findExemptValues(args, merelyLists) {
  const out = new Set();
  args.forEach((x, i) => {
    const pred = args[i - 1] || '';
    if (!FIND_VALUE_PREDICATE.test(pred)) return;
    const negated = NEGATION.test(args[i - 2] || '');
    const underDirectory = FIND_PATH_PREDICATE.test(pred) && /\/\*$/.test(x);
    if (merelyLists || negated || underDirectory) out.add(x);
  });
  return out;
}

const MUTATORS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'tee', 'touch', 'truncate', 'mkdir', 'ln', 'install', 'chmod', 'chown', 'patch', 'shred',
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'remove-item', 'ri', 'del', 'erase', 'rd', 'move-item', 'mi',
  'move', 'copy-item', 'cpi', 'copy', 'new-item', 'ni', 'clear-content', 'clc', 'rename-item', 'rni', 'ren', 'rsync',
]);
const INTERPRETERS = new Set(['node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'py', 'pypy', 'perl', 'ruby', 'php', 'lua', 'osascript', 'powershell', 'pwsh']);
// Everything that executes a script file given as its first argument (for the touched-script rule).
const SCRIPT_RUNNERS = new Set([...INTERPRETERS, 'tsx', 'ts-node', 'babel-node', 'coffee', 'elixir', 'Rscript']);
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'mongo', 'mongosh', 'cqlsh', 'redis-cli']);
// Commands that change or delete the files xargs feeds them (the xargs rule below).
const XARGS_CHANGERS = new Set(['rm', 'rmdir', 'shred', 'unlink', 'mv', 'chmod', 'chown', 'truncate']);
const DOWNLOADERS = /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|aria2c|downloadstring|downloadfile|net\.webclient)\b/i;
const SECRET_FILE_TEXT = /(?<![\w$])\.env(?!\.(example|sample|template|dist|defaults)(?![\w-]))(\.[\w-]+)?\b|id_rsa|id_ed25519|credentials\.json|\.npmrc|\.netrc|\.pem\b|\.pgpass|\.git-credentials/i;
const SNAPSHOT_TOOLS = new Set(['jest', 'vitest', 'npm', 'pnpm', 'yarn', 'bun', 'mocha', 'ava', 'playwright']);
const ARTIFACT_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', 'target', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.cache', 'tmp', '.tmp', '.turbo', '.parcel-cache', '.svelte-kit', 'obj', '.gradle', '.dart_tool',
]);
const SECRET_VAR = /\$(?:env:)?\{?[A-Za-z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|PWD_?KEY|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|AUTH|DATABASE_URL|CONNECTION_?STRING|DSN)[A-Za-z0-9_]*\}?/i;
const SECRET_NAME = /^[A-Za-z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|DATABASE_URL|CONNECTION_?STRING|DSN)[A-Za-z0-9_]*$/i;
const PROD = /(^|[^a-z])(prod|production|prd|live)([^a-z]|$)/i;
const NON_PROD = /(^|[^a-z])(staging|stage|preview|dev|development|test|qa|sandbox|local|kind|minikube|docker-desktop|k3d|rancher-desktop)([^a-z]|$)/i;
const ENGINE_RECORD_TEXT = /approvals\.json|\.ai-eos[\\/](state|locks|recovery|findings|touched|adhoc|inbox|session|autopilot-intent)\.json|\.ai-eos[\\/](evidence|reports)|checks\.md|recovery-log\.md|ai-eos\.config\.json/i;
const ENV_ACCESS_TEXT = /process\.env|os\.environ|getenv\s*\(|ENV\[|\$env:|\[environment\]::getenvironmentvariable/i;
const WRITE_API_TEXT = /writeFile|appendFile|createWriteStream|\.write\(|open\([^)]*,\s*['"][wax+]|unlink|rmSync|rmdirSync|renameSync|copyFile|remove\(|rmtree|write_text|write_bytes|shutil\.|os\.rename|os\.replace|fs\.rm\b|mkdirSync|Set-Content|Out-File|Add-Content|Remove-Item|\[(system\.)?io\.file\]::|os\.system|subprocess|child_process|\bsystem\s*\(|\bpopen\b|\bexecSync\b|\bspawnSync\b/i;
// Tools that write files the guard cannot enumerate (bulk writers): only Write/Edit keep agents inside ownership.
const BULK_WRITERS = new Set(['tar', 'unzip', '7z', '7za', 'gunzip', 'bunzip2', 'unxz', 'sponge', 'shx']);
// Files that are tests: running them directly is normal agent work, not a bypass of the modified-script rule.
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]*\.py$|_test\.(go|py|rb|rs)$/i;
const ENV_SELECTORS = /^--?(stage|env|environment|context|kube-context|project|app|alias|target|profile|branch|channel|namespace|e|a|s|n)$/i;

function expandHome(t) {
  const s = toPosix(t);
  if (/^~(\/|$)/.test(s)) return path.posix.join(toPosix(os.homedir()), s.slice(1));
  if (/^\$(HOME|\{HOME\}|env:USERPROFILE|env:HOMEPATH)(\/|$)/i.test(s)) return path.posix.join(toPosix(os.homedir()), s.replace(/^\$\{?[A-Za-z:]+\}?/, ''));
  return s;
}

export function isRootish(target, ctx = {}) {
  const raw = String(target).trim().replace(/^["']|["']$/g, '');
  const p = toPosix(raw).replace(/\/+$/, '') || '/';
  if (/^(\/|\/\*|~|~\/\*|\$HOME(\/\*)?|\$\{HOME\}(\/\*)?|\$PWD|\$\{PWD\}|\$\(pwd\)|`pwd`|\.|\.\/\*|\.\.|\.\.\/\*?|\*|\.\*|\/[a-z]|\/[a-z]\/\*|[A-Za-z]:|[A-Za-z]:\/\*|\/mnt\/[a-z]|\/mnt\/[a-z]\/\*|%[A-Za-z]+%|\$env:[A-Za-z]+)$/i.test(p)) return true;
  if (/^(~|\$env:(USERPROFILE|HOMEPATH)|\$HOME)\/?\*?$/i.test(p)) return true;
  if (/^\/(usr|etc|var|bin|sbin|boot|lib|lib64|opt|home|root|srv|sys|proc|dev|System|Windows|Users|Applications|Library|private)(\/\*)?$/i.test(p)) return true;
  // A user's home directory: /home/<u>, /Users/<u>, /c/Users/<u>, C:/Users/<u>
  if (/^(\/home|\/Users|\/[a-z]\/Users|[A-Za-z]:\/Users)\/[^/*]+(\/\*)?$/i.test(p)) return true;
  if (/^(\/mnt\/[a-z]|\/[a-z]|[A-Za-z]:)\/(Windows|Program Files[^/]*|ProgramData)(\/\*)?$/i.test(p)) return true;
  if (ctx.root && normalizeAbs(p).toLowerCase() === normalizeAbs(ctx.root).toLowerCase() && path.isAbsolute(p)) return true;
  if (ctx.homeAbs && p.toLowerCase() === ctx.homeAbs.toLowerCase()) return true;
  return false;
}


const RELATIVE_ROOTISH = /^(\.|\.\/|\.\/\*|\*|\.\*|\.\.|\.\.\/|\.\.\/\*)$/;

/**
 * Does a target denote a root, a home directory, or the whole project (resolving relative
 * targets against any `cd` earlier in the same command)? Returns true, false or 'unknown'.
 */
function destroysRoot(t, cwd, ctx) {
  const clean = String(t).trim().replace(/^["']|["']$/g, '');
  const rootCtx = { root: ctx.root, homeAbs: toPosix(os.homedir()) };
  if (!RELATIVE_ROOTISH.test(clean)) return isRootish(clean, rootCtx);
  if (cwd === null) return 'unknown';
  const r = resolveTarget(clean.replace(/\/?\*$/, '') || '.', cwd, ctx);
  if (r.unknown) return 'unknown';
  return r.rel === '' || r.rel === null || r.outside === true;
}

function relIsArtifact(rel) {
  return !/^engineering\//i.test(rel) && rel.split('/').slice(0, -1).some((seg) => ARTIFACT_DIRS.has(seg));
}

function isArtifactTarget(target) {
  const p = toPosix(target).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..') || p.includes('*') || p.startsWith('~') || p.startsWith('$')) return false;
  const segs = p.split('/');
  return ARTIFACT_DIRS.has(segs[segs.length - 1]) || segs.some((s) => s === 'node_modules' || s === '__pycache__');
}

function envSelectorValues(args) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = /^--?([A-Za-z-]+)=(.*)$/.exec(a);
    if (eq && ENV_SELECTORS.test(`--${eq[1]}`)) values.push(eq[2]);
    else if (ENV_SELECTORS.test(a) && args[i + 1]) values.push(args[i + 1]);
  }
  return values;
}

const SCRIPT_DEPLOY = /(^|[-_:/])(deploy|release|publish|ship|promote|rollout)([-_:/]|$)/i;
// A script whose name says it builds, tests, lints or writes notes/docs is not a deployment (release-notes, docs:publish-local).
const SCRIPT_EXEMPT = /(^|[-_:/.])(build|test|lint|notes?|changelog|docs?)/i;
const deployScript = (x) => SCRIPT_DEPLOY.test(x) && !SCRIPT_EXEMPT.test(x);
// An rsync/scp operand that names another machine (user@host:path, host:path, rsync://...), not a Windows drive letter.
const isRemoteArg = (x) => !x.startsWith('-') && (/^(rsync|scp|sftp|ssh):\/\//i.test(x) || (/^(?:[^@/\s:]+@)?[^@/\s:]+:/.test(x) && !/^[A-Za-z]:/.test(x)));

function deployClass(head, args, raw) {
  const v = verbArgs(args);
  const [sub = '', sub2 = ''] = v;
  const a = args.join(' ');
  if (args.includes('--dry-run') || args.includes('--dryrun')) return null;
  if (v.length === 0 && args.some((x) => /^(--version|-v|-V|--help|-h)$/.test(x))) return null;
  switch (head) {
    case 'vercel': return !/^(dev|env|login|logout|whoami|link|pull|ls|list|inspect|logs|build|help|--version|-v|switch|teams|project|domains|certs|dns)$/.test(sub) ? 'vercel deployment' : null;
    case 'netlify': case 'netlify-cli': return /\bdeploy\b/.test(a) ? 'netlify deploy' : null;
    case 'firebase': case 'firebase-tools': return /\b(deploy|hosting:channel:deploy|functions:delete|firestore:delete|database:(remove|set|push|update))\b/.test(a) ? 'firebase deploy/data change' : null;
    case 'wrangler': return /^(deploy|publish|pages|delete|rollback|secret|versions)$/.test(sub) ? 'cloudflare deployment' : null;
    case 'fly': case 'flyctl': return /\b(deploy|destroy|scale|secrets|apps\s+destroy|machine\s+(destroy|stop))\b/.test(a) ? 'fly.io deployment' : null;
    case 'heroku': return /\b(releases:rollback|ps:scale|apps:destroy|config:(set|unset)|pg:(reset|push)|run|container:(release|push))\b/.test(a) ? 'heroku production change' : null;
    case 'railway': return /^(up|deploy|down|redeploy)$/.test(sub) ? 'railway deployment' : null;
    case 'kamal': return /^(deploy|rollback|setup|redeploy|remove)$/.test(sub) ? 'kamal deployment' : null;
    case 'supabase': return (sub === 'db' && /^(push|reset)$/.test(sub2)) || (sub === 'functions' && /^(deploy|delete)$/.test(sub2)) || sub === 'deploy' ? 'supabase change' : null;
    case 'eas': return /^(update|submit)$/.test(sub) || (sub === 'build' && /production/.test(a)) ? 'expo/EAS release' : null;
    case 'func': return /\bpublish\b/.test(a) ? 'azure functions publish' : null;
    case 'git': return sub === 'push' && /\b(heroku|dokku|production|prod|live)\b/.test(a) ? 'git push deployment' : null;
    case 'npm': case 'pnpm': case 'yarn': case 'bun': {
      if (head === 'pnpm' && sub === 'deploy') return null; // pnpm deploy copies a workspace package
      if (sub === 'publish' || (head === 'yarn' && sub === 'npm' && sub2 === 'publish')) return `${head} publish`;
      const script = sub === 'run' || sub === 'run-script' ? v.slice(1).find((x) => !x.startsWith('-')) : (head === 'yarn' && sub === 'workspace' ? v[2] : sub);
      if (script && deployScript(script)) return `${head} ${script} script`;
      return null;
    }
    case 'turbo': case 'nx': case 'lerna': case 'changeset': case 'semantic-release': case 'release-it':
      if (head === 'semantic-release' || head === 'release-it') return 'automated release';
      if (head === 'changeset' || head === 'lerna') return /\bpublish\b/.test(a) ? `${head} publish` : null;
      return v.some(deployScript) ? `${head} deploy target` : null;
    case 'twine': return sub === 'upload' ? 'package publish' : null;
    case 'poetry': case 'uv': case 'hatch': case 'flit': return sub === 'publish' ? 'package publish' : null;
    case 'cargo': return sub === 'publish' ? 'crate publish' : null;
    case 'gem': return sub === 'push' ? 'gem publish' : null;
    case 'nuget': return sub === 'push' ? 'nuget publish' : null;
    case 'dotnet': return sub === 'nuget' && sub2 === 'push' ? 'nuget publish' : null;
    case 'mvn': case 'mvnw': return args.includes('deploy') ? 'maven deploy' : null;
    case 'gradle': case 'gradlew': return args.some((x) => /^(publish|deploy)/.test(x) && !/ToMavenLocal$/.test(x)) ? 'gradle publish' : null;
    case 'docker': case 'podman': {
      if (/localhost(:\d+)?\/|127\.0\.0\.1(:\d+)?\//.test(a)) return null;
      if (sub === 'push' || (sub === 'image' && sub2 === 'push') || (sub === 'compose' && sub2 === 'push') || (sub === 'stack' && sub2 === 'deploy')) return 'container image push/deploy';
      if ((sub === 'buildx' || sub === 'build') && args.includes('--push')) return 'container image push';
      return null;
    }
    case 'kubectl': case 'oc': return v.some((x) => /^(apply|create|delete|replace|patch|scale|rollout|set|edit|drain|cordon|uncordon|taint|label|annotate|expose|run|exec|cp)$/.test(x)) ? 'kubernetes change' : null;
    case 'helm': return v.some((x) => /^(install|upgrade|uninstall|delete|rollback)$/.test(x)) ? 'helm release change' : null;
    case 'terraform': case 'tofu': case 'terragrunt': {
      const verbs = v.filter((x) => x !== 'run-all');
      return /^(apply|destroy|import|taint|untaint|force-unlock)$/.test(verbs[0] || '') || (verbs[0] === 'state' && /^(rm|mv|push|replace-provider)$/.test(verbs[1] || '')) ? 'infrastructure change' : null;
    }
    case 'pulumi': return /^(up|update|destroy|import|refresh|cancel)$/.test(sub) || (sub === 'stack' && sub2 === 'rm') ? 'infrastructure change' : null;
    case 'cdk': case 'aws-cdk': return /^(deploy|destroy)$/.test(sub) ? 'infrastructure change' : null;
    case 'sam': return /^(deploy|delete|sync)$/.test(sub) ? 'serverless deployment' : null;
    case 'serverless': case 'sls': return /^(deploy|remove|rollback)$/.test(sub) ? 'serverless deployment' : null;
    case 'eb': return /^(deploy|terminate|swap|scale)$/.test(sub) ? 'elastic beanstalk deployment' : null;
    case 'copilot': return /\b(deploy|delete)\b/.test(a) ? 'AWS copilot deployment' : null;
    case 'ansible-playbook': return 'ansible playbook (infrastructure change)';
    case 'cap': case 'capistrano': return /\bdeploy\b/.test(a) ? 'capistrano deploy' : null;
    case 'skaffold': return /^(run|deploy|delete)$/.test(sub) ? 'kubernetes deployment' : null;
    case 'argocd': return sub === 'app' && /^(sync|delete|rollback|set)$/.test(sub2) ? 'argocd change' : null;
    case 'gh':
      if (sub === 'release' && /^(create|upload|delete|edit)$/.test(sub2)) return 'GitHub release';
      if (sub === 'workflow' && sub2 === 'run' && /(deploy|release|prod|publish)/i.test(a)) return 'deployment workflow';
      return null;
    case 'aws':
      if (sub === 's3') return /^(rm|rb|mv|sync)$/.test(sub2) || (sub2 === 'cp' && /s3:\/\/\S+\s*$/.test(a)) ? 'AWS S3 change' : null;
      return /^(deploy|delete-|terminate-|put-|update-|create-|remove-|modify-|attach-|detach-|run-instances|stop-instances|start-instances|reboot-instances|invoke|publish|start-|stop-|reset-|restore-)/.test(sub2) ? 'AWS resource change' : null;
    case 'gcloud': return v.some((x) => /^(deploy|delete|create|update|set-iam-policy|add-iam-policy-binding|remove-iam-policy-binding|reset|stop|start)$/.test(x)) ? 'GCP resource change' : null;
    case 'az': return !/^(login|logout|account)$/.test(sub) && (v.some((x) => /^(create|delete|update|set|deploy|restart|stop|start|purge|swap|up|publish)$/.test(x)) || (sub === 'deployment')) ? 'Azure resource change' : null;
    case 'make': case 'just': case 'task': case 'mage': return v.some(deployScript) ? `${head} deploy target` : null;
    case 'ssh': {
      const host = positional(args).find((x) => /@|:/.test(x) && !/^[A-Za-z]:/.test(x)) || positional(args)[0] || '';
      return PROD.test(host) ? `${head} to a production host` : null;
    }
    case 'scp': case 'rsync': {
      // Only a transfer with a remote operand can reach a production host; local copies are never a deployment.
      const remote = args.filter(isRemoteArg);
      return remote.length && PROD.test(remote.join(' ')) ? `${head} to a production host` : null;
    }
    default:
      if (/^(deploy|release|publish|ship)([-_.].*)?$/.test(head) && !SCRIPT_EXEMPT.test(head)) return 'deploy script';
      return null;
  }
}

function dependencyChange(head, args) {
  const v = verbArgs(args);
  const sub = v[0] || '';
  const pkgs = positional(v.slice(1));
  switch (head) {
    case 'npm':
      if (/^(install|i|add|isntall|in)$/.test(sub) && pkgs.length) return `npm ${sub} ${pkgs.join(' ')}`;
      if (/^(uninstall|remove|rm|un|r|unlink|update|upgrade|up)$/.test(sub)) return `npm ${sub}`;
      if (sub === 'audit' && v[1] === 'fix') return 'npm audit fix';
      return null;
    case 'pnpm': case 'bun':
      if (/^(add|install|i)$/.test(sub) && pkgs.length) return `${head} ${sub} ${pkgs.join(' ')}`;
      if (/^(remove|rm|uninstall|un|update|up|upgrade)$/.test(sub)) return `${head} ${sub}`;
      return null;
    case 'yarn':
      if (/^(add|remove|upgrade|up|upgrade-interactive)$/.test(sub)) return `yarn ${sub}`;
      return null;
    case 'pip': case 'pip3': case 'uv': case 'pipx': {
      const rest = head === 'uv' && sub === 'pip' ? v.slice(1) : v;
      const s = rest[0] || '';
      if (head === 'uv' && sub === 'lock') return args.some((x) => /^(-U|-P|--upgrade|--upgrade-package)/.test(x)) ? 'uv lock' : null;
      if (head === 'uv' && /^(add|remove)$/.test(sub)) return `uv ${sub}`;
      if (s === 'install') {
        const p = positional(rest.slice(1));
        const fromFiles = rest.some((x) => x === '-r' || x === '--requirement' || x === '-e' || x.startsWith('--requirement='));
        if (p.length && !(fromFiles && p.every((x) => /\.txt$|^\.$/.test(x)))) return `${head} install ${p.join(' ')}`;
        return null;
      }
      if (s === 'uninstall') return `${head} uninstall`;
      return null;
    }
    case 'poetry': return /^(add|remove|update)$/.test(sub) ? `poetry ${sub}` : null; // `poetry lock` only syncs the lockfile
    case 'pipenv': return (sub === 'install' && pkgs.length) || /^(uninstall|update|upgrade)$/.test(sub) ? `pipenv ${sub}` : null;
    case 'conda': case 'mamba': return /^(install|remove|uninstall|update|upgrade)$/.test(sub) ? `${head} ${sub}` : null;
    case 'go': // `go mod tidy`, `go install` (a tool into GOBIN) and `go mod edit -go/-module/-fmt` change no dependency.
      return sub === 'get' || (sub === 'mod' && v[1] === 'edit' && args.some((x) => /^-(require|droprequire|replace|dropreplace|exclude|dropexclude|retract|dropretract)/.test(x))) ? `go ${sub}` : null;
    case 'cargo': return /^(add|remove|rm|update|uninstall)$/.test(sub) ? `cargo ${sub}` : null; // `cargo install` puts a tool in ~/.cargo/bin
    case 'composer': return /^(require|remove|update|upgrade|install)$/.test(sub) && (sub !== 'install' || pkgs.length) ? `composer ${sub}` : null;
    case 'dotnet': return (sub === 'add' || sub === 'remove') && v.includes('package') ? `dotnet ${sub} package` : null;
    case 'nuget': return /^(install|update|delete)$/i.test(sub) ? `nuget ${sub}` : null;
    case 'flutter': case 'dart': return sub === 'pub' && /^(add|remove|upgrade)$/.test(v[1] || '') ? `${head} pub ${v[1]}` : null;
    case 'gem': return /^(install|uninstall|update)$/.test(sub) ? `gem ${sub}` : null;
    case 'bundle': case 'bundler': return /^(add|update|remove)$/.test(sub) ? `bundle ${sub}` : null;
    case 'brew': case 'apt': case 'apt-get': case 'yum': case 'dnf': case 'apk': case 'choco': case 'winget': case 'scoop': case 'snap': case 'pacman':
      return /^(install|remove|uninstall|upgrade|purge|add|del|-S|-R)$/.test(sub) ? `system package ${sub}` : null;
    case 'ncu': case 'npm-check-updates': return args.includes('-u') || args.includes('--upgrade') ? 'dependency upgrade' : null;
    default: return null;
  }
}

function migrationChange(head, args, body = '') {
  const v = verbArgs(args);
  const sub = v[0] || '';
  const a = `${args.join(' ')} ${body}`;
  switch (head) {
    case 'prisma': return (sub === 'migrate' && /^(dev|deploy|reset|resolve)$/.test(v[1] || '')) || (sub === 'db' && /^(push|execute|seed)$/.test(v[1] || '')) ? `prisma ${sub} ${v[1]}` : null;
    case 'alembic': return /^(upgrade|downgrade|stamp)$/.test(sub) ? `alembic ${sub}` : null;
    case 'python': case 'python3': case 'py':
      return /manage\.py$/.test(sub) && /^(migrate|flush|sqlflush|reset_db|loaddata)$/.test(v[1] || '') ? `django ${v[1]}` : null;
    case 'rails': case 'rake': {
      // Only tasks that change a database; db:test:prepare, db:version, db:migrate:status … do not. An explicit test/development target is local.
      const task = args.find((x) => /^db:/.test(x));
      if (!task || !/^db:(migrate(:(up|down|redo|reset))?|rollback|reset|drop|seed(:replant)?|schema:load|structure:load|setup|prepare)$/.test(task)) return null;
      return /RAILS_ENV=(test|development|dev)\b|(^|\s)(-e|--environment)[ =](test|development)\b/.test(a) ? null : `rails ${task}`;
    }
    case 'knex': return /^(migrate|seed):/.test(sub) ? `knex ${sub}` : null;
    case 'sequelize': case 'sequelize-cli': return /^db:/.test(sub) ? `sequelize ${sub}` : null;
    case 'typeorm': return /^(migration:run|migration:revert|schema:drop|schema:sync)$/.test(sub) ? `typeorm ${sub}` : null;
    case 'drizzle-kit': return /^(push|migrate|drop)/.test(sub) ? `drizzle-kit ${sub}` : null;
    case 'flyway': return /^(migrate|clean|repair|undo|baseline)$/.test(sub) ? `flyway ${sub}` : null;
    case 'liquibase': return /^(update|rollback|dropall|drop-all)/i.test(sub) ? `liquibase ${sub}` : null;
    case 'dotnet': return sub === 'ef' && v[1] === 'database' ? `dotnet ef database ${v[2] || ''}` : null;
    case 'goose': case 'dbmate': case 'sqitch': return /^(up|down|reset|redo|drop|migrate|rollback|deploy|revert)$/.test(sub) ? `${head} ${sub}` : null;
    case 'migrate': return /\b(up|down|drop|force|goto)\b/.test(a) ? 'golang-migrate' : null;
    case 'atlas': return /\b(apply)\b/.test(a) ? 'atlas apply' : null;
    case 'supabase': return sub === 'db' && /^(push|reset)$/.test(v[1] || '') ? `supabase db ${v[1]}` : null;
    default:
      if (DB_CLIENTS.has(head)) {
        const SQL = /\b(drop\s+(table|database|schema|index|view)|truncate\b|delete\s+from|update\s+\w+\s+set|alter\s+table|insert\s+into|grant\s|revoke\s|dropDatabase|drop\(\)|deleteMany|remove\(|flushall|flushdb|config\s+set)\b/i;
        return SQL.test(a) || args.some((x) => /\.sql$/i.test(x)) ? `${head} data/schema mutation` : null;
      }
      return null;
  }
}

function credentialCommand(head, args, ctx = {}) {
  const v = verbArgs(args);
  const [a, b] = v;
  return (head === 'gh' && a === 'auth' && b === 'token') ||
    (head === 'aws' && a === 'configure' && /^(get|export-credentials)$/.test(b || '')) ||
    (head === 'aws' && a === 'ecr' && b === 'get-login-password') ||
    (head === 'aws' && a === 'secretsmanager' && b === 'get-secret-value') ||
    (head === 'aws' && a === 'ssm' && /^get-parameters?(-by-path)?$/.test(b || '') && args.includes('--with-decryption')) ||
    (head === 'aws' && a === 'sts' && /^(get-session-token|assume-role)$/.test(b || '')) ||
    (head === 'gcloud' && ((a === 'auth' && /print-(access|identity)-token/.test(b || '')) || (a === 'secrets' && b === 'versions' && v[2] === 'access'))) ||
    (head === 'az' && ((a === 'account' && b === 'get-access-token') || (a === 'keyvault' && b === 'secret' && /^(show|download)$/.test(v[2] || '')))) ||
    (head === 'security' && /find-(generic|internet)-password/.test(a || '') && args.includes('-w')) ||
    (head === 'kubectl' && ((a === 'config' && b === 'view' && args.includes('--raw')) || (a === 'get' && /^secrets?$/.test(b || '') && args.some((x) => /^-o|^--output/.test(x))))) ||
    /^docker-credential-/.test(head) || (head === 'heroku' && (a === 'auth:token' || /^config(:get)?$/.test(a || ''))) ||
    (head === 'docker' && a === 'compose' && b === 'config' && Boolean(ctx.secretFilesPresent) && !args.includes('--no-interpolate')) || (head === 'npm' && a === 'token') ||
    (head === 'vault' && /^(read|kv)$/.test(a || '')) || (head === 'doppler' && a === 'secrets') ||
    (head === 'op' && /^(read|item)$/.test(a || '')) || (head === 'pass' && a === 'show');
}

function resolveTarget(target, cwd, ctx) {
  const t = String(target).trim().replace(/^["']|["']$/g, '');
  if (!t || /\$\(|`|\$\{?[A-Za-z_]/.test(t.replace(/^\$(HOME|\{HOME\}|env:USERPROFILE|env:HOMEPATH)/i, ''))) return { unknown: true, display: t };
  if (/^(\/dev\/(null|stdout|stderr)|NUL|nul|CON)$/.test(t)) return { devnull: true, display: t };
  const expanded = expandHome(t);
  const isAbs = /^([A-Za-z]:\/|\/)/.test(expanded);
  if (isAbs) {
    const abs = normalizeAbs(expanded.replace(/^\/([a-z])\//i, '$1:/'));
    const rel = ctx.relToRoot ? ctx.relToRoot(abs) : null;
    return { rel, abs, display: t };
  }
  if (cwd === null) return { unknown: true, display: t };
  const rel = path.posix.normalize(path.posix.join(cwd || '.', expanded));
  if (rel === '..' || rel.startsWith('../')) return { rel: null, abs: null, outside: true, display: t };
  return { rel: rel === '.' ? '' : rel.replace(/^\.\//, ''), display: t };
}

/**
 * Project-relative real path of `rel` after resolving symlinks in its existing ancestors.
 * Returns rel unchanged when nothing is a symlink, undefined when it escapes the project, null on error.
 */
// realRel answers are remembered per evaluateCommand call (see memoized).
function realRel(root, rel) {
  return memoized('real', `${root}\0${rel}`, null, () => realRelUncached(root, rel));
}

function realRelUncached(root, rel) {
  try {
    let probe = path.join(root, rel);
    const missing = [];
    const present = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
    while (!present(probe)) {
      missing.unshift(path.basename(probe));
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
    let resolved;
    try {
      resolved = fs.realpathSync(probe);
    } catch {
      // A dangling symlink: follow the link text itself.
      let cur = probe;
      for (let i = 0; i < 8; i++) {
        let st;
        try { st = fs.lstatSync(cur); } catch { break; }
        if (!st.isSymbolicLink()) break;
        const target = fs.readlinkSync(cur);
        cur = path.isAbsolute(target) ? target : path.join(path.dirname(cur), target);
      }
      resolved = path.resolve(cur);
    }
    const real = toPosix(path.join(resolved, ...missing));
    const rootReal = toPosix(fs.realpathSync(root));
    const a = NOCASE ? real.toLowerCase() : real;
    const b = NOCASE ? rootReal.toLowerCase() : rootReal;
    if (a === b) return '';
    if (!a.startsWith(`${b}/`)) return undefined;
    return real.slice(rootReal.length + 1);
  } catch {
    return null;
  }
}

function isTempPath(abs, display = '') {
  const tmp = toPosix(os.tmpdir()).toLowerCase();
  return [abs, display].filter(Boolean).map((x) => toPosix(x).toLowerCase())
    .filter((a) => !a.split('/').includes('..'))
    .some((a) => a.startsWith(`${tmp}/`) || a.startsWith('/tmp/') || a.startsWith('/var/tmp/') || /^\$(env:)?(tmp|temp|tmpdir)\b/.test(a));
}

// Redirections that write a file (`>`, `>>`, `>|`, `2>`, and `<>`, which opens it for reading and writing) and that read one.
const WRITE_REDIRECT = /^\d*>{1,2}\|?$|^>\|$|^\d*<>$/;
const READ_REDIRECT = /^\d*<>?$/;

/** Files a segment writes: mutator targets, sed/perl -i files, dd of=, and output redirects. */
function segmentWriteWords(seg, head, args) {
  const out = [];
  if (MUTATORS.has(head)) {
    const pos = positional(args);
    if (['cp', 'copy', 'copy-item', 'cpi', 'install', 'ln'].includes(head)) out.push(...pos.slice(-1));
    else out.push(...pos);
  }
  if (head === 'sed' && args.some((x) => /^-[a-zA-Z]*i/.test(x) || x === '--in-place')) {
    const pos = positional(args);
    out.push(...(args.some((x) => /^-(e|f)$/.test(x)) ? pos : pos.slice(1)));
  }
  if (head === 'perl' && args.some((x) => /^-[a-zA-Z]*i/.test(x))) out.push(...positional(args).slice(1));
  if (head === 'dd') out.push(...args.filter((x) => x.startsWith('of=')).map((x) => x.slice(3)));
  for (const r of seg.redirects) {
    if (WRITE_REDIRECT.test(r.op)) out.push(r.target);
  }
  return out;
}

/**
 * Project-relative files a command line writes (following `cd` within the command), for
 * touched-file tracking after shell edits. ctx: { toolName, root, relToRoot(abs) }
 */
export function shellWriteTargets(command, ctx = {}) {
  const segments = parseCommand(command, 0, { powershell: ctx.toolName === 'PowerShell' });
  const targets = new Set();
  let cwd = '';
  for (const seg of segments) {
    // The command as written is tracked; its variants (known values filled in) are only for judging it.
    if (!seg.words.length || seg.variant) continue;
    const head = baseName(seg.words[0]);
    const args = seg.words.slice(1);
    if (['cd', 'pushd', 'chdir', 'set-location', 'sl'].includes(head)) {
      const dest = positional(args)[0];
      const r = dest && dest !== '-' ? resolveTarget(dest, cwd, ctx) : { unknown: true };
      cwd = r.unknown || r.rel === null || r.rel === undefined ? null : r.rel;
      continue;
    }
    // Paths a fast-forward merge/pull or `stash pop` brought in count as touched, so running one of them
    // as a script is still judged by the modified-script rule.
    if (head === 'git' && ctx.root) {
      const { args: gargs } = gitParse(args);
      const pulled = /^(merge|pull)$/.test(gargs[0] || '') ? ['diff', '--name-only', 'ORIG_HEAD', 'HEAD'] : (gargs[0] === 'stash' && gargs[1] === 'pop' ? ['diff', '--name-only', 'HEAD'] : null);
      if (pulled) {
        const g = spawnSync('git', pulled, { cwd: ctx.root, encoding: 'utf8', timeout: GIT_TIMEOUT, windowsHide: true });
        if (!g.error && g.status === 0) for (const rel of g.stdout.split('\n').map((x) => x.trim()).filter(Boolean)) targets.add(rel);
      }
    }
    for (const w of segmentWriteWords(seg, head, args)) {
      const r = resolveTarget(w, cwd, ctx);
      if (!r.unknown && !r.devnull && typeof r.rel === 'string' && r.rel && !/[*?[{]/.test(r.rel)) targets.add(r.rel);
    }
  }
  return [...targets];
}

// ---- helpers for the autonomy-oriented exemptions (modified scripts, inline writes, bulk writes)
const NETWORK_TEXT = /\b(fetch\s*\(|XMLHttpRequest|WebSocket|child_process|execSync|spawnSync|execFile|subprocess|os\.system|urllib|requests\.|http\.client|socket\b|axios|node:https?|require\(\s*['"]https?['"]\)|from\s+['"]https?['"]|curl\b|wget\b|ssh\b|Invoke-WebRequest|Invoke-RestMethod|net\.WebClient)/i;
const DESTRUCTIVE_API_TEXT = /unlink|rmSync|rmdirSync|rmtree|rename|os\.replace|fs\.rm\b|\.rm\(|os\.remove|\bremove\(|Remove-Item|rmdir/i;
// Calls that write a literal, project-relative path as their first argument.
const LITERAL_WRITE_RES = [
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|createWriteStream)\(\s*(['"`])([^'"`$\\\n]+)\1/g,
  /\bopen\(\s*(['"])([^'"\\\n]+)\1\s*,\s*['"][wax+][^'"]*['"]/g,
  /\bPath\(\s*(['"])([^'"\\\n]+)\1\s*\)\.(?:write_text|write_bytes)\(/g,
  /\b(?:Set-Content|Out-File|Add-Content)\s+(?:-(?:Path|FilePath)\s+)?(['"])([^'"\\\n$]+)\1/gi,
];
const GIT_TIMEOUT = 5000;

/** Literal write targets of an inline script: { literals[], dynamic } (dynamic: some write has no literal path). */
function literalWrites(text) {
  const literals = [];
  let rest = String(text);
  for (const re of LITERAL_WRITE_RES) {
    rest = rest.replace(re, (m, _q, p) => {
      literals.push(p);
      return ' ';
    });
  }
  // A bare `.write(` writes to a handle opened elsewhere; any open() of a non-literal path is still seen above.
  return { literals, dynamic: WRITE_API_TEXT.test(rest.replace(/\.write\(/g, ' ')) };
}

/** Paths git reports as changed in the working tree of root, or null when it cannot tell. */
function gitDirtyPaths(root) {
  if (!root) return null;
  const r = spawnSync('git', ['status', '--porcelain', '-z'], { cwd: root, encoding: 'utf8', timeout: GIT_TIMEOUT, windowsHide: true });
  if (r.error || r.status !== 0) return null;
  const parts = r.stdout.split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const st = parts[i].slice(0, 2);
    out.push(parts[i].slice(3));
    if (/[RC]/.test(st)) out.push(parts[++i] || '');
  }
  return out.filter(Boolean);
}

/** Is this project-relative path somewhere an agent's write could never be waved through? */
function protectedRel(rel, ctx) {
  return targetTouchesEngine(rel) || isVcsInternal(rel) || isSecretPath(rel, ctx.config?.guards?.extra_secret_paths || [])
    || matchAny(rel, GOVERNANCE_FILES, opts({ anchored: true }));
}

/** Does the ownership gate (the Write/Edit decision) let the actor change this file? */
function writeAllowed(rel, ctx) {
  if (!ctx.writeCheck || typeof rel !== 'string' || !rel || protectedRel(rel, ctx)) return false;
  const d = ctx.writeCheck(rel);
  return !(d?.decision === 'deny' || d?.decision === 'ask');
}

/**
 * Can the guard let a script an agent wrote run? It must be a file the actor owns under the approved
 * plan (the Write/Edit gate allows it) and a cheap content scan must find no writes, network or secrets.
 */
function ownedCleanScript(rel, ctx) {
  if (!ctx.autoAllow || !writeAllowed(rel, ctx)) return false;
  try {
    const abs = path.join(ctx.root, rel);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 256 * 1024) return false;
    const text = fs.readFileSync(abs, 'utf8');
    return !(WRITE_API_TEXT.test(text) || NETWORK_TEXT.test(text) || ENV_ACCESS_TEXT.test(text) || SECRET_FILE_TEXT.test(text) || ENGINE_RECORD_TEXT.test(text));
  } catch {
    return false;
  }
}

/** tar/unzip extracting into an explicit in-project directory (-C / --directory / -d) that the write gate allows. */
function extractDestOk(head, args, cwd, ctx) {
  if (head === 'tar' && args.some((x) => /^(-P|--absolute-names)$/.test(x))) return false;
  let dest = null;
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if ((head === 'tar' && (x === '-C' || x === '--directory' || /^-[a-zA-Z]+C$/.test(x))) || (head === 'unzip' && x === '-d')) dest = args[i + 1];
    else if (head === 'tar' && /^--directory=/.test(x)) dest = x.slice(12);
    else if (head === 'unzip' && /^-d.+/.test(x)) dest = x.slice(2);
  }
  if (!dest) return false;
  const r = resolveTarget(dest, cwd, ctx);
  if (r.unknown || typeof r.rel !== 'string' || !r.rel || /^engineering\//i.test(r.rel) || protectedRel(r.rel, ctx)) return false;
  return relIsArtifact(`${r.rel}/x`) || writeAllowed(`${r.rel}/x`, ctx);
}

const LOOPBACK = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]*@)?(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)(?::\d+)?(?:[/?#]|$)/i;
/** Are all network endpoints named in a curl/nc/telnet command line loopback addresses? */
function loopbackOnly(head, args) {
  if (['curl', 'wget'].includes(head)) {
    const urls = args.filter((x) => /^[a-z][a-z0-9+.-]*:\/\//i.test(x) || /^[\w.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(x) || LOOPBACK.test(x));
    return urls.length > 0 && urls.every((x) => LOOPBACK.test(x));
  }
  const hosts = positional(args).filter((x) => !/^\d+(-\d+)?$/.test(x));
  return hosts.length > 0 && hosts.every((x) => LOOPBACK.test(x));
}

// Options of grep/rg that consume the next word (so it is not a path operand).
const SEARCH_VALUE_OPTS = /^(-e|-f|-m|-A|-B|-C|-g|-t|-T|-j|-d|-D|-r|--regexp|--file|--include|--exclude|--exclude-dir|--exclude-from|--max-count|--max-depth|--glob|--iglob|--type|--type-not|--threads|--ignore-file|--context|--after-context|--before-context|--replace|--max-filesize|--sort|--sortr|--label)$/;

/** Path operands of a grep/rg command line (the pattern and option values removed). */
function searchOperands(head, args) {
  const out = [];
  let patternGiven = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (a.startsWith('-') && a.length > 1) {
      // grep -r is recursive (no value); rg -r is --replace (a value).
      if (SEARCH_VALUE_OPTS.test(a) && !(a === '-r' && head !== 'rg')) {
        if (/^(-e|-f|--regexp|--file)$/.test(a)) patternGiven = true;
        i++;
      } else if (/^(-e|-f|--regexp=|--file=)/.test(a)) patternGiven = true;
      continue;
    }
    out.push(a);
  }
  if (!patternGiven) out.shift();
  return out;
}

/**
 * Is a recursive grep/rg confined to explicit, literal, non-secret paths (`grep -r x src/`)? Whole-project
 * operands (`.`, `*`, none), globs, unresolved variables and directories holding secret files are not.
 */
function searchScoped(head, args, cwd, ctx, extraSecret) {
  if (!['grep', 'egrep', 'fgrep', 'rg'].includes(head)) return false;
  const operands = searchOperands(head, args);
  if (!operands.length) return false;
  return operands.every((t) => {
    if (/[*?[{]/.test(t) || RELATIVE_ROOTISH.test(t)) return false;
    const r = resolveTarget(t, cwd, ctx);
    if (r.unknown || r.outside || typeof r.rel !== 'string' || !r.rel || r.rel === '..' || r.rel.startsWith('../')) return false;
    if (isSecretPath(r.rel, extraSecret) || isSecretPath(`${r.rel}/x`, extraSecret)) return false;
    if (!ctx.root) return false;
    try {
      const abs = path.join(ctx.root, r.rel);
      if (!fs.statSync(abs).isDirectory()) return true;
      return !fs.readdirSync(abs).some((n) => isSecretPath(`${r.rel}/${n}`, extraSecret));
    } catch {
      return true; // nothing there to expose
    }
  });
}

/** Literal in-project project-relative path of a delete/discard target, or null when anything about it is uncertain. */
function literalInProject(t, cwd, ctx) {
  const x = String(t).trim().replace(/^["']|["']$/g, '');
  if (!x || /[*?[{]/.test(x)) return null;
  const r = resolveTarget(x, cwd, ctx);
  if (r.unknown || r.outside || r.devnull || typeof r.rel !== 'string' || !r.rel || r.rel === '..' || r.rel.startsWith('../')) return null;
  if (ctx.root) {
    const real = realRel(ctx.root, r.rel);
    if (real !== r.rel) return null;
  }
  return r.rel;
}
const tempTarget = (r, t = '') => Boolean(r.abs) && isTempPath(r.abs, t);


// ---------------------------------------------------------------- positive allowlist (allowMode "listed")

const LIST_HEADS = new Set(['ls', 'dir', 'pwd', 'tree', 'wc', 'head', 'tail', 'stat', 'file', 'which', 'echo', 'diff', 'sort', 'uniq', 'du', 'realpath', 'basename', 'dirname', 'date', 'whoami', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'cut', 'tr']);
const GIT_READ_SUBS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'ls-tree', 'cat-file', 'merge-base', 'rev-list']);
const FIND_WRITE = /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/;

/** Is a git invocation one of the read-only inspection forms? */
function gitReadOnly(args) {
  const { args: g, config, cwdShift } = gitParse(args);
  if (config.length || cwdShift) return false;
  const sub = g[0] || '';
  const rest = g.slice(1);
  if (rest.some((x) => /^--(output|ext-diff|textconv|open-files-in-pager|exec-path)/.test(x))) return false;
  if (GIT_READ_SUBS.has(sub)) return true;
  if (sub === 'branch') return rest.every((x) => /^(--show-current|--list|-l|-a|-r|-v|-vv|--all|--remotes)$/.test(x));
  if (sub === 'tag') return rest.length === 0 || rest.every((x) => /^(-l|--list|-n\d*)$/.test(x));
  if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show';
  if (sub === 'remote') return rest.length === 0 || rest.every((x) => /^-v$/.test(x));
  return false;
}

/** Is one simple command a read-only listing/inspection? */
function readOnlyCommand(head, args) {
  if (head === 'git') return gitReadOnly(args);
  if (head === 'find') return !args.some((x) => FIND_WRITE.test(x));
  if (!LIST_HEADS.has(head)) return false;
  if (args.some((x) => /^(-o|--output(=.*)?|-i|--in-place|--pre(=.*)?|--pre-glob|-s|--set(=.*)?|-f)$/.test(x) && !(['grep', 'egrep', 'fgrep', 'rg'].includes(head) && x === '-f') && !(head === 'tail' && x === '-f'))) return false;
  return true;
}

/** Redirections that cannot write a file (`2>&1`, `>/dev/null`). */
const harmlessRedirects = (seg) => (seg.redirects || []).every((r) => /^(\/dev\/null|&?\d+|-)$/.test(String(r.target ?? '')) && !/<$/.test(r.op));

// ---------------------------------------------------------------- package runners, formatters, containers

const KNOWN_RUNNER_TOOLS = new Set(['tsc', 'eslint', 'prettier', 'jest', 'vitest', 'playwright', 'mocha', 'ruff', 'black', 'mypy', 'pytest', 'flake8', 'isort', 'pyright']);

/** The package a one-shot runner (npx, bunx, pnpm dlx, npm exec, uvx, pipx run, uv tool run) would fetch and run, or null. */
function runnerPackage(head, args) {
  let rest = null;
  let eco = 'npm';
  if (['npx', 'bunx', 'pnpx'].includes(head)) rest = args;
  else if (['pnpm', 'yarn', 'npm'].includes(head) && ['dlx', 'exec', 'x'].includes(args[0])) rest = args.slice(1);
  else if (head === 'uvx') { rest = args; eco = 'pypi'; }
  else if (head === 'pipx' && args[0] === 'run') { rest = args.slice(1); eco = 'pypi'; }
  else if (head === 'uv' && args[0] === 'tool' && args[1] === 'run') { rest = args.slice(2); eco = 'pypi'; }
  if (!rest) return null;
  if (rest.some((x) => /^(--no-install|--no|--offline)$/.test(x))) return null;
  const pi = rest.findIndex((x) => x === '-p' || x === '--package' || /^--package=/.test(x));
  let name;
  if (pi !== -1) name = rest[pi].includes('=') ? rest[pi].split('=')[1] : rest[pi + 1];
  else {
    const valueFlags = new Set(['-c', '--call', '--from', '--with', '-w', '--workspace', '--python', '-p']);
    let i = 0;
    while (i < rest.length && (rest[i].startsWith('-'))) i += valueFlags.has(rest[i]) ? 2 : 1;
    name = rest[i];
  }
  if (!name) return null;
  return { pkg: String(name).replace(/(?!^)@[^/]*$/, '').replace(/==.*$/, ''), eco };
}

/** Is a runner package a tool the project already has (a dependency, a local bin) or a well-known checker/formatter? */
function runnerKnown(pkg, ctx) {
  const base = pkg.replace(/^@[^/]+\//, '').toLowerCase();
  if (KNOWN_RUNNER_TOOLS.has(base)) return true;
  if (!ctx.root) return false;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(ctx.root, 'package.json'), 'utf8'));
    for (const k of ['dependencies', 'devDependencies', 'optionalDependencies']) if (manifest?.[k] && Object.hasOwn(manifest[k], pkg)) return true;
  } catch { /* no manifest */ }
  try {
    return fs.existsSync(path.join(ctx.root, 'node_modules', '.bin', base));
  } catch {
    return false;
  }
}

const FMT_VALUE_FLAGS = new Set(['--config', '--ignore-path', '--parser', '--plugin', '--cache-location', '--stdin-filepath', '--line-length', '--target-version', '--profile', '--config-path', '--ext', '--resolve-plugins-relative-to', '--rulesdir', '-c']);
const FMT_SCRIPT = /(^|[:_-])(format|fmt|fix|prettify|prettier|lint:fix)($|[:_-])/i;

/**
 * A command that rewrites files in place (formatter / autofix): { targets } (positional operands, empty when it
 * works on the whole tree), or null when it only reports.
 */
function formatterWrite(head, args) {
  const has = (re) => args.some((x) => re.test(x));
  const operands = (list) => {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a === '--') { out.push(...list.slice(i + 1)); break; }
      if (FMT_VALUE_FLAGS.has(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      out.push(a);
    }
    return out;
  };
  if (head === 'prettier') return has(/^(--write|-w)$/) && !has(/^(--check|-c|--list-different|-l)$/) ? { targets: operands(args) } : null;
  if (head === 'eslint') return has(/^--fix(-type)?(=.*)?$/) && !has(/^--fix-dry-run$/) ? { targets: operands(args) } : null;
  if (['black', 'isort', 'autopep8'].includes(head)) {
    if (head === 'autopep8') return has(/^(-i|--in-place)$/) ? { targets: operands(args) } : null;
    return has(/^(--check|--diff|-c|--check-only)$/) ? null : { targets: operands(args) };
  }
  if (head === 'ruff') {
    if (args[0] === 'format') return has(/^(--check|--diff)$/) ? null : { targets: operands(args.slice(1)) };
    if (args[0] === 'check') return has(/^--fix$/) ? { targets: operands(args.slice(1)) } : null;
    return null;
  }
  if (['gofmt', 'goimports'].includes(head)) return has(/^-w$/) ? { targets: operands(args) } : null;
  if (head === 'cargo' && ['fmt', 'fix'].includes(args[0])) return has(/^(--check)$/) ? null : { targets: operands(args.slice(1)) };
  if (head === 'dotnet' && args[0] === 'format') return has(/^--verify-no-changes$/) ? null : { targets: operands(args.slice(1)) };
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(head) && (args[0] === 'run' || args[0] === 'run-script') && args[1]) {
    const dd = args.indexOf('--');
    const tail = dd === -1 ? [] : args.slice(dd + 1);
    if (tail.some((x) => /^(--fix|--write)$/.test(x))) return { targets: operands(tail) };
    return FMT_SCRIPT.test(args[1]) ? { targets: [] } : null;
  }
  if (head === 'make' && args[0] && FMT_SCRIPT.test(args[0])) return { targets: [] };
  return null;
}

const DESTRUCTIVE_INNER = /\brm\s+(-[a-zA-Z]*[rf]|--recursive|--force)|\bshred\b|\bmkfs\b|\bdd\s+if=|\bchmod\s+-R\b|\bchown\s+-R\b/;
const HOST_PATH_SOURCE = /^(\/|~|\$\{?HOME|\$\{?USERPROFILE|[A-Za-z]:[\\/])/;

/** Is a bind-mount source a host path outside the project? */
function mountOutsideProject(src, ctx) {
  const t = String(src).replace(/^["']|["']$/g, '');
  if (!t) return false;
  if (/^(\$\{?PWD\}?|\$\(pwd\)|\.)(\/|$)/.test(t) || /^\.\/|^[A-Za-z0-9_][^/:]*(\/|$)/.test(t) && !HOST_PATH_SOURCE.test(t) && !t.startsWith('..')) return false; // relative or a named volume
  if (t.startsWith('..') || HOST_PATH_SOURCE.test(t)) {
    if (ctx.root && /^\//.test(t)) {
      const root = toPosix(ctx.root).replace(/\/+$/, '');
      const a = NOCASE ? toPosix(t).toLowerCase() : toPosix(t);
      const b = NOCASE ? root.toLowerCase() : root;
      if (a === b || a.startsWith(`${b}/`)) return false;
    }
    return true;
  }
  return false;
}

const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

/** What a docker/podman command does that reaches beyond the project, or null. */
function containerConcern(head, args, ctx) {
  if (!['docker', 'podman', 'docker-compose', 'podman-compose', 'nerdctl'].includes(head)) return null;
  const words = [];
  let seenSub = false;
  for (let i = 0; i < args.length; i++) {
    if (!seenSub && /^(-H|--host|--context|-c|--config|--log-level|-l|-f|--file|-p|--project-name)$/.test(args[i])) { if (/^(-f|--file)$/.test(args[i])) words.push(args[i], args[i + 1] ?? ''); i++; continue; }
    if (!args[i].startsWith('-')) seenSub = true;
    words.push(args[i]);
  }
  const isCompose = head.endsWith('-compose') || words.find((x) => !x.startsWith('-')) === 'compose';
  const nonFlag = words.filter((x) => !x.startsWith('-'));
  const sub = isCompose ? (head.endsWith('-compose') ? nonFlag[0] : nonFlag[1]) : nonFlag[0];
  const text = words.join(' ');
  const danger = [];
  if (['run', 'create', 'exec'].includes(sub) || (isCompose && ['run', 'exec', 'up'].includes(sub))) {
    if (/(^|\s)--privileged(\s|=|$)/.test(text)) danger.push('--privileged');
    if (/--cap-add(=|\s)(ALL|SYS_ADMIN)/i.test(text) || /--(pid|userns|ipc|uts)(=|\s)host/.test(text) || /--security-opt(=|\s)\S*unconfined/.test(text) || /--device(=|\s)/.test(text)) danger.push('elevated container privileges');
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      let src = null;
      if (w === '-v' || w === '--volume') src = String(words[i + 1] ?? '').split(':')[0];
      else if (/^(-v|--volume)=./.test(w)) src = w.replace(/^(-v|--volume)=/, '').split(':')[0];
      else if (/^-v./.test(w) && !w.startsWith('--')) src = w.slice(2).split(':')[0];
      else if (w === '--mount' || w.startsWith('--mount=')) {
        const spec = w === '--mount' ? String(words[i + 1] ?? '') : w.slice(8);
        if (/(^|,)type=bind(,|$)/.test(spec) || /(^|,)(source|src)=/.test(spec)) src = /(?:^|,)(?:source|src)=([^,]+)/.exec(spec)?.[1] ?? null;
      }
      if (src !== null && (/docker\.sock/.test(src) || mountOutsideProject(src, ctx))) danger.push(`a host mount outside the project (${src})`);
    }
  }
  if (['run', 'exec'].includes(sub) && DESTRUCTIVE_INNER.test(text)) danger.push('a destructive command inside the container');
  if (isCompose && ['up', 'run', 'create', 'start'].includes(sub) && ctx.root) {
    const files = [];
    for (let i = 0; i < words.length; i++) if ((words[i] === '-f' || words[i] === '--file') && words[i + 1]) files.push(words[i + 1]);
    for (const f of files.length ? files : COMPOSE_FILES) {
      try {
        const body = fs.readFileSync(path.resolve(ctx.root, f), 'utf8').slice(0, 256 * 1024);
        if (/privileged:\s*true|docker\.sock/.test(body) || /^\s*-\s*["']?(\/|~\/|\.\.\/|\$\{?HOME)[^\s"']*:/m.test(body)) { danger.push(`${f} mounts the host or runs privileged`); break; }
      } catch { /* no such compose file */ }
    }
  }
  if (sub === 'build' || (isCompose && sub === 'build')) {
    const ctxArg = nonFlag.at(-1);
    if (ctxArg && ctxArg !== sub && (/^[a-z][a-z0-9+.-]*:\/\//i.test(ctxArg) || /^git@/.test(ctxArg) || mountOutsideProject(ctxArg, ctx))) danger.push(`a build context outside the project (${ctxArg})`);
  }
  return danger.length ? [...new Set(danger)].join(', ') : null;
}

/** Content risks of a project script a shell or interpreter would run (writes, network, destructive or privileged commands). */
const SPAWN_TEXT = /os\.system|subprocess|child_process|\bsystem\s*\(|\bpopen\b|\bexecSync\b|\bspawnSync\b|\bexecFile\b|\bspawn\s*\(/i;
const OUTBOUND_TEXT = /\bfetch\s*\(|XMLHttpRequest|\baxios\b|\burllib\b|\brequests\.|\bcurl\b|\bwget\b|\bssh\b|Invoke-WebRequest|Invoke-RestMethod|net\.WebClient/i;
const SCRIPT_RISK_TEXT = /\brm\s+(-[a-zA-Z]*[rf]|--recursive|--force)|\bsudo\b|\bdd\s+if=|\bmkfs\b|\bchmod\s+-R\b|\bdocker\s+(run|exec)\b|\bkill\s+-9\b|\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f)\b/i;
function scriptRisk(rel, ctx) {
  if (!ctx.root || typeof rel !== 'string' || !rel) return null;
  try {
    const abs = path.join(ctx.root, rel);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    const text = fs.readFileSync(abs, 'utf8');
    const hits = [];
    if (DESTRUCTIVE_API_TEXT.test(text) || SPAWN_TEXT.test(text)) hits.push('deletes files or starts other programs');
    if (OUTBOUND_TEXT.test(text)) hits.push('makes outbound network calls');
    if (SCRIPT_RISK_TEXT.test(text)) hits.push('contains destructive or privileged commands');
    if (SECRET_FILE_TEXT.test(text) || ENGINE_RECORD_TEXT.test(text)) hits.push('touches secret or engine files');
    return hits.length ? hits.join(', ') : null;
  } catch {
    return null;
  }
}

// Commands that print or test their arguments and never open them: an unresolvable value given to one is harmless.
const HARMLESS_ANY_ARGS = new Set(['echo', 'printf', 'test', '[', '[[', 'true', 'false', ':', 'read', 'basename', 'dirname',
  'cd', 'pushd', 'popd', 'shift', 'return', 'exit', 'break', 'continue', 'sleep', 'export', 'declare', 'typeset', 'local',
  'readonly', 'unset', 'for', 'select', 'case', 'in']);
// Commands that read, write, remove, send or run the files they are given: an unresolvable value given to one is unknown.
const FILE_TOUCHERS = new Set([...FILE_READERS, ...MUTATORS, ...SCRIPT_RUNNERS, ...BULK_WRITERS, 'rmdir', 'unlink', 'shred', 'trash',
  'trash-put', 'rimraf', 'dd', 'tee', 'source', '.', 'curl', 'wget', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'socat', 'parallel',
  'xargs', 'open', 'xdg-open', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'code', 'gunzip', 'bunzip2', 'unxz', 'zless', 'zmore', 'jq', 'yq',
  'patch', 'iconv', 'uniq', 'comm', 'join', 'fold', 'fmt', 'column', 'expand', 'unexpand', 'rev', 'look', 'split', 'csplit']);

// Tools where one word the guard cannot resolve can turn a harmless call into a destructive or outward one (`git $(…) -fdx`,
// `npm $(…)`, `kubectl $X ns prod`): any UNKNOWN word or substitution makes the call UNKNOWN (with the file commands above).
const RISKY_TOOLS = new Set(['git', 'npm', 'pnpm', 'yarn', 'npx', 'pnpx', 'bunx', 'kubectl', 'terraform', 'tofu', 'docker', 'podman', 'helm',
  'gh', 'curl', 'wget']);
// Of those, the ones with a subcommand: an environment variable in its place (`git $X`) names no subcommand the guard knows.
const SUBCOMMAND_TOOLS = new Set(['git', 'npm', 'pnpm', 'yarn', 'npx', 'pnpx', 'bunx', 'kubectl', 'terraform', 'tofu', 'docker', 'podman',
  'helm', 'gh']);
// git global options that take the next word as their value (`git -C dir status`).
const GIT_VALUE_GLOBALS = /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/;
// Options whose value is a message text: a quoted value (no word splitting) cannot become an option or a path.
const MESSAGE_OPTIONS = { git: /^(-m|--message)$/, gh: /^(-b|--body|-t|--title|-n|--notes)$/ };
const MESSAGE_GIT_SUBS = new Set(['commit', 'tag', 'merge', 'notes', 'stash']);

// The segment fields plainRepeatKey knows; a segment with any other (argInfos, unknownReason, expanded …) is never skipped.
const PLAIN_SEGMENT_KEYS = 'words,redirects,raw,heredocs,herestring,piped,wrapped,via,nested,unresolvedHead,resolvedArgs,synthetic';
/**
 * A key under which a segment decides exactly as an earlier one with the same key: plain words only (no redirection,
 * heredoc, pipe, wrapper, substitution, resolved value or parser note) in the same directory. Null for any other.
 */
function plainRepeatKey(seg, cwd) {
  if (seg.piped || seg.wrapped || seg.nested || seg.unresolvedHead || seg.resolvedArgs || seg.synthetic || seg.herestring) return null;
  if (seg.redirects?.length || seg.heredocs?.length || seg.via?.length || !seg.words?.length) return null;
  if (Object.keys(seg).join(',') !== PLAIN_SEGMENT_KEYS || (seg.pipeline || []).length) return null;
  if (seg.words.some((w) => /[$`\\'"(){}[\]*?<>|&;!~=]/.test(w)) || /[$`\\'"(){}[\]*?<>|&;!~=]/.test(seg.raw)) return null;
  return `${cwd}\0${seg.raw}\0${seg.words.join('\0')}`;
}

/**
 * The first word of a risky tool's call the guard cannot resolve, or null: an UNKNOWN value, or a substitution whose
 * output it cannot compute, anywhere in the arguments; an environment variable in a subcommand tool's subcommand place.
 * Exempt: a file command's substitution that is a listing narrowed by -name; for git, a value from a read-only git
 * inspection (benignGitBody); a quoted message value (`git commit -m "$(cat msg.txt)"`, `gh pr create --body "$(…)"`).
 * A substitution's body is always judged as a command of its own.
 */
function riskyUnresolvedWord(seg, head, extra) {
  const args = seg.words.slice(1);
  const infos = seg.argInfos || [];
  const message = MESSAGE_OPTIONS[head];
  const sub = head === 'git' ? args.find((x, j) => !x.startsWith('-') && !GIT_VALUE_GLOBALS.test(args[j - 1] || '')) : null;
  const messageOk = (j, info) => Boolean(message) && !info.split && (message.test(args[j - 1] || '') || /^--(message|body|title|notes)=/.test(args[j]))
    && (head !== 'git' || MESSAGE_GIT_SUBS.has(sub));
  // The subcommand's place: the words up to the first that is no option (git's global option values skipped).
  let verb = -1;
  if (SUBCOMMAND_TOOLS.has(head)) {
    for (let j = 0; j < args.length; j++) {
      if (head === 'git' && GIT_VALUE_GLOBALS.test(args[j - 1] || '')) continue;
      if (!args[j].startsWith('-') || infos[j]) { verb = j; break; }
    }
  }
  for (let j = 0; j < args.length; j++) {
    const info = infos[j];
    if (!info || messageOk(j, info)) continue;
    if (info.unknown && !(head === 'git' && info.gitValue)) return args[j];
    if (info.env && j <= verb) return args[j];
    const unresolved = info.substs.filter((text) => !(head === 'git' && benignGitBody(text)) && !(FILE_TOUCHERS.has(head) && narrowedListingText(text, extra)));
    if (unresolved.length) return args[j];
  }
  return null;
}

/** Is a substitution's text a listing that a -name test or pathspec narrows (`$(find src -name '*.js')`)? */
function narrowedListingText(text, extra) {
  const segs = parseCommand(text);
  return segs.length > 0 && segs.every((s) => {
    const sh = baseName(s.words[0] || '');
    const args = s.words.slice(1);
    return !s.depthExceeded && isListing(sh, args) && !listingUnnarrowed(sh, args, extra) && !s.unknownArg && !(s.substArgs || []).length;
  });
}

/**
 * Evaluate one command line.
 * ctx: { actor, config, releaseApproved, toolName, aieosPath, root, relToRoot(abs), checkCommand(id, recId),
 *        writeCheck(rel) -> {decision, reason}, secretFilesPresent, currentBranch() }
 * Returns { decision, reasons[], claim: taskId|null, aieosOnly: bool }.
 */
export function evaluateCommand(command, ctx = {}) {
  // The filesystem lookups of one call (and the calls nested in it) are shared; the next call starts afresh.
  const outer = callMemo === null;
  if (outer) callMemo = new Map();
  try {
    return evaluateCommandOnce(command, ctx);
  } finally {
    if (outer) callMemo = null;
  }
}

function evaluateCommandOnce(command, ctx) {
  // One ownership decision per distinct path in a call.
  if (ctx.writeCheck && !ctx.writeCheck.memo) {
    const check = ctx.writeCheck;
    const memo = new Map();
    const writeCheck = (rel) => {
      if (!memo.has(rel)) memo.set(rel, check(rel));
      return memo.get(rel);
    };
    writeCheck.memo = true;
    ctx = { ...ctx, writeCheck };
  }
  const config = ctx.config || {};
  const guards = config.guards || {};
  const protectedBranches = guards.protected_branches || ['main', 'master', 'production', 'prod', 'release/*'];
  const actor = ctx.actor || { kind: 'main' };
  const sub = actor.kind !== 'main';
  const ps = ctx.toolName === 'PowerShell';
  const extraSecret = guards.extra_secret_paths || [];
  // A command line too long to judge in time is a command the guard cannot understand (see unknownCommand below).
  const tooLong = String(command ?? '').length > MAX_COMMAND_LENGTH;
  const segments = tooLong ? [] : parseCommand(command, 0, { powershell: ps });
  const results = [];
  let claim = null;
  let aieosOnly = segments.length > 0;
  // allowMode "listed": every command segment must be a read-only listing/git inspection (or the whole command a registered check).
  const segListed = [];
  // A command the approved plan covers (a planned dependency or migration change, a planned deletion) needs no prompt either.
  const markPlanned = () => { if (segListed.length) segListed[segListed.length - 1] = true; };
  let listedCount = 0;
  const registeredAll = Boolean(ctx.validationCommands?.has(String(command).trim()));
  const allowMode = ctx.allowMode || (ctx.autoAllow ? 'listed' : 'engine');
  let cwd = '';
  let pipelineDownload = false;
  const rawAll = String(command);
  const regexes = (list) => (list || []).map((s) => {
    try { return new RegExp(s, 'i'); } catch { return null; }
  }).filter(Boolean);
  const blocked = regexes(guards.extra_blocked_commands);
  const sensitive = regexes(guards.extra_sensitive_commands);
  const deployExtra = regexes(guards.extra_deploy_commands);
  const deployConfigured = (config.deploy?.commands || []).map((c) => c.trim()).filter(Boolean);
  const allowList = regexes(guards.allow_commands);
  // A variant segment (the command with known values or brace expansions filled in, see parseCommand) records its concerns
  // apart: they count only where they are stricter than everything else (below), so a variant never adds a reason to a
  // decision the command as written already reaches.
  const variantResults = [];
  let sink = results;
  const push = (decision, reason, tag = null, extra = {}) => sink.push({ decision, reason, tag, ...extra });
  // Deletions the guard does not otherwise object to. With ctx.autoAllow they still need a
  // confirmation (auto-allow covers everything except removing things and off-plan changes).
  const removals = [];
  const removalPaths = [];
  // Deletions of files the approved plan lists in a task's files_deleted (ctx.plannedDeletion) are
  // part of the plan; any other deletion asks.
  const removal = (reason, rels = null) => {
    if (rels?.length && ctx.plannedDeletion && rels.every((r) => r !== null && r !== undefined && ctx.plannedDeletion(r))) { markPlanned(); return; }
    removals.push(reason);
    removalPaths.push(...(rels?.length ? rels : [null]));
  };
  const planned = (kind) => Boolean(ctx.plannedChange && ctx.plannedChange(kind));
  // An inline/stdin script that writes files: destructive APIs and any non-literal path ask; writes to
  // literal in-project paths go through the same ownership gate as the Write/Edit tools (off-plan asks
  // carry the paths, so the autopilot envelope can place them).
  const inlineWriteAsk = (text, who, category) => {
    const generic = `${who} writes or deletes files the guard cannot see; confirm it.`;
    const { literals, dynamic } = literalWrites(text);
    if (DESTRUCTIVE_API_TEXT.test(text) || dynamic || !literals.length) {
      push('ask', generic, category);
      return;
    }
    for (const lit of literals) {
      const r = resolveTarget(lit, cwd, ctx);
      if (r.unknown || r.devnull || typeof r.rel !== 'string' || !r.rel || protectedRel(r.rel, ctx)) {
        push('ask', generic, category);
        return;
      }
    }
    for (const lit of literals) {
      const rel = resolveTarget(lit, cwd, ctx).rel;
      if (/^engineering\//i.test(rel) || !(ctx.writeCheck)) {
        push('ask', generic, category);
        return;
      }
      if (relIsArtifact(rel)) continue;
      const d = ctx.writeCheck(rel);
      if (d?.decision === 'deny' || d?.decision === 'ask') push(d.decision, `${who} writes ${rel}: ${d.reason}`, d.category || d.tag || 'off_plan', { paths: [rel], ...(d.plan_first ? { plan_first: true } : {}) });
    }
  };
  const gctx = { ...ctx, extraSecret };
  // A redirection a benign pipeline stage may carry: a write to a project file the write rules allow (see benignStage).
  const redirectOk = (r) => {
    if (!WRITE_REDIRECT.test(r.op) || READ_REDIRECT.test(r.op) || r.obscure) return false;
    const t = resolveTarget(r.target, cwd, ctx);
    if (t.devnull) return true;
    if (t.unknown || typeof t.rel !== 'string' || !t.rel || (ctx.root && realRel(ctx.root, t.rel) !== t.rel)) return false;
    return relIsArtifact(t.rel) || writeAllowed(t.rel, ctx);
  };
  // Fail safe: what the guard cannot fully understand denies an AI-EOS agent and asks everyone else.
  // These are judged after every other rule: one that is already as strict (a deny, or an ask the guard could not resolve)
  // says the same thing, so only a call nothing else stops gets this reason.
  const unknowns = [];
  // A NUL byte: the shell and the guard would read the line differently.
  if (String(command ?? '').includes('\0')) {
    unknowns.push(actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly'
      ? { decision: 'deny', reason: 'The command contains a NUL byte, which the guard cannot read as the shell would; run a plain command.', tag: null }
      : { decision: 'ask', reason: 'The command contains a NUL byte, which the guard cannot read as the shell would; confirm it.', tag: 'unresolvable' });
  }
  const unknownCommand = (why) => {
    if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') unknowns.push({ decision: 'deny', reason: `${why}; run a literal command the guard can read.`, tag: null });
    else unknowns.push({ decision: 'ask', reason: `${why}; confirm it.`, tag: 'unresolvable' });
  };
  if (tooLong) {
    unknownCommand(`The command is longer than ${MAX_COMMAND_LENGTH} characters, too long for the guard to analyze`);
    aieosOnly = false;
  }

  if (/(^|[\s;&|])([\w:.-]+)\s*\(\)\s*\{\s*\2\s*\|\s*\2\s*&\s*\}\s*;?\s*\2(?![\w])/.test(rawAll)) push('deny', 'Fork bomb pattern.');
  if (/\b(iex|invoke-expression)\b[\s\S]*\b(downloadstring|irm|iwr|invoke-restmethod|invoke-webrequest|net\.webclient)\b|\b(downloadstring|irm|iwr|invoke-restmethod|invoke-webrequest)\b[\s\S]*\|\s*(iex|invoke-expression)\b/i.test(rawAll)) {
    push('deny', 'Executing downloaded PowerShell code runs unreviewed remote code. Download, review, then run it yourself.');
  }
  if (/\[(system\.)?environment\]::getenvironmentvariables\s*\(/i.test(rawAll)) push('deny', 'Reading environment variables in bulk would expose secrets.');
  for (const m of rawAll.matchAll(/getenvironmentvariable\s*\(\s*['"]([A-Za-z0-9_]+)['"]/gi)) {
    if (SECRET_NAME.test(m[1])) push('deny', 'Printing a secret-like environment variable.');
  }
  if (/\[(system\.)?io\.file\]::(write|append|delete|copy|move|replace)/i.test(rawAll) && ENGINE_RECORD_TEXT.test(rawAll)) {
    push('deny', 'Scripts may not touch AI-EOS engine records; use the aieos CLI.');
  }

  // A plain segment repeated in the same directory (`a; a; a …`) decides the same each time: its concerns are already
  // recorded (reasons are deduplicated), so only its share of the listed bookkeeping is replayed (see plainRepeatKey).
  const repeats = new Map();
  let pending = null;
  const settle = () => {
    if (pending && cwd === pending.cwd) repeats.set(pending.key, { listed: segListed.length > pending.listedAt ? segListed[pending.listedAt] : undefined, download: pipelineDownload });
    pending = null;
  };
  for (const seg of segments) {
    settle();
    sink = seg.variant ? variantResults : results;
    const repeatKey = plainRepeatKey(seg, cwd);
    const seen = repeatKey === null ? undefined : repeats.get(repeatKey);
    if (seen) {
      if (seen.listed !== undefined) {
        listedCount++;
        segListed.push(seen.listed);
      }
      pipelineDownload = seen.download;
      continue;
    }
    if (repeatKey !== null) pending = { key: repeatKey, cwd, listedAt: segListed.length };
    if (seg.depthExceeded) {
      push('ask', 'Command nesting is too deep to analyze safely; split it into simple separate commands (one step per call), or confirm it.', 'nesting');
      aieosOnly = false;
      continue;
    }
    // Something the parser found it cannot judge (arithmetic over an unknown value, ${…@P}, a command-carrying variable …).
    if (seg.unknownReason) {
      unknownCommand(`The command has ${seg.unknownReason}`);
      aieosOnly = false;
      continue;
    }
    const words = seg.words;
    const raw = seg.raw || words.join(' ');
    const body = [...(seg.heredocs || []), seg.herestring || ''].join('\n');
    if (!seg.piped) pipelineDownload = false;
    // An unterminated quote or substitution (or an array literal hiding commands): the shell would not run what the guard read.
    if (seg.unterminated) unknownCommand('The command has an unterminated quote or substitution, or a construct the guard cannot parse, so it cannot tell what runs');
    if (!words.length) {
      aieosOnly = false;
      continue;
    }
    let head = baseName(words[0]);
    let args = words.slice(1);
    // `sh -c "$(…)"`: a script the guard cannot read is an unknown command.
    if (seg.unknownScript) {
      unknownCommand(`The script ${words[0]} takes its value from a substitution or variable the guard cannot resolve`);
      continue;
    }
    // `A="rm \`echo -rf /\`"; $A`: a variable this command set to a non-literal value names no command the guard can judge.
    if (seg.unresolvedHead) {
      if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', `The command ${words[0]} takes its value from a substitution the guard cannot resolve; run a literal command.`);
      else push('ask', `The command ${words[0]} takes its value from a substitution the guard cannot resolve; confirm it.`, 'unresolvable');
    }
    // An input (or output) the command reads from a value the guard cannot know (`while read f; do cat < "$f"; done`).
    if (seg.unknownInput !== undefined) unknownCommand(`${head} redirects to or from ${seg.unknownInput}, a value the guard cannot resolve (read, an array, a substitution, a loop over a listing)`);
    // A file reader, writer or remover given a value the guard cannot know: a variable from a substitution, read, mapfile,
    // an array or a loop over a listing (`for f in $(ls -a); do cat $f; done`), or a substitution that is not a listing
    // narrowed by -name (`cat $(cat list.txt)`). Printing or testing such a value (echo, printf, test) is harmless.
    // tee's arguments are write targets, judged by the write-target rules below; the engine CLI's arguments are no file names.
    // The same holds for the risky tools (git, npm, kubectl, docker, curl …): see riskyUnresolvedWord.
    if (!HARMLESS_ANY_ARGS.has(head) && (FILE_TOUCHERS.has(head) || RISKY_TOOLS.has(head)) && head !== 'tee' && !looseAieosArgs(words)) {
      const word = riskyUnresolvedWord(seg, head, extraSecret);
      if (word !== null) unknownCommand(`${head} is given ${word}, a value the guard cannot resolve (a variable, an array, read, or the output of a command substitution)`);
    }
    // Redirections in a form the guard does not take at face value (`>& file`, `<>`), or on a command that is only
    // assignments or `exec` (`a=x > f`, `exec 3<.env`): judged by the read and write rules below, and UNKNOWN.
    if (seg.redirectOnly || seg.redirects.some((r) => r.obscure)) unknownCommand(`${head} has a redirection in a form the guard does not take at face value (\`>& file\`, \`<>\`, or on a command that is only assignments or exec)`);

    // cd within the same command changes where relative targets point.
    if (['cd', 'pushd', 'chdir', 'set-location', 'sl'].includes(head)) {
      const dest = positional(args)[0];
      if (!dest || dest === '-') cwd = null;
      else {
        const r = resolveTarget(dest, cwd, ctx);
        cwd = r.unknown || r.rel === null ? null : r.rel;
      }
      continue;
    }

    // Positive allowlist bookkeeping (see allowMode): a segment is "listed" when it only inspects.
    listedCount++;
    {
      const filterOk = seg.piped && PIPE_FILTERS.has(head) && !args.some((x) => /^(-o|--output(=.*)?|-i|--in-place)$/.test(x));
      // A command with shell grammar (if/while/for … done) is never a plain listing.
      const ok = !seg.keyword && !body.trim() && harmlessRedirects(seg) && (readOnlyCommand(head, args) || filterOk) && !/\$\(|`|<\(|>\(/.test(raw);
      segListed.push(ok);
    }

    // AI-EOS engine.
    const loose = looseAieosArgs(words);
    if (loose) {
      if (loose[0] === 'human') {
        push('deny', 'Human-only AI-EOS actions are performed by the developer typing the corresponding /ai-eos: command.');
        aieosOnly = false;
        continue;
      }
      const strict = strictAieosArgs(seg, ctx.aieosPath);
      const p = strict ? cliPositionals(strict) : loose;
      const flags = strict || words;
      if (p[0] === 'claim' && p[1]) claim = p[1];
      // `--check` only reads the settings file (1.9.1): no governance ask for it.
      if (p[0] === 'config' && p[1] === 'install-settings' && !sub && !(Array.isArray(flags) && flags.includes('--check'))) {
        push('ask', 'Installing permission rules into .claude/ settings changes what runs without a prompt; confirm it.', 'governance');
        aieosOnly = false;
        continue;
      }
      if (p[0] === 'plan' && p[1] === 'amend' && !sub) {
        push('ask', 'Amending the plan changes what agents may touch; confirm it (approval is then required again).', 'replan');
        aieosOnly = false;
        continue;
      }
      if (p[0] === 'worktree' && p[1] === 'remove' && !sub) {
        // The engine refuses an unfinished workflow; removing a working directory still asks.
        removal('Removing an AI-EOS worktree deletes its working directory; confirm it.');
        aieosOnly = false;
        continue;
      }
      // `integrate accept` waives a file the integration gate would block and `task revert` restores or deletes a task's files:
      // both are the developer's decision. Never auto-allowed (not on ORCHESTRATOR_AIEOS), a governance ask for the main session
      // (never inside an autopilot envelope), denied for subagents below.
      if (!sub && ((p[0] === 'integrate' && p[1] === 'accept') || (p[0] === 'task' && p[1] === 'revert'))) {
        push('ask', `\`aieos ${p[0]} ${p[1]}\` ${p[0] === 'integrate' ? 'waives a file the integration gate would block' : 'restores or deletes files a task changed'}; it is the developer's decision. Confirm it.`, 'governance');
        aieosOnly = false;
        continue;
      }
      if (p[0] === 'archive' && !sub && flags.includes('--force')) {
        push('ask', 'Archiving an unfinished workflow closes it (its records move to engineering/archive/); confirm it.', 'governance');
        aieosOnly = false;
        continue;
      }
      if (sub && !SUBAGENT_AIEOS(p, flags)) {
        push('deny', `\`aieos ${p.slice(0, 2).join(' ')}\` is an orchestrator-only command; subagents report results instead.`);
        aieosOnly = false;
        continue;
      }
      if ((p[0] === 'check' && (p[1] === 'run' || p[1] === 'run-many') && p[2]) || (p[0] === 'recovery' && p[1] === 'attempt')) {
        // Every check the command would execute is evaluated; all must be known and clean.
        const ids = p[0] === 'recovery' ? [[null, p[2]]] : (p[1] === 'run' ? [p[2]] : p.slice(2)).map((id) => [id, null]);
        let clean = true;
        for (const [checkId, recId] of ids) {
          const underlying = ctx.checkCommand ? ctx.checkCommand(checkId, recId) : null;
          if (!underlying) {
            clean = false;
            continue;
          }
          const inner = evaluateCommand(underlying, { ...ctx, checkCommand: null, actor: { kind: 'main' } });
          if (inner.decision === 'deny' || inner.decision === 'ask') {
            if (inner.decision === 'ask' && inner.concerns?.length) {
              // Forward the inner concerns' categories and paths so the autopilot can place each one.
              for (const c of inner.concerns) {
                push('ask', `The check's command is guarded (${checkId || recId}): ${c.reason}`, c.category || 'check_command', { paths: c.paths ?? undefined, packages: c.packages ?? undefined, ecosystem: c.ecosystem ?? undefined, manager: c.manager ?? undefined });
              }
            } else push(inner.decision, `The check's command is guarded (${checkId || recId}): ${inner.reasons.join(' ')}`, 'check_command');
            clean = false;
          }
        }
        // A check whose command comes from the committed config or the approved plan and that the
        // guard finds clean runs without a prompt; an unknown check is left to normal permissions.
        if (!(strict && clean)) aieosOnly = false;
        if (strict) continue;
      } else if (strict) {
        if (!(SUBAGENT_AIEOS(p, strict) || (!sub && ORCHESTRATOR_AIEOS(p)))) aieosOnly = false;
        continue;
      }
      // Not an exact invocation (node flags, wrappers, another script path): never auto-allowed;
      // it is evaluated below like any other command, and a state-changing subcommand asks.
      // A node binary given by path (./x/node) could be anything; shell variables and functions that wrap the
      // plain invocation ($AIEOS …, AIEOS() { node … "$@"; }) are the orchestrator's normal shorthand.
      if (!strict && !sub && ctx.autoAllow && /[\\/]/.test(words[0]) && /^node(\.exe)?$/i.test(baseName(words[0])) && !SUBAGENT_AIEOS(p, words)) {
        push('ask', `The AI-EOS engine was invoked through a non-standard node (${words[0]}); run it as plain \`node <aieos.mjs> …\`.`, 'nonstandard_node');
      }
    }
    // `… aieos … | head -20` and similar: a read-only filter at the end of a pipe does not
    // change what the engine command does.
    const filterWrites = args.some((x) => /^(-o|--output(-file)?(=.*)?|--in-place|-i)$/.test(x) || /^--output=/.test(x));
    if (!(seg.piped && !loose && PIPE_FILTERS.has(head) && !seg.redirects.length && !body && !filterWrites)) aieosOnly = false;

    const head0 = head;
    const args0 = args;
    // python -m <module> / npx-style runners: evaluate the tool they run.
    if (['python', 'python3', 'py'].includes(head) && args[0] === '-m' && args[1]) {
      head = baseName(args[1]);
      args = args.slice(2);
    }
    {
      const pyRunner = runnerPackage(head, args);
      if (pyRunner && pyRunner.eco === 'pypi') {
        const rest = head === 'uvx' ? args : head === 'pipx' ? args.slice(1) : args.slice(2);
        const idx = rest.findIndex((x) => x === pyRunner.pkg || x.startsWith(`${pyRunner.pkg}==`) || x.startsWith(`${pyRunner.pkg}@`));
        if (idx !== -1) { head = baseName(pyRunner.pkg); args = rest.slice(idx + 1); }
      }
    }
    if (['npx', 'bunx', 'pnpx'].includes(head) || (['pnpm', 'yarn', 'npm'].includes(head) && ['dlx', 'exec', 'x'].includes(args[0]))) {
      const rest = ['npx', 'bunx', 'pnpx'].includes(head) ? args : args.slice(1);
      const idx = rest.findIndex((x) => !x.startsWith('-'));
      if (idx !== -1) {
        head = baseName(rest[idx].replace(/(?!^)@[^/]*$/, '').replace(/^@[^/]+\//, ''));
        args = rest.slice(idx + 1);
      }
    }

    // One-shot package runners fetch and execute code that is not in the project.
    {
      const runner = runnerPackage(head0, args0);
      if (runner && !runnerKnown(runner.pkg, ctx)) {
        push('ask', `${head0}${args0[0] && !args0[0].startsWith('-') && head0 !== 'npx' ? ` ${args0[0]}` : ''} downloads and runs ${runner.pkg}, which is not a dependency of this project; confirm it (or add it to the project and run it from there).`, 'runner_exec', { packages: [runner.pkg], ecosystem: runner.eco });
      }
    }
    // Formatters and autofixers rewrite files in place: explicit files go through the ownership gate; a tree-wide run
    // while task locks are held would touch files other agents own.
    {
      const fmt = formatterWrite(head, args);
      if (fmt) {
        if (actor.kind === 'aieos-readonly') push('deny', `${actor.agentType} is read-only: ${head} rewrites files in place.`);
        else {
          const resolved = fmt.targets.map((t) => ({ t, r: resolveTarget(t, cwd, ctx) }));
          const isFile = ({ t, r }) => {
            if (/[*?[{]/.test(t) || r.unknown || r.devnull || typeof r.rel !== 'string' || !r.rel || r.rel === '..' || r.rel.startsWith('../')) return false;
            try { return fs.statSync(path.join(ctx.root, r.rel)).isFile(); } catch { return /\.[A-Za-z0-9]+$/.test(r.rel); }
          };
          const tree = resolved.length === 0 || resolved.some((x) => !isFile(x));
          if (tree) {
            if (actor.kind === 'aieos-impl') push('deny', `${head} rewrites files across the tree; an implementation agent may change only its task's files. Run it on the files your task owns, or use the Write/Edit tools.`, 'tree_wide_write');
            else if (ctx.locksHeld) push('ask', `${head} rewrites files across the tree while task locks are held; it would change files that running agents own. Run it on explicit files, or after the tasks report.`, 'tree_wide_write');
          } else if (ctx.writeCheck) {
            for (const { r } of resolved) {
              if (protectedRel(r.rel, ctx)) { push('ask', `${head} would rewrite ${r.rel}, a protected file; confirm it.`, 'governance', { paths: [r.rel] }); continue; }
              const d = ctx.writeCheck(r.rel);
              if (d?.decision === 'deny' || d?.decision === 'ask') push(d.decision, `${head} rewrites ${r.rel}: ${d.reason}`, d.category || d.tag || 'off_plan', { paths: [r.rel], ...(d.plan_first ? { plan_first: true } : {}) });
            }
          }
        }
      }
    }
    // Containers: privileged runs, host mounts outside the project, destructive commands inside, risky compose files.
    {
      const cc = containerConcern(head, args, ctx);
      if (cc) {
        if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', `${head}: ${cc}. Agents do not run containers that reach beyond the project.`, 'container_run');
        else push('ask', `${head}: ${cc}; confirm it.`, 'container_run');
      }
    }
    // `via` (lib/shell.mjs unwrap): xargs is found wherever it stands among the wrappers (`command xargs rm`,
    // `FOO=1 nohup xargs rm`), not only as the first word of the segment.
    const viaXargs = (seg.via || []).includes('xargs');
    if (!seg.piped && (viaXargs || head === 'xargs' || /(^|[|;&]\s*)xargs\s/.test(raw))) {
      const changer = viaXargs && (XARGS_CHANGERS.has(head) || (head === 'sed' && args.some((a) => /^-[a-zA-Z]*i/.test(a))));
      // The text after the first xargs of each |;& piece (one scan, not one per xargs: `xargs xargs … cat` stays linear).
      const afterXargs = raw.split(/[|;&]/).map((piece) => piece.slice(piece.search(/\bxargs\b/))).filter((_, i, all) => /\bxargs\b/.test(all[i]));
      if (changer || afterXargs.some((t) => /\b(rm|rmdir|shred|unlink|mv|chmod|chown|truncate)\b|\bsed\s+-[a-zA-Z]*i/.test(t))) {
        if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', 'xargs feeds files the guard cannot enumerate to a command that changes them; agents change files with the Write/Edit tools only.');
        else push('ask', 'xargs feeds files the guard cannot enumerate to a command that changes or deletes them; confirm it.', 'bulk_delete');
      }
      // xargs reading its names from a file or redirected input (`xargs -a list cat`, `-alist`, `-0a list`, `--arg-file list`,
      // `xargs cat < list`): the names are not enumerable, so a reader among them may open secret files.
      const firstXargs = raw.search(/\bxargs\b/);
      const namesFromFile = (firstXargs !== -1 && /(?:^|\s)(?:--arg-file(?:=|\s|$)|-[0-9A-Za-z]*a)/.test(raw.slice(firstXargs))) || seg.redirects.some((r) => READ_REDIRECT.test(r.op));
      if (viaXargs && FILE_READERS.has(head) && namesFromFile) {
        if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', `xargs ${head} reads the names in a file the guard cannot enumerate, which may include secret files; name the files instead.`);
        else push('ask', `xargs ${head} reads the names in a file the guard cannot enumerate, which may include secret files; confirm it.`, 'secrets');
      }
    }
    // eval of computed text, find that writes, awk programs that run commands.
    if (head === 'eval' && /\$|`/.test(args.join(' '))) push('ask', 'eval runs text the guard cannot see (a variable or command substitution); confirm it.', 'script_exec');
    if (['awk', 'gawk', 'mawk', 'nawk'].includes(head) && /\bsystem\s*\(|\|\s*getline|print[^;}]*[|>]\s*["']?[A-Za-z/]/.test(raw)) {
      if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', 'This awk program runs commands or writes files; agents change files with the Write/Edit tools.');
      else push('ask', 'This awk program runs commands or writes files the guard cannot see; confirm it.', 'inline_script');
    }
    if (head === 'find' && args.some((x) => FIND_WRITE.test(x))) {
      const execIdx = args.findIndex((x) => /^-(exec|execdir|ok|okdir)$/.test(x));
      const inner = execIdx === -1 ? null : baseName(args[execIdx + 1] || '');
      const harmlessExec = inner !== null && ['grep', 'egrep', 'fgrep', 'rg', 'cat', 'wc', 'head', 'tail', 'file', 'stat', 'ls', 'md5sum', 'sha1sum', 'sha256sum', 'echo', 'test', 'basename', 'dirname'].includes(inner) && !args.some((x) => /^-(delete|fprint0?|fprintf|fls)$/.test(x));
      if (!harmlessExec) {
        if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', 'find -exec/-delete changes files the guard cannot enumerate; agents change files with the Write/Edit tools only.');
        else push('ask', 'find -exec/-delete changes files the guard cannot enumerate; confirm it.', args.includes('-delete') ? 'bulk_delete' : 'bulk_write');
      }
    }

    // Scripts written during this workflow: the guard cannot see inside a file, so running one that an
    // agent or the orchestrator modified asks, unless it is one of the plan's validation commands.
    if (ctx.touched) {
      const scripts = [];
      if (/[\\/]/.test(words[0])) scripts.push(words[0]);
      if (head === 'source' || head === '.') scripts.push(positional(args)[0]);
      const runner = SHELLS.has(head) || SCRIPT_RUNNERS.has(head);
      if (runner) {
        // Preloaded modules run before anything else.
        for (let i = 0; i < args.length; i++) {
          const m = /^(-r|--require|--import|--loader|--experimental-loader|--preload)(=(.+))?$/.exec(args[i]);
          if (m) scripts.push(m[3] ?? args[i + 1]);
        }
        // Scripts fed on stdin: `node < file`.
        for (const r of seg.redirects) if (/^\d*<$/.test(r.op)) scripts.push(r.target);
        // --check / --syntax-check / -c parse without executing; `bun test` / `deno test` run the test runner.
        // (only before the script name: after it the flag belongs to the script).
        const firstPos = args.findIndex((x) => !x.startsWith('-'));
        const checkOnly = args.some((x, i) => /^(--check|--syntax-check)$/.test(x) && (firstPos === -1 || i < firstPos));
        if (!args.includes('--test') && !checkOnly && !args.some((x) => /^(-c|-e|-m|-p|--eval|--print|-Command|-EncodedCommand)$/i.test(x))) {
          const fileFlag = args.findIndex((x) => /^-File$/i.test(x));
          let pos = positional(args).filter((x) => x !== '-' && x !== '--');
          if (['bun', 'deno'].includes(head)) {
            if (pos[0] === 'test') pos = [];
            else if (pos[0] === 'run') pos = pos.slice(1);
          }
          scripts.push(fileFlag !== -1 ? args[fileFlag + 1] : pos[0]);
        }
      }
      const isValidation = ctx.validationCommands?.has(raw.trim()) || ctx.validationCommands?.has(rawAll.trim());
      for (const script of scripts.filter(Boolean)) {
        const r = resolveTarget(script, cwd, ctx);
        const relScript = r.rel ?? null;
        if (isValidation) break;
        if (relScript === null && r.abs && isTempPath(r.abs, r.display) && (runner || /[\\/]/.test(words[0]))) {
          push('ask', `${script} runs a script from a temporary directory, outside the files the guard tracks; confirm it.`, 'temp_script');
          break;
        }
        if (!relScript || TEST_FILE.test(relScript)) continue;
        const key = NOCASE ? relScript.toLowerCase() : relScript;
        const touched = ctx.touched();
        const hit = touched.has(key) || [...touched].some((t) => t.startsWith(`${key}/`));
        if (hit) {
          // A script the actor owns under the approved plan whose content shows no writes, network or
          // secrets runs without a prompt (the same trust `npm test` gets); anything else asks.
          if (ownedCleanScript(relScript, ctx)) continue;
          push('ask', `${script} was modified during this workflow; running it executes code the guard cannot inspect. Confirm it (the plan's validation commands and test files run without asking).`, 'modified_script', { paths: [relScript] });
          break;
        } else {
          // Not changed in this workflow, but still code the guard cannot see: scan it for writes, network and destructive commands.
          const risk = scriptRisk(relScript, ctx);
          if (risk && !(ctx.validationCommands?.has(raw.trim()))) {
            push('ask', `${script} ${risk}; running it executes code the guard cannot inspect. Confirm it (registered checks and test files run without asking).`, 'script_exec', { paths: [relScript] });
            break;
          }
        }
      }
    }

    if (head === 'claude' && (/ai-eos:/i.test(raw) || sub)) {
      push('deny', 'Launching Claude Code sessions that run AI-EOS commands is reserved for the developer.');
    }
    if (blocked.some((re) => re.test(raw))) push('deny', 'Blocked by ai-eos.config.json guards.extra_blocked_commands.');

    // Remote code execution: downloads piped or passed to an interpreter.
    if (/^(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|http|aria2c)$/.test(head)) pipelineDownload = true;
    const interpreter = SHELLS.has(head) || INTERPRETERS.has(head) || head === 'iex' || head === 'invoke-expression';
    if (interpreter && ((seg.piped && pipelineDownload) || DOWNLOADERS.test(raw.replace(/^\S+/, '')) && (args.some((x) => /^-[a-z]*c$|^-e$|^-Command$/i.test(x)) || /<\(/.test(raw) || raw.includes('<(…)')))) {
      push('deny', 'Running downloaded code directly executes unreviewed remote code. Download, review, then run it yourself.');
    }

    // Shells and interpreters fed from stdin: evaluate what we can see, ask otherwise.
    if (interpreter && !args.some((x) => /^-[a-z]*c$|^-e$|^--eval$|^-p$|^-Command$|^-File$/i.test(x)) && positional(args).filter((x) => x !== '-' && x !== '-s').length === 0) {
      if (body.trim()) {
        if (SHELLS.has(head) || head === 'iex') {
          const inner = evaluateCommand(body, { ...ctx, toolName: head === 'iex' ? 'PowerShell' : 'Bash', checkCommand: null });
          if (inner.decision === 'deny' || inner.decision === 'ask') push(inner.decision, `Script fed to ${head}: ${inner.reasons.join(' ')}`, 'stdin_shell_script');
        } else if (ENGINE_RECORD_TEXT.test(body)) {
          push('deny', 'Scripts may not touch AI-EOS engine records; use the aieos CLI.');
        } else if (ENV_ACCESS_TEXT.test(body) || SECRET_FILE_TEXT.test(body)) {
          push('deny', 'This script reads environment variables or secret files and would expose secrets.');
        } else if (sub && actor.kind === 'aieos-readonly' && WRITE_API_TEXT.test(body)) {
          push('deny', `${actor.agentType} is read-only: scripts that write files are not allowed.`);
        } else if (WRITE_API_TEXT.test(body)) {
          if (actor.kind === 'aieos-impl') push('deny', 'Scripts fed to an interpreter can write anywhere; change files with the Write/Edit tools instead.');
          else if (ctx.autoAllow) inlineWriteAsk(body, `A script fed to ${head}`, 'stdin_script');
        }
      } else if (seg.piped) {
        push('ask', `${head} is reading commands from a pipe; confirm what it runs.`, 'pipe_exec');
      }
    }

    // Inline scripts (-e/-c): inspect their text.
    const inline = (['node', 'nodejs', 'deno', 'bun'].includes(head) && args.some((x) => /^(-e|-p|--eval|--print|eval)(=|$)/.test(x))) ||
      (['python', 'python3', 'py', 'pypy'].includes(head) && args.includes('-c')) ||
      (['perl', 'ruby', 'php', 'lua', 'osascript'].includes(head) && args.some((x) => /^-[a-zA-Z]*[erE]$/.test(x))) ||
      (['powershell', 'pwsh'].includes(head) && args.some((x) => /^-(c|command)$/i.test(x)));
    if (['powershell', 'pwsh'].includes(head) && args.some((x) => /^-(e|ec|enc|encodedcommand)$/i.test(x))) {
      push('deny', 'Encoded PowerShell commands cannot be inspected.');
    }
    if (inline) {
      if (ENGINE_RECORD_TEXT.test(raw)) push('deny', 'Inline scripts may not touch AI-EOS engine records; use the aieos CLI.');
      if (SECRET_FILE_TEXT.test(raw)) push('deny', 'This inline script reads secret files.');
      if (ENV_ACCESS_TEXT.test(raw) && /(console\.log|print|puts|echo|write-output|write-host|-p\b|--print|stdout|dump|json\.dumps)/i.test(raw)) {
        push('deny', 'This inline script prints environment variables.');
      }
      if (actor.kind === 'aieos-readonly' && WRITE_API_TEXT.test(raw)) push('deny', `${actor.agentType} is read-only: inline scripts that write files are not allowed.`);
      else if (WRITE_API_TEXT.test(raw)) {
        if (actor.kind === 'aieos-impl') push('deny', 'Inline scripts can write anywhere; change files with the Write/Edit tools instead.');
        else if (ctx.autoAllow) inlineWriteAsk(raw, 'This inline script', 'inline_script');
      }
    }

    // Bulk writers and patch appliers: the files they change cannot be enumerated from the command line.
    {
      const { args: gargs } = gitParse(args);
      const gitSub = head === 'git' ? (gargs[0] || '') : '';
      const gitBulk = head === 'git' && (/^(apply|am|cherry-pick|revert|checkout-index|merge|pull)$/.test(gitSub) || (gitSub === 'stash' && /^(pop|apply)$/.test(gargs[1] || '')));
      const bulk = gitBulk || head === 'patch' || (BULK_WRITERS.has(head) && !(head === 'tar' && args.some((x) => /^-?[a-zA-Z]*[ct]/.test(x) && !/x/.test(x))) && !args.includes('--list') && !args.includes('-l'))
        || (head === 'gawk' && args.includes('-i'));
      let exempt = false;
      if (bulk && gitBulk && actor.kind === 'main') {
        // Fast-forward merges/pulls and `stash pop` move already-reviewed commits or the actor's own stash
        // into the tree: fine when the tree is clean or every local change is inside the envelope.
        const ffOnly = /^(merge|pull)$/.test(gitSub) && gargs.includes('--ff-only') && !gargs.includes('--no-ff');
        const pop = gitSub === 'stash' && gargs[1] === 'pop';
        if (ffOnly || pop) {
          const dirty = gitDirtyPaths(ctx.root);
          exempt = dirty !== null && dirty.every((rel) => writeAllowed(rel, ctx));
        }
      } else if (bulk && (head === 'tar' || head === 'unzip')) {
        // Archive extractors into an explicit in-project directory the ownership gate allows.
        exempt = extractDestOk(head, args, cwd, ctx);
      }
      if (bulk && !exempt) {
        if (actor.kind === 'aieos-impl') push('deny', `${head}${gargs[0] ? ` ${gargs[0]}` : ''} writes files the guard cannot enumerate; agents change files with the Write/Edit tools only.`);
        else if (ctx.autoAllow) push('ask', `${head}${gargs[0] ? ` ${gargs[0]}` : ''} writes files the guard cannot enumerate; confirm it.`, 'bulk_write');
      }
    }

    // Catastrophic / destructive filesystem operations.
    const homeAbs = toPosix(os.homedir());
    const rootCtx = { root: ctx.root, homeAbs };
    if (['rimraf', 'del-cli', 'trash-cli'].includes(head) && actor.kind === 'aieos-impl') push('deny', `${head} deletes files the guard cannot attribute to a task; agents delete files through their owner.`);
    if (['rm', 'remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir', 'rimraf', 'del-cli', 'trash-cli'].includes(head) && !(actor.kind === 'aieos-impl' && ['rimraf', 'del-cli', 'trash-cli'].includes(head))) {
      const recursive = args.some((x) => x === '--recursive' || /^-[a-zA-Z]*[rR]/.test(x) || /^-recurse$/i.test(x) || /^\/s$/i.test(x));
      const windowsStyle = ['del', 'erase', 'rd'].includes(head);
      // PowerShell passes arrays as comma-separated words ("dist, build").
      const targets = args.flatMap((x) => (ps ? x.split(',') : [x])).map((x) => x.trim()).filter(Boolean)
        .filter((x) => !x.startsWith('-') && !(windowsStyle && /^\/[a-z?]$/i.test(x)));
      const resolved = targets.map((t) => ({ t, r: resolveTarget(t, cwd, ctx), root: destroysRoot(t, cwd, ctx) }));
      const rootish = resolved.filter((x) => x.root === true);
      if (rootish.length) {
        push('deny', `Refusing to delete a root, home or whole-project path (${rootish.map((x) => x.t).join(', ')}).`);
      } else if (resolved.some((x) => x.root === 'unknown')) {
        push('ask', `Deleting ${targets.join(', ')} relative to an unknown directory; confirm it.`, 'unknown_delete');
      } else if (seg.piped && ps && !targets.length) {
        push('ask', 'Removing items fed from a pipeline; confirm what is deleted.', 'pipe_delete');
      } else if (recursive || targets.some((t) => /[*?]/.test(t))) {
        const scratch = ({ t, r }) => isArtifactTarget(r.rel ?? t) || tempTarget(r, t);
        if (!targets.length || !resolved.every(scratch)) {
          // paths: only when every target is a literal in-project path (OS temp and build-artifact targets need no check).
          const owned = resolved.filter((x) => !scratch(x)).map((x) => literalInProject(x.t, cwd, ctx));
          push('ask', `Recursive or wildcard delete of ${targets.join(', ') || '(unspecified)'}: confirm it.`, 'bulk_delete', targets.length && owned.every((x) => x !== null) ? { paths: [...new Set(owned)] } : {});
        }
      } else if (!targets.length && seg.piped && seg.wrapped) {
        // `… | xargs rm`: the targets come from the pipe and cannot be checked.
        if (actor.kind === 'aieos-impl') push('deny', 'Deleting files fed through a pipe hides the targets from the guard; name them directly.');
        else push('ask', 'Deleting files fed through a pipe (xargs); confirm what is removed.', 'removal');
      } else {
        const kept = resolved.filter(({ t, r }) => !isArtifactTarget(r.rel ?? t) && !isTempPath(r.abs, t));
        if (kept.length) removal(`Deleting ${kept.map((x) => x.t).join(', ')}; confirm it.`, kept.map((x) => x.r.rel));
      }
    }
    if (head === 'unlink' || head === 'trash' || head === 'trash-put') {
      const kept = positional(args).filter((t) => !isTempPath(resolveTarget(t, cwd, ctx).abs, t));
      if (kept.length) removal(`Deleting ${kept.join(', ')}; confirm it.`, kept.map((t) => resolveTarget(t, cwd, ctx).rel));
    }
    if (head === 'find') {
      const firstExpr = args.findIndex((x) => /^[-!(]/.test(x));
      const paths = (firstExpr === -1 ? args : args.slice(0, firstExpr)).filter((x) => !x.startsWith('-'));
      const deletes = args.includes('-delete') || /-exec(dir)?\s+(rm|shred|del)\b/.test(raw);
      const filtered = args.some((x) => /^-(i?name|i?path|i?regex|type|newer|mtime|mmin|size|empty|perm|user)$/.test(x));
      if (deletes) {
        const roots = (paths.length ? paths : ['.']).map((p) => destroysRoot(p, cwd, ctx));
        const absoluteRoot = paths.some((p) => !RELATIVE_ROOTISH.test(p) && isRootish(p, rootCtx));
        if (absoluteRoot || (!filtered && roots.includes(true))) push('deny', 'find … -delete over a root, home or whole-project path.');
        else if (!filtered) push('ask', 'find … -delete without filters; confirm it.', 'bulk_delete');
        else if (!paths.every((p) => isArtifactTarget(p) || isTempPath(resolveTarget(p, cwd, ctx).abs, p))) removal('find … -delete removes files; confirm it.');
      }
    }
    if (['mv', 'move-item', 'mi', 'move'].includes(head) && positional(args).slice(0, -1).some((t) => destroysRoot(t, cwd, ctx) === true)) {
      push('deny', `Moving a root, home or whole-project path (${positional(args).join(' ')}).`);
    }
    if (['mv', 'move-item', 'mi', 'move'].includes(head) && positional(args).length >= 2) {
      const dest = resolveTarget(positional(args).at(-1), cwd, ctx);
      const sources = positional(args).slice(0, -1).map((t) => resolveTarget(t, cwd, ctx));
      const leaves = dest.unknown || dest.outside || (dest.rel === null && dest.abs);
      if (leaves && sources.some((x) => x.rel)) removal(`Moving ${sources.map((x) => x.display).join(', ')} out of the project removes it from the tree; confirm it.`, sources.map((x) => x.rel));
    }
    if (['cp', 'mv', 'rsync', 'copy-item', 'cpi', 'move-item', 'mi', 'robocopy', 'xcopy', 'tar', 'unzip', 'ln', 'install'].includes(head) && /(^|[\\/\s])\.ai-eos([\\/\s]|$)/.test(raw)) {
      push('deny', 'Copying or moving AI-EOS engine records is blocked; use the aieos CLI.');
    }
    if (head === 'rsync' && args.some((x) => /^--delete/.test(x))) {
      const dest = positional(args).at(-1) || '';
      if (isRootish(dest, rootCtx) || isRootish(dest.replace(/^[^:]+:/, ''), rootCtx)) push('deny', 'rsync --delete into a root or home path.');
      else push('ask', 'rsync --delete removes files at the destination; confirm it.', 'rsync_delete');
    }
    if (/^mkfs/.test(head) || ['fdisk', 'diskpart', 'format', 'shutdown', 'reboot', 'halt', 'poweroff', 'wipefs', 'blkdiscard', 'shred',
      'clear-disk', 'format-volume', 'initialize-disk', 'remove-partition', 'stop-computer', 'restart-computer'].includes(head) ||
      (head === 'init' && /^[06]$/.test(args[0] || ''))) {
      if (head !== 'shred' || args.some((x) => /^\/dev\//.test(x))) push('deny', `${head} can destroy the machine or its data.`);
      else push('ask', 'shred permanently destroys files; confirm it.', 'shred');
    }
    if (head === 'dd' && args.some((x) => /^of=\/dev\/(?!null|zero|stdout|stderr)/.test(x))) push('deny', 'dd to a raw device.');
    if (seg.redirects.some((r) => /^\/dev\/(sd|hd|nvme|disk|mmcblk)/.test(r.target))) push('deny', 'Writing to a raw disk device.');
    if (['chmod', 'chown', 'chgrp'].includes(head)) {
      if (positional(args).some((t) => isRootish(t, rootCtx)) && hasShortFlag(args, 'R')) push('deny', `Recursive ${head} on a root/home path.`);
      else if (hasShortFlag(args, 'R') || args.includes('--recursive') || args.includes('777')) push('ask', `${head} ${args.join(' ')} changes permissions broadly.`, 'permissions');
    }

    // A content reader fed a listing that no -name test narrows can print secret files it never names (see feedsFileReader).
    if (feedsFileReader(seg, head, args, extraSecret, redirectOk)) {
      if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', `${head} reads every file a listing names, which may include secret files; name the files, or narrow the listing with -name so no secret file is listed.`);
      else push('ask', `${head} reads every file a listing names, which may include secret files; confirm it, or narrow the listing with -name.`, 'secrets');
    }

    // Secrets: any command touching a secret file except metadata-only commands. Known limits, not judged here: whole-tree
    // archives and copies (`tar c . | base64`, `zip -r x.zip .`, `cp -r . /tmp/x`) carry every file, secrets included.
    const envFileValues = new Set(args.filter((x, i) => /^--env-file$/.test(args[i - 1] || '')));
    // Values of exclusion options (--exclude=.env*, -g '!.env', --ignore-file …) keep secrets OUT; they are not reads.
    const exclusionValues = new Set(args.filter((x, i) => /^(--exclude|--exclude-dir|--ignore|--ignore-file|-g|--glob|--iglob)$/.test(args[i - 1] || '') && /^!|exclude|ignore/.test(`${x} ${args[i - 1]}`)));
    // find's name/path predicates are secret reads only where the listing is acted on or fed to a reader (findExemptValues).
    const predicateValues = head === 'find' ? findExemptValues(args, findMerelyLists(seg, args, redirectOk)) : new Set();
    // Names fed to a reader on stdin (`xargs cat <<< .env`) and the input of dd (`dd if=.env`) are file reads.
    const fedNames = seg.herestring && (seg.via || []).includes('xargs') && FILE_READERS.has(head) ? seg.herestring.trim().split(/\s+/) : [];
    const secretArgs = [
      ...args.filter((x) => !isFlag(x) && !envFileValues.has(x) && !exclusionValues.has(x) && !predicateValues.has(x) && !x.startsWith('!')),
      ...args.filter((x) => /^--?[A-Za-z-]+=/.test(x) && !/^--?(exclude|ignore)/.test(x)).map((x) => x.slice(x.indexOf('=') + 1)).filter((x) => !x.startsWith('!')),
      ...(head === 'dd' ? args.filter((x) => /^if=/.test(x)).map((x) => x.slice(3)) : []),
      // Arguments with literal variables filled in (`A=.env; cat $A`), checked like the arguments as written.
      ...(seg.resolvedArgs || []).filter((x) => !isFlag(x) && !predicateValues.has(x) && !exclusionValues.has(x)),
      ...fedNames,
      ...seg.redirects.filter((r) => READ_REDIRECT.test(r.op)).map((r) => r.target),
      // Input redirected from a literal variable (`A=.env; cat < $A`), with the variable filled in.
      ...(seg.resolvedInputs || []),
    ].map((x) => x.replace(/^@/, '')).filter((x) => !envFileValues.has(x));
    // Case-insensitive: `cat .ENV` reads the secret file wherever the filesystem folds case.
    const touchesSecret = [...new Set(secretArgs)].find((x) => mayBeSecretName(x, extraSecret) || (/^[^:\s]+:[^/\\]/.test(x) && !/^[A-Za-z]:/.test(x) && mayBeSecretName(x.slice(x.indexOf(':') + 1), extraSecret)));
    if (touchesSecret && !SECRET_ARG_OK.has(head) && !['docker', 'podman', 'docker-compose', 'dotenv'].includes(head)) {
      push('deny', `${head} on ${touchesSecret} would expose secret file contents. Ask the developer for variable NAMES instead.`);
    }
    if (['cp', 'copy', 'copy-item', 'cpi'].includes(head)) {
      const pos = positional(args);
      if (pos.slice(0, -1).some((x) => secretPathAnyCase(x, extraSecret))) push('deny', 'Copying a secret file elsewhere is blocked.');
    }
    if (['env', 'printenv'].includes(head) && positional(args).length === 0) push('deny', 'Dumping the environment would expose secrets.');
    if (head === 'printenv' && positional(args).some((x) => SECRET_NAME.test(x))) push('deny', 'Printing a secret-like environment variable.');
    if ((head === 'export' && (args.length === 0 || args.includes('-p'))) || (head === 'declare' && args.some((x) => /^-[a-zA-Z]*[xp]/.test(x))) ||
      (head === 'compgen' && args.includes('-e')) || (head === 'set' && args.length === 0 && !ps) || (head === 'typeset' && args.includes('-x'))) {
      push('deny', 'Dumping variables would expose secrets.');
    }
    if (['get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi', 'get-content', 'gc', 'cat', 'type'].includes(head) && args.some((x) => /^env:/i.test(x))) push('deny', 'Reading env: would expose secrets.');
    if (['echo', 'printf', 'print', 'write-output', 'write', 'write-host', 'say', 'out-host'].includes(head) && SECRET_VAR.test(raw)) push('deny', 'Printing a secret-like variable.');
    if (ps && /^\$env:[A-Za-z0-9_]+$/i.test(words[0]) && SECRET_NAME.test(words[0].slice(5))) push('deny', 'Printing a secret-like variable.');
    if (credentialCommand(head, args, ctx)) push('deny', 'This command prints credentials or secret values.');
    if (ctx.secretFilesPresent && !searchScoped(head, args, cwd, ctx, extraSecret) && (((['grep', 'egrep', 'fgrep'].includes(head) && args.some((x) => /^-[a-zA-Z]*[rR]/.test(x) || x === '--recursive')) ||
      (head === 'rg' && args.some((x) => /^(--hidden|-uu+|--no-ignore|-\.)/.test(x))) || (['select-string', 'sls'].includes(head) && /-recurse|\*/i.test(raw))) &&
      !/--exclude[^ ]*\.env|--exclude-from|-g\s*['"]?!\.env|--exclude-dir/.test(raw))) {
      push('ask', 'Recursive search in a project with secret files (.env) can print their contents; exclude them or confirm.', 'secrets');
    }

    // Write targets: redirects and file-mutating commands, resolved against cd.
    const writeWords = [];
    if (MUTATORS.has(head)) {
      const pos = positional(args);
      if (['cp', 'copy', 'copy-item', 'cpi', 'install', 'ln'].includes(head)) writeWords.push(...pos.slice(-1));
      else writeWords.push(...pos);
    }
    if (head === 'sed' && args.some((x) => /^-[a-zA-Z]*i/.test(x) || x === '--in-place')) {
      const pos = positional(args);
      writeWords.push(...(args.some((x) => /^-(e|f)$/.test(x)) ? pos : pos.slice(1)));
    }
    if (head === 'perl' && args.some((x) => /^-[a-zA-Z]*i/.test(x))) writeWords.push(...positional(args).slice(1));
    if (head === 'dd') writeWords.push(...args.filter((x) => x.startsWith('of=')).map((x) => x.slice(3)));
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (head === 'sort' && (a === '-o' || a === '--output')) writeWords.push(args[i + 1]);
      if (head === 'sort' && /^--output=/.test(a)) writeWords.push(a.slice(9));
      if (head === 'curl' && (a === '-o' || a === '--output')) writeWords.push(args[i + 1]);
      if (head === 'wget' && (a === '-O' || a === '--output-document')) writeWords.push(args[i + 1]);
      if (head === 'wget' && /^--output-document=/.test(a)) writeWords.push(a.slice(18));
      if (['cp', 'install', 'mv', 'ln'].includes(head) && (a === '-t' || a === '--target-directory')) writeWords.push(args[i + 1]);
      if (['cp', 'install', 'mv', 'ln'].includes(head) && /^--target-directory=/.test(a)) writeWords.push(a.slice(19));
    }
    if (head === 'sponge') writeWords.push(...positional(args));
    if (head === 'curl' && args.some((x) => /^-[a-zA-Z]*O/.test(x) || x === '--remote-name')) writeWords.push(...positional(args).filter((x) => /^https?:/.test(x)).map((x) => x.split('/').pop().split('?')[0]).filter(Boolean));
    for (const r of seg.redirects) {
      if (WRITE_REDIRECT.test(r.op)) writeWords.push(r.target);
    }
    // A target named again (`> a > a …`) repeats the concerns its first naming recorded, without judging it again.
    const targetConcerns = new Map();
    let judging = null;
    const recordTarget = () => {
      if (judging) targetConcerns.set(judging.w, sink.slice(judging.at));
      judging = null;
    };
    for (const w of writeWords.filter(Boolean)) {
      recordTarget();
      const seen = targetConcerns.get(w);
      if (seen) {
        sink.push(...seen.map((x) => ({ ...x })));
        continue;
      }
      judging = { w, at: sink.length };
      const r = resolveTarget(w, cwd, ctx);
      if (r.devnull) continue;
      if (r.unknown) {
        if (ENGINE_RECORD_TEXT.test(w)) push('deny', `${w} may target AI-EOS engine records.`);
        // A target the guard cannot resolve ($VAR, $(...), or a cd to an unknown directory) must never
        // be auto-allowed: ownership, secrets and plan rules could not be checked.
        else if (actor.kind === 'aieos-impl' || actor.kind === 'aieos-readonly') push('deny', `Cannot resolve the write target ${w}; use a literal path inside your ownership.`);
        else if (ctx.autoAllow) push('ask', `The write target ${w} cannot be resolved by the guard; confirm it.`, 'unresolvable');
        continue;
      }
      let relPath = r.rel;
      const absPath = r.abs ?? null;
      if ((relPath === null || relPath === undefined) && absPath && ctx.siblingWorktree?.(absPath)) {
        push('deny', `${r.display} is inside another AI-EOS worktree; work on it in a session started there.`);
        continue;
      }
      // A symlink inside the owned tree must not reach outside it: check the real path too.
      if (relPath && ctx.root) {
        const real = realRel(ctx.root, relPath);
        if (real !== null && real !== relPath) {
          if (real === undefined) {
            if (sub) push('deny', `${r.display} resolves through a symlink to a path outside the project.`);
            else if (ctx.autoAllow) push('ask', `${r.display} resolves through a symlink to a path outside the project; confirm it.`, 'outside_project');
            continue;
          }
          relPath = real;
        }
      }
      if (relPath !== null && relPath !== undefined && targetTouchesEngine(relPath)) {
        if (!(relPath === 'engineering/.ai-eos/tasks.json' && !sub)) {
          push('deny', `${r.display} is written only by the aieos engine.`);
          continue;
        }
      }
      if (isVcsInternal(relPath ?? absPath ?? w) && /(^|\/)\.git\/(hooks|config|HEAD|refs|objects|index|info)/i.test(toPosix(relPath ?? absPath ?? w))) {
        push('deny', `Writing ${r.display} (git internals) is blocked.`);
        continue;
      }
      if (secretPathAnyCase(relPath ?? absPath ?? w, extraSecret)) {
        if (sub) push('deny', `Writing ${r.display} (secret/credential file) is blocked for agents.`);
        else push('ask', `Creating or changing ${r.display} (secret/credential file); confirm it.`, 'secret');
        continue;
      }
      if (relPath === null || relPath === undefined) {
        if (r.outside || (absPath && !isTempPath(absPath, r.display))) {
          if (sub && !isTempPath(absPath, r.display)) push('deny', `AI-EOS agents may only write inside the project (${r.display}).`);
        }
        continue;
      }
      if (matchAny(relPath, GOVERNANCE_FILES, opts({ anchored: true }))) {
        if (sub) push('deny', `${relPath} may be changed only by the main session.`);
        else if (relPath !== 'engineering/.ai-eos/tasks.json') push('ask', `Changing ${relPath} (governance/configuration); confirm it.`, 'governance');
        continue;
      }
      // Build outputs and scratch directories (dist/, coverage/, tmp/ …) belong to no task.
      if (!/^engineering\//i.test(relPath) && relPath.split('/').slice(0, -1).some((seg) => ARTIFACT_DIRS.has(seg))) continue;
      if (ctx.writeCheck) {
        const d = ctx.writeCheck(relPath);
        if (d?.decision === 'deny' || d?.decision === 'ask') push(d.decision, d.reason, d.category || d.tag || (d.decision === 'ask' ? 'off_plan' : null), { paths: [relPath], ...(d.plan_first ? { plan_first: true } : {}) });
      }
    }
    recordTarget();

    // Read-only agents may not mutate the project through tools either.
    if (actor.kind === 'aieos-readonly') {
      const { args: gargs } = gitParse(args);
      const mutating = (head === 'git' && /^(commit|checkout|switch|reset|restore|apply|am|merge|rebase|cherry-pick|revert|stash|push|pull|clean|tag|rm|mv|add|branch|init|clone|worktree)$/.test(gargs[0] || ''))
        || Boolean(dependencyChange(head, args)) || Boolean(migrationChange(head, args, body)) || head === 'patch'
        || (['npm', 'pnpm', 'yarn', 'bun'].includes(head) && /^(install|i|add|link|publish|version)$/.test(args[0] || ''))
        || args.some((x) => /^(--fix|--write|--update-snapshot|--updateSnapshot|--in-place|--snapshot-update)$/.test(x))
        || (SNAPSHOT_TOOLS.has(head) && args.includes('-u'))
        || (head === 'prettier' && args.some((x) => /^-w$/.test(x))) || (['black', 'gofmt', 'rustfmt', 'clang-format'].includes(head) && !args.some((x) => /^(--check|-l|--diff|--dry-run)$/.test(x)) && (head !== 'gofmt' || args.includes('-w')) && (head !== 'clang-format' || args.includes('-i')))
        || (head === 'ruff' && args[0] === 'format' && !args.includes('--check')) || (head === 'cargo' && args[0] === 'fmt' && !args.includes('--check'))
        || (head === 'dotnet' && args[0] === 'format' && !args.includes('--verify-no-changes'));
      if (mutating) push('deny', `${actor.agentType} is read-only: it may inspect and run read-only commands but not modify the project (${head}).`);
    }

    // Deployments and production changes (P3): gated by human release approval.
    const configuredDeploy = deployConfigured.some((c) => raw === c || raw.startsWith(`${c} `));
    const deploy = deployClass(head, args, raw) || (deployExtra.some((re) => re.test(raw)) ? 'project-defined deploy command' : null) || (configuredDeploy ? 'configured deploy command' : null);
    if (deploy) {
      const ddash = args.indexOf('--');
      const ownArgs = ddash === -1 ? args : args.slice(0, ddash);
      const selectors = envSelectorValues(ownArgs);
      // Only the script/target name selects an environment, never free-text arguments after it.
      const script = positional(verbArgs(ownArgs)).filter((x) => SCRIPT_DEPLOY.test(x)).join(' ');
      const vercelPreview = head === 'vercel' && !args.includes('--prod') && !args.includes('--production') && !/^(promote|rollback|alias|remove|rm)$/.test(args[0] || '');
      const envText = `${selectors.join(' ')} ${['npm', 'pnpm', 'yarn', 'bun', 'make', 'just', 'turbo', 'nx'].includes(head) ? script : ''}`;
      const nonProd = !PROD.test(envText) && (vercelPreview || NON_PROD.test(envText));
      if (ctx.releaseApproved) push('ask', `P3 ${deploy}: release approval is recorded; confirm this exact command.`, 'deploy');
      else if (nonProd) push('ask', `${deploy} targets a non-production environment; confirm it (production requires /ai-eos:decide approve release).`, 'deploy');
      else push('deny', `P3 ${deploy} requires an explicit human release approval (/ai-eos:decide approve release). Not performed.`);
    }

    if (head === 'git') {
      const r = gitRules(args, gctx, protectedBranches);
      if (r) {
        const extra = {};
        // Discards of literal in-project pathspecs carry them so autopilot can check ownership; anything uncertain carries none.
        if (r.pathspecs) {
          const rels = r.pathspecs.map((t) => literalInProject(t, cwd, ctx));
          if (rels.every((x) => x !== null)) extra.paths = [...new Set(rels)];
        }
        if (r.branches) extra.branches = r.branches;
        // Without a workspace a plain `git branch -d` was never asked about (git itself refuses unmerged branches).
        if (!(r.tag === 'git_branch_delete_merged' && !ctx.autoAllow)) push(r.decision, r.reason, r.tag || null, extra);
      }
      const { args: gargs } = gitParse(args);
      if (gargs[0] === 'rm' && !gargs.includes('--cached')) {
        const files = positional(gargs.slice(1)).filter((x) => x !== '--');
        removal('git rm deletes files; confirm it.', files.map((t) => resolveTarget(t, cwd, ctx).rel));
      }
      if (gargs[0] === 'worktree' && gargs[1] === 'remove') removal('Removing a worktree; confirm it.');
    }
    if (head === 'gh' && args[0] === 'repo' && args[1] === 'delete') push('deny', 'Deleting a repository.');
    if (head === 'gh' && args[0] === 'pr' && args[1] === 'merge') push('ask', 'Merging a pull request is outward-facing.', 'pr_merge');
    if (head === 'gh' && args[0] === 'secret') push('ask', 'Changing repository secrets.', 'secrets');

    const migration = migrationChange(head, args, DB_CLIENTS.has(head) ? body : (head === 'rails' || head === 'rake' ? raw : ''));
    if (migration) {
      const target = `${envSelectorValues(args).join(' ')} ${args.filter((x) => /(host|url|@|:\/\/)/i.test(x)).join(' ')} ${args.find((x) => /^-h$/.test(x)) ? args[args.indexOf('-h') + 1] : ''}`;
      if (PROD.test(target) || PROD.test(raw.replace(/["'][^"']*["']/g, ''))) push('deny', `P3 ${migration} against what looks like production. Not performed.`);
      else if (/\b(reset|drop|flush|clean|truncate|delete|revert|rollback|down|downgrade|undo)\b/i.test(migration)) push('ask', `P2 destructive database change (${migration}): confirm it.`, 'migration_destructive');
      else if (!planned('database schema/migration')) push('ask', `P2 database change (${migration}): confirm it.`, 'p2:migration');
      else markPlanned();
    }

    const allowed = allowList.some((re) => re.test(raw));
    if (!allowed) {
      const dep = dependencyChange(head, args);
      // A dependency change the approved plan covers (the task owns the manifest) runs without a
      // prompt; removals and system-wide package managers always ask.
      if (dep && (/\b(uninstall|remove|rm|un|r|del|purge|-R)$/.test(dep.split(' ')[1] || '') || dep.startsWith('system package') || !planned('dependency manifest/lockfile'))) {
        if (dep.startsWith('system package')) push('ask', `P2 dependency change (${dep}): confirm it.`, 'system_package');
        else {
          const info = dependencyInfo(head, args, dep);
          push('ask', `P2 dependency change (${dep}): confirm it.`, info.category, { packages: info.packages, ecosystem: info.ecosystem, manager: info.manager });
        }
      } else if (dep) markPlanned();
      if (['docker', 'podman'].includes(head) && ((/^(system|volume|image|container|network|builder)$/.test(args[0] || '') && /^(prune|rm)$/.test(args[1] || '')) || (/^(rm|rmi)$/.test(args[0] || '') && (args.includes('-f') || args.includes('--force'))))) {
        push('ask', `Removing ${head} resources.`, 'container_remove');
      }
      if (['kill', 'pkill', 'killall', 'taskkill', 'stop-process'].includes(head) && (args.includes('-9') || args.includes('/F') || args.includes('-KILL') || head !== 'kill')) {
        // pkill/killall of dev-runtime names (node, python, npm) with a plain signal and no sudo is routine cleanup.
        const names = positional(args);
        const harmlessKill = ['pkill', 'killall'].includes(head) && names.length > 0 && !/\bsudo\b/.test(rawAll)
          && !args.some((x, i) => /^-(9|KILL|SIGKILL)$/i.test(x) || (/^-s$/.test(x) && /^(9|KILL|SIGKILL)$/i.test(args[i + 1] || '')))
          && names.every((n) => /^(node|nodejs|python[0-9.]*|npm|npx)(\s|$)/.test(n));
        if (!harmlessKill) push('ask', 'Force-killing processes.', 'process_kill');
      }
      if (['systemctl', 'service', 'launchctl', 'sc'].includes(head) && /\b(stop|disable|restart|delete|unload|remove)\b/.test(args.join(' '))) push('ask', 'Changing system services.', 'system_service');
      if (head === 'crontab' && args.includes('-r')) push('ask', 'Removing the crontab.', 'crontab');
      // curl/nc/telnet to a loopback address without -e/-c and without piped or redirected input stay on the machine.
      const localOnly = (head === 'curl' || (['nc', 'ncat', 'netcat', 'telnet'].includes(head) && !args.some((x) => /^(-e|-c|--exec|--sh-exec|--lua-exec)$/.test(x)) && !seg.piped && !body && !seg.redirects.some((r) => /^\d*<$/.test(r.op))))
        && loopbackOnly(head, args);
      if (!localOnly && ((head === 'curl' && args.some((x) => /^(-T|--upload-file|-F|--form|--data-binary|-d|--data)$/.test(x)) && args.some((x) => x.startsWith('@') || /=@/.test(x) || /^-T$|^--upload-file$/.test(x))) ||
        ['scp', 'sftp'].includes(head) || (head === 'rsync' && positional(args).some((x) => /^[^/]*:/.test(x) && !/^[A-Za-z]:/.test(x))) ||
        ['nc', 'ncat', 'netcat', 'socat'].includes(head))) {
        push('ask', 'Uploads data to a remote host; repository contents must not leave the machine without authorization.', 'network_upload');
      }
      if (head === 'ssh' && positional(args).length > 1) push('ask', 'Running commands on a remote host; confirm it.', 'remote_exec');
      if (sensitive.some((re) => re.test(raw))) push('ask', 'Matches ai-eos.config.json guards.extra_sensitive_commands.', 'sensitive_command');
    }
  }

  settle();
  sink = results;
  const severityOf = (list) => list.reduce((acc, r) => (SEVERITY[r.decision] > SEVERITY[acc] ? r.decision : acc), null);
  if (SEVERITY[severityOf(variantResults)] > SEVERITY[severityOf(results)]) results.push(...variantResults);

  // What the guard could not understand counts unless another rule already denies, or already asks as unresolvable.
  // (The worst decision so far is kept as it grows: one pass over the results, not one per unknown.)
  let now = results.reduce((acc, r) => (SEVERITY[r.decision] > SEVERITY[acc] ? r.decision : acc), null);
  let unresolvedAtNow = results.some((r) => r.decision === now && r.tag === 'unresolvable');
  for (const u of unknowns) {
    if (SEVERITY[now] > SEVERITY[u.decision]) continue;
    if (now === u.decision && (now === 'deny' || unresolvedAtNow)) continue;
    results.push(u);
    if (SEVERITY[u.decision] > SEVERITY[now]) {
      now = u.decision;
      unresolvedAtNow = false;
    }
    if (u.tag === 'unresolvable') unresolvedAtNow = true;
  }
  const worst = results.reduce((acc, r) => (SEVERITY[r.decision] > SEVERITY[acc] ? r.decision : acc), null);
  const atWorst = results.filter((r) => r.decision === worst);
  const reasons = [...new Set(atWorst.map((r) => r.reason))];
  // Tags classify ask-level concerns (removal, p2, off_plan, replan, governance, script, other) so a
  // caller can decide which of them may be left to Claude Code's auto-mode classifier.
  // `categories`/`concerns` carry the fine-grained category of each ask (see ASK_CATEGORIES), with the
  // paths and packages the autopilot policy needs to place it inside or outside the envelope.
  const tags = [...new Set(atWorst.map((r) => coarseTag(r.tag)))];
  const concerns = atWorst.map((r) => ({ category: r.tag || 'other', reason: r.reason, paths: r.paths ?? null, ...(r.branches ? { branches: r.branches } : {}), ...(r.plan_first ? { plan_first: true } : {}), packages: r.packages ?? null, ecosystem: r.ecosystem ?? null, manager: r.manager ?? null }));
  const categories = [...new Set(concerns.map((c) => c.category))];
  if (!worst && aieosOnly) return { decision: 'allow', reasons: ['AI-EOS engine command'], claim, aieosOnly, tags: [], categories: [], concerns: [] };
  if (!worst) {
    if (ctx.autoAllow && removals.length) {
      const removalConcern = { category: 'removal', reason: [...new Set(removals)].join(' '), paths: removalPaths.includes(null) ? null : [...new Set(removalPaths)], packages: null, ecosystem: null, manager: null };
      return { decision: 'ask', reasons: [...new Set(removals)], claim, aieosOnly, removal: true, tags: ['removal'], categories: ['removal'], concerns: [removalConcern] };
    }
    // The hook allows only what a positive rule covers (allowMode): "listed" = registered check commands and read-only
    // inspection; "all" = every command without a concern; "engine" = the engine's own commands (handled above).
    let why = null;
    if (allowMode === 'all') why = 'no guard concerns (auto_allow)';
    else if (allowMode === 'listed' && registeredAll) why = 'registered check command (auto_allow: listed)';
    else if (allowMode === 'listed' && segListed.every(Boolean) && listedCount > 0) why = 'read-only inspection command (auto_allow: listed)';
    if (why) return { decision: 'allow', reasons: [why], claim, aieosOnly, tags: [], categories: [], concerns: [] };
  }
  return { decision: worst, reasons, claim, aieosOnly, tags: worst ? tags : [], categories: worst ? categories : [], concerns: worst ? concerns : [] };
}
