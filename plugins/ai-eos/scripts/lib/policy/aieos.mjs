// Guard policy, aieos: detection of the plugin's own engine invocations and the subcommand
// classification tables. SUBAGENT_AIEOS lists what any actor may run (read-only or the per-task
// claim); ORCHESTRATOR_AIEOS what the main session may auto-run. A new aieos subcommand gets its
// line here. Part of lib/policy.mjs (split in 1.9.0; pure move).
import { toPosix } from '../paths.mjs';
import { NOCASE } from './paths.mjs';

// Read-only filters that may follow an engine command in a pipe without losing its auto-allow.
export const PIPE_FILTERS = new Set(['head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'sort', 'uniq', 'jq', 'cut', 'tr', 'column', 'select-object', 'select-string', 'sls', 'format-table', 'ft', 'out-string']);

/** Loose detection (used to deny): any invocation that mentions the aieos CLI. */
export function looseAieosArgs(words) {
  const idx = words.findIndex((w) => /(^|[\\/])aieos(\.mjs)?$/i.test(w));
  if (idx === -1) return null;
  return cliPositionals(words.slice(idx + 1));
}

/** Positional arguments the CLI would see (global flags --json/--root X removed). */
export function cliPositionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--root') {
      i++;
      continue;
    }
    if (a.startsWith('--')) continue;
    out.push(a);
  }
  return out;
}

/**
 * Strict detection (used to auto-allow): exactly `node <this plugin's aieos.mjs> …` with no node
 * flags, no environment/wrapper prefix and no redirects.
 */
export function strictAieosArgs(seg, aieosPath) {
  if (!aieosPath || seg.wrapped || seg.redirects.length || seg.heredocs?.length || seg.herestring) return null;
  const [node, script, ...rest] = seg.words;
  // Only the bare `node` from PATH: a binary at ./x/node would also be named node.
  if (!node || !script || !/^node(\.exe)?$/i.test(node)) return null;
  const want = toPosix(aieosPath);
  const got = toPosix(script);
  if (NOCASE ? want.toLowerCase() !== got.toLowerCase() : want !== got) return null;
  if (rest.some((r) => /\$\(|`|\$\{?[A-Za-z_]/.test(r))) return null;
  return rest;
}

// Subcommands any actor may run (read-only, or the per-task claim).
export const SUBAGENT_AIEOS = (p, args) => {
  const [a, b] = p;
  if (['claim', 'detect', 'trace', 'help', 'version'].includes(a) || a === undefined) return true;
  // `scan secrets` only reads; `--baseline` writes the list of accepted findings, which is the developer's decision.
  if (a === 'scan') return !args.some((x) => x === '--baseline' || String(x).startsWith('--baseline='));
  // Read-only: `doctor` without --repair, `migrate --dry-run`.
  if (a === 'doctor') return !args.some((x) => x === '--repair' || String(x).startsWith('--repair='));
  if (a === 'migrate') return args.includes('--dry-run');
  if (a === 'gate') return !args.includes('--complete');
  if (a === 'resume') return !args.some((x) => x === '--apply' || String(x).startsWith('--apply='));
  if (a === 'plan') return ['check', 'hash'].includes(b) && !args.includes('--submit');
  // 1.9.1: `install-settings --check` and `notify detect` (without --write) only read; writing the settings file stays a governance ask.
  if (a === 'config' && b === 'install-settings') return args.includes('--check');
  if (a === 'notify') return b === 'detect' && !args.includes('--write');
  const ro = { events: ['list', 'tail'], analyze: ['shards', 'needs'], state: ['get'], tasks: ['ready', 'waves'], task: ['packet', 'show'], lock: ['list'], check: ['list', 'affected'], worktree: ['list'], recovery: ['list'], finding: ['list'], report: ['validate', 'timing', 'prompts'], inbox: ['list'], autopilot: ['status', 'evaluate'], approval: ['status'], release: ['status'], review: ['pending', 'status'], config: ['validate', 'models', 'settings-template'], guard: ['explain'] };
  return Boolean(ro[a]?.includes(b ?? ro[a][0]));
};
// Engine subcommands the orchestrator may auto-run (the engine itself enforces their rules).
export const ORCHESTRATOR_AIEOS = (p) => {
  const [a, b] = p;
  if (['init', 'checkpoint', 'completion-report', 'archive', 'resume'].includes(a)) return true;
  // `integrate accept` is the developer's decision (it waives a file the gate would block): not listed, so the main session
  // is never auto-allowed to run it (policy/commands.mjs asks) and subagents are denied.
  const ops = {
    // `tasks settle` runs the checks of low-risk REPORTED tasks and marks them done: main session only (SUBAGENT_AIEOS
    // does not list it, so subagents are denied). It runs only checks whose command the guard finds clean (lib/settle.mjs
    // asks the same guard `check run` goes through); `lock reserve --ids A,B --agent T` is the same `lock reserve`.
    analyze: ['shards', 'merge', 'needs'], state: ['set', 'run'], plan: ['check', 'render', 'hash', 'merge'], task: ['done', 'set'], tasks: ['dispatch', 'settle'], lock: ['acquire', 'release', 'reserve', 'sweep'], check: ['record', 'add'], worktree: ['new'],
    recovery: ['open', 'note', 'attempt'], finding: ['add', 'resolve'], release: ['prepare', 'mark-deployed', 'mark-validated'], gate: [undefined], integrate: [undefined, 'check'], review: ['mark', 'clock'],
    autopilot: ['propose', 'replan'], inbox: ['park'], notify: ['detect', 'test'],
  };
  return a === 'gate' || Boolean(ops[a]?.includes(b));
};
