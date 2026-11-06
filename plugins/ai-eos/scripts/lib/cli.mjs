// Argument parsing and command dispatch for the aieos CLI.
import { RuleError, UsageError } from './errors.mjs';
import { hasWorkspace, resolveProjectRoot } from './paths.mjs';

const BOOLEAN_FLAGS = new Set([
  'json', 'submit', 'complete', 'dry-run', 'fail-on-findings', 'all', 'mandatory', 'force', 'help', 'if-stale', 'serial', 'review', 'stale', 'auto', 'local', 'write-files', 'tokens', 'since-pass', 'apply-suggested', 'apply', 'all-features',
]);

// Flags that are boolean only for one command (elsewhere they take a value: `recovery open --check CHK`,
// `guard explain --write <path>`).
const COMMAND_BOOLEAN_FLAGS = { config: new Set(['check']), notify: new Set(['write']), review: new Set(['start', 'park']), report: new Set(['waits']), scan: new Set(['baseline']), tasks: new Set(['sync', 'wait']) };

export function parseArgs(argv) {
  const command = argv.find((a) => Object.hasOwn(COMMAND_BOOLEAN_FLAGS, a));
  const scoped = command ? COMMAND_BOOLEAN_FLAGS[command] : new Set();
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      // Everything after `--` is positional (needed to pass a command with its own flags, e.g. guard explain).
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
    } else if (BOOLEAN_FLAGS.has(body) || scoped.has(body)) {
      flags[body] = true;
    } else if (i + 1 < argv.length) {
      flags[body] = argv[++i];
    } else {
      flags[body] = true;
    }
  }
  return { positional, flags };
}

// command -> module exporting run({ root, args, flags, out }) -> exit code
const COMMANDS = {
  init: '../cmd/init.mjs',
  state: '../cmd/state.mjs',
  config: '../cmd/config.mjs',
  detect: '../cmd/detect.mjs',
  plan: '../cmd/plan.mjs',
  tasks: '../cmd/tasks.mjs',
  task: '../cmd/task.mjs',
  lock: '../cmd/lock.mjs',
  claim: '../cmd/claim.mjs',
  report: '../cmd/report.mjs',
  integrate: '../cmd/integrate.mjs',
  check: '../cmd/check.mjs',
  gate: '../cmd/gate.mjs',
  recovery: '../cmd/recovery.mjs',
  finding: '../cmd/finding.mjs',
  trace: '../cmd/trace.mjs',
  scan: '../cmd/scan.mjs',
  approval: '../cmd/approval.mjs',
  release: '../cmd/release.mjs',
  checkpoint: '../cmd/checkpoint.mjs',
  'completion-report': '../cmd/completion.mjs',
  guard: '../cmd/guard.mjs',
  archive: '../cmd/archive.mjs',
  events: '../cmd/events.mjs',
  review: '../cmd/review.mjs',
  analyze: '../cmd/analyze.mjs',
  worktree: '../cmd/worktree.mjs',
  inbox: '../cmd/inbox.mjs',
  autopilot: '../cmd/autopilot.mjs',
  resume: '../cmd/resume.mjs',
  notify: '../cmd/notify.mjs',
};

const NO_WORKSPACE_NEEDED = new Set(['init', 'detect', 'scan', 'config', 'guard', 'worktree', 'notify']);

export const HELP = `aieos <command> [args] [--root <dir>] [--json]

Workspace   init · state get | state set <STATE> --reason <text> · state run --stage <s> --step <t> (run.json: where the orchestrator is) · archive [--force --reason <text>]
            config validate | config models [--review [--base <ref>]] | config settings-template | config install-settings [--local] [--auto] | config install-settings --check [--json] (read-only: are the permissions installed?)
Analysis    detect · trace · scan secrets [--baseline] [--fail-on-findings] · guard explain [--agent <a>] [--task <T>] -- <command...> | --write <path>
            events list [--last N] [--type t1,t2] [--since SEQ] · events tail (last 20)
            analyze shards [--max N] (one repository analyst per shard) · analyze merge [--kind survey|requirements] (fragments → markers) · analyze needs [--kind architecture] [--json] (is the architecture analyst needed? false only when architecture.md is current)
Planning    plan check [--submit] · plan merge (task-planner drafts → tasks.json, then plan check) · plan render · plan hash · plan amend <TASK> --add-files <glob,…> [--add-deleted <glob,…>] · tasks ready · tasks waves · tasks dispatch [--max N]
Execution   task packet|show|done <TASK> · task set <TASK> <STATE> --reason <text>
            tasks settle [--sync] [--wait [--timeout-s N]] [--dry-run] [--json] (REPORTED tasks are verified by a background batch; --sync runs them inline, --wait waits for the batch)
            lock acquire|release <TASK> · lock release --stale · lock list · claim <TASK> · report validate <file> · report timing [--tokens] [--waits] · report prompts [--json] · integrate check
Quality     check list · check baseline <CHK> (known failures of a failing check) · check run <CHK> [--if-stale] · check run <CHK> --for-task <TASK> (only the tests that cover the task's changes) · check run-many <CHK>... [--if-stale] [--serial] (per-check "serial": true runs alone) · check record <CHK> --verdict <V> --reason <text> [--category <c>]
            check add <CHK> --name <n> --command <cmd> --category <c> [--mandatory] [--req REQ-001,…] [--timeout <s>] [--serial] [--paths a,b] [--scoped-command '<cmd> {files}'] [--test-glob a,b] [--coverage-map '<cmd> {files}']
            check affected [--task T | --files a,b | --since-pass] · check run <CHK> --files a,b (scoped run over those files)
            gate [--for release] [--complete]
            review pending [--json] · review mark <TASK...> [--reviewer REVIEW-NNN] · review status · review clock [--start | --park --reason <text>] [--json] (the verify_budget_minutes window of the final review and checks)
Recovery    recovery open --check <CHK> [--category <c>] [--note <text>] · recovery note <REC> --root-cause <t> --correction <t>
            recovery attempt <REC> · recovery list · finding add|resolve|list
            resume [--apply [--force]] (locks, reservations and IN_PROGRESS tasks left by a previous session that died; --apply frees them; --force also frees a live lock of another session)
Release     release prepare --version <v> · release status · release mark-deployed · release mark-validated
            approval status [plan|release]
Context     checkpoint · completion-report
Autopilot   autopilot propose [--json] · autopilot status · inbox [list] [--all] [--json] (decisions waiting for the developer)
            inbox park --kind question --category security|data_loss|scope_conflict --summary <text> [--options a,b] [--recommended a] [--blocks T1,T2] [--req REQ-001,…]
Notify      notify detect [--write] [--json] (find desktop/webhook channels; --write adds them to notify.channels) · notify test [--json] (send one test notification)
Features    worktree new <name> [--base <ref>] (git worktree on ai-eos/<name> with its own workflow) · worktree list · worktree remove <name> [--force]
Human-only  typed by the developer in Claude Code (never available to the model or this CLI):
            /ai-eos:decide D-NNN <option> [D-NNN <option> …] · /ai-eos:decide approve autopilot|plan|release
            /ai-eos:decide accept F-NNN <reason> · /ai-eos:decide reopen REC-NNN <reason>
            /ai-eos:decide unblock RECOVERING|PLANNING|ANALYZING <reason>`;

export function makeOut(json) {
  return {
    json,
    print(text, data) {
      if (this.json) process.stdout.write(JSON.stringify(data ?? { message: text }, null, 2) + '\n');
      else if (text) process.stdout.write(text.endsWith('\n') ? text : text + '\n');
    },
  };
}

export async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...args] = positional;
  const out = makeOut(Boolean(flags.json));
  if (!command || command === 'help' || flags.help) {
    process.stdout.write(HELP + '\n');
    return 0;
  }
  // `tasks settle` (risk-tiered batch verification) is its own module; the other `tasks` subcommands stay in cmd/tasks.mjs.
  const modulePath = command === 'tasks' && args[0] === 'settle' ? '../cmd/settle.mjs' : COMMANDS[command];
  if (!modulePath) {
    process.stderr.write(`Unknown command "${command}".\n\n${HELP}\n`);
    return 2;
  }
  const root = resolveProjectRoot({ explicit: flags.root });
  if (!NO_WORKSPACE_NEEDED.has(command) && !hasWorkspace(root)) {
    process.stderr.write(`No AI-EOS workspace at ${root}. Run \`aieos init\` (or /ai-eos:setup) first.\n`);
    return 1;
  }
  try {
    const mod = await import(new URL(modulePath, import.meta.url));
    const code = await mod.run({ root, args, flags, out });
    return code ?? 0;
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    if (err instanceof RuleError) {
      if (out.json) {
        process.stdout.write(JSON.stringify({ ok: false, error: err.message, details: err.details ?? null }, null, 2) + '\n');
      } else {
        process.stderr.write(`✗ ${err.message}\n`);
        if (Array.isArray(err.details)) for (const d of err.details) process.stderr.write(`  - ${d}\n`);
      }
      return 1;
    }
    process.stderr.write(`aieos ${command} failed: ${err.stack || err.message}\n`);
    return 2;
  }
}
