// Guard policy, shared word helpers for command classification (flags, positionals, verb arguments).
// Part of lib/policy.mjs (split in 1.9.0; pure move). A leaf module.

export const isFlag = (w) => /^--?[A-Za-z]/.test(w);
export const positional = (args) => args.filter((a) => !isFlag(a));
// Short options that consume a value (`git commit -m msg`, `-C dir`, `-c k=v`, `-F file`, `-S key`).
const VALUE_SHORT = 'mFCcS';
/**
 * Does a short-option cluster contain `letter`? Scans each `-abc` word left to right and stops at the
 * first value-taking option (m, F, C, c, S): what follows it in the word is its value, and when it ends
 * the word the next word is its value and is skipped. Words after `--` are never options.
 * `only` (optional) limits a cluster to those letters: any other letter ends the scan of that cluster.
 */
export function hasShortFlag(args, letter, only = null) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--') return false;
    if (!a.startsWith('-') || a.startsWith('--') || a.length < 2) continue;
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (c === letter) return true;
      if (VALUE_SHORT.includes(c)) {
        if (j === a.length - 1) i++;
        break;
      }
      if (only && !only.includes(c)) break;
    }
  }
  return false;
}

/** Strip global options that precede the verb (`terraform -chdir=x apply`, `npm --prefix x run deploy`). */
export function verbArgs(args) {
  const valueOpts = /^(-C|--cwd|--prefix|--dir|--filter|-F|--workspace|-w|--project|-p|--profile|--region|--context|--kube-context|--namespace|-n|--config|-c|--chdir|--app|-a|--stage|-s)$/;
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (out.length === 0 && valueOpts.test(a)) {
      i++;
      continue;
    }
    if (out.length === 0 && a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}
