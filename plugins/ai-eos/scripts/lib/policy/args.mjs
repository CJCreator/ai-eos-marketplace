// Guard policy, shared word helpers for command classification (flags, positionals, verb arguments).
// Part of lib/policy.mjs (split in 1.9.0; pure move). A leaf module.

export const isFlag = (w) => /^--?[A-Za-z]/.test(w);
export const positional = (args) => args.filter((a) => !isFlag(a));
export const hasShortFlag = (args, letter) => args.some((a) => a.startsWith('-') && !a.startsWith('--') && a.slice(1).includes(letter));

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
