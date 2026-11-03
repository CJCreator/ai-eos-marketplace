// Guard policy, git: global-option parsing and the git rules (push, discard, history, config, secrets).
// Part of lib/policy.mjs (split in 1.9.0; pure move).
import { isSecretPath } from './paths.mjs';
import { hasShortFlag, positional } from './args.mjs';

export function gitParse(args) {
  const out = [];
  const config = [];
  let cwdShift = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (out.length === 0) {
      if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') { if (a !== '--namespace') cwdShift = true; i++; continue; }
      if (a === '-c') { config.push(args[i + 1] || ''); i++; continue; }
      if (a.startsWith('-')) continue;
    }
    out.push(a);
  }
  return { args: out, config, cwdShift };
}

/** A pathspec that names exactly one literal path (no glob, magic, option or whole-tree form). */
const literalPathspec = (p) => Boolean(p) && !/[*?[\]{}\\]/.test(p) && !p.startsWith('-') && !p.startsWith(':') && !p.startsWith('~') && !/\$|`/.test(p) && !/^\.\/?$/.test(p) && p !== '/';

/**
 * Literal pathspecs of a discard command (`restore`, `checkout -- paths`), or null when any part of the
 * command cannot be parsed with certainty (globs, `.`, pathspec files, -C/--git-dir, interactive mode).
 */
function discardPathspecs(sub, rest, cwdShift) {
  if (cwdShift) return null;
  let specs;
  if (sub === 'restore') {
    const words = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--') { words.push(...rest.slice(i + 1)); break; }
      if (a === '-s' || a === '--source') { i++; continue; }
      if (a.startsWith('--pathspec') || a === '--patch' || a === '-p') return null;
      if (a.startsWith('-')) continue;
      words.push(a);
    }
    specs = words;
  } else {
    const dd = rest.indexOf('--');
    if (dd === -1) return null;
    if (rest.some((x) => x.startsWith('--pathspec') || x === '-p' || x === '--patch')) return null;
    specs = rest.slice(dd + 1);
  }
  return specs.length && specs.every(literalPathspec) ? specs : null;
}

// Short commit options that take no value; a cluster of these (`-an`) can carry `n` (--no-verify).
const COMMIT_FLAGS = 'aeinopqsuvz';

export function gitRules(rawArgs, ctx, protectedBranches) {
  const { args, config, cwdShift } = gitParse(rawArgs);
  if (config.some((c) => /^core\.hookspath=/i.test(c))) return { decision: 'deny', reason: 'Overriding core.hooksPath can bypass repository safeguards.' };
  const sub = args[0] || '';
  const rest = args.slice(1);
  const isProtected = (name) => {
    const n = String(name).replace(/^\+/, '').replace(/^.*:/, '').replace(/^refs\/heads\//, '');
    if (n === 'HEAD' || n === '@') {
      const current = ctx.currentBranch?.();
      return current ? isProtected(current) : true;
    }
    return protectedBranches.some((b) => (b.endsWith('/*') ? n.startsWith(b.slice(0, -1)) : n === b));
  };
  if (sub === 'push') {
    if (rest.includes('--dry-run') || hasShortFlag(rest, 'n')) return null;
    const force = rest.some((x) => x === '--force' || x === '--force-with-lease' || x.startsWith('--force-with-lease=') || x === '--mirror') || hasShortFlag(rest, 'f') || rest.some((x) => x.startsWith('+'));
    const del = rest.includes('--delete') || hasShortFlag(rest, 'd') || rest.some((x) => /^:/.test(x));
    const refs = positional(rest).slice(1);
    const touchesProtected = refs.length ? refs.some(isProtected) : isProtected('HEAD');
    if ((force || del) && touchesProtected) {
      return { decision: 'deny', reason: `Force-push/delete of a protected branch (${protectedBranches.join(', ')}) is never performed by AI-EOS.` };
    }
    return { decision: 'ask', tag: 'git_push', reason: `git push is outward-facing${force ? ' (force)' : ''}${del ? ' (delete)' : ''}; confirm it.` };
  }
  if (sub === 'add' && positional(rest).some((p) => isSecretPath(p, ctx.extraSecret))) return { decision: 'deny', reason: 'Staging a secret/credential file for commit is blocked.' };
  if (sub === 'show' && rest.some((x) => /:/.test(x) && isSecretPath(x.slice(x.indexOf(':') + 1), ctx.extraSecret))) return { decision: 'deny', reason: 'Showing a secret file from history would expose it.' };
  if ((sub === 'diff' || sub === 'log' || sub === 'blame') && positional(rest).some((p) => isSecretPath(p, ctx.extraSecret))) return { decision: 'deny', reason: 'Showing secret file contents.' };
  if (sub === 'reset' && rest.includes('--hard')) return { decision: 'ask', tag: 'git_discard', reason: 'git reset --hard discards local changes.' };
  if (sub === 'clean' && !rest.includes('-n') && !rest.includes('--dry-run') && rest.some((x) => /^-[a-zA-Z]*f/.test(x) || x === '--force')) return { decision: 'ask', tag: 'git_discard', reason: 'git clean -f deletes untracked files.' };
  if (sub === 'checkout' && (rest.includes('--') || rest.includes('.') || rest.includes('-f') || rest.includes('--force'))) return { decision: 'ask', tag: 'git_discard', reason: 'git checkout of paths discards working-tree changes.', pathspecs: discardPathspecs('checkout', rest, cwdShift) };
  if (sub === 'restore' && !rest.includes('--staged')) return { decision: 'ask', tag: 'git_discard', reason: 'git restore discards working-tree changes.', pathspecs: discardPathspecs('restore', rest, cwdShift) };
  if (sub === 'branch') {
    const del = rest.includes('--delete') || hasShortFlag(rest, 'd');
    const force = hasShortFlag(rest, 'D') || (del && (rest.includes('--force') || hasShortFlag(rest, 'f')));
    if (force) return { decision: 'ask', tag: 'git_branch_delete', reason: 'Force-deleting a branch.' };
    if (del) {
      // `git branch -d` refuses an unmerged branch, so a plain delete of an unprotected, non-current local
      // branch loses nothing; anything else (remote-tracking, patterns, protected, current, unknown) stays a plain ask.
      const names = positional(rest.filter((x) => x !== '--'));
      const current = ctx.currentBranch?.();
      const plain = Boolean(current) && names.length > 0 && !hasShortFlag(rest, 'r') && !rest.includes('--remotes') &&
        names.every((n) => !/[*?[\]:^~@]/.test(n) && !n.startsWith('refs/') && n !== current && !isProtected(n));
      if (plain) return { decision: 'ask', tag: 'git_branch_delete_merged', reason: `Deleting merged branch ${names.join(', ')}.`, branches: names };
      return { decision: 'ask', tag: 'git_branch_delete', reason: 'Deleting a branch.' };
    }
  }
  if (sub === 'stash' && /^(drop|clear)$/.test(rest[0] || '')) return { decision: 'ask', tag: 'git_discard', reason: 'Dropping stashed changes.' };
  if (/^(rebase|filter-branch|filter-repo|update-ref|replace)$/.test(sub)) return { decision: 'ask', tag: 'git_history', reason: `git ${sub} rewrites history/refs.` };
  if (sub === 'reflog' && /^(expire|delete)$/.test(rest[0] || '')) return { decision: 'ask', tag: 'git_history', reason: 'Expiring the reflog removes recovery points.' };
  if (sub === 'gc' && rest.some((x) => x.startsWith('--prune'))) return { decision: 'ask', tag: 'git_history', reason: 'git gc --prune removes unreachable objects.' };
  if (sub === 'config' && rest.some((x) => /^core\.hookspath$/i.test(x))) return { decision: 'deny', reason: 'Changing core.hooksPath can bypass repository safeguards.' };
  if (sub === 'config' && rest.includes('--global')) return { decision: 'ask', tag: 'git_config', reason: 'Changing global git configuration.' };
  if (sub === 'commit' && (rest.includes('--no-verify') || hasShortFlag(rest, 'n', COMMIT_FLAGS))) return { decision: 'ask', tag: 'git_no_verify', reason: 'git commit --no-verify skips repository hooks.' };
  if (sub === 'tag' && (rest.includes('-d') || rest.includes('--delete'))) return { decision: 'ask', tag: 'git_tag_delete', reason: 'Deleting a tag.' };
  if (sub === 'remote' && /^(add|set-url|remove|rm)$/.test(rest[0] || '')) return { decision: 'ask', tag: 'git_remote', reason: 'Changing git remotes.' };
  if (sub === 'credential' && /^(fill|approve)$/.test(rest[0] || '')) return { decision: 'deny', reason: 'Reading git credentials would expose secrets.' };
  if (sub === 'config' && rest.some((x) => /^--get/.test(x)) && rest.some((x) => /(token|password|secret)/i.test(x))) return { decision: 'deny', reason: 'Reading credential values from git config.' };
  return null;
}
