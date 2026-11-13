// Argument parsing and command dispatch for the aieos CLI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuleError, UsageError } from './errors.mjs';
import { hasWorkspace, resolveProjectRoot } from './paths.mjs';

const BOOLEAN_FLAGS = new Set([
  'json', 'submit', 'complete', 'dry-run', 'repair', 'undo', 'fail-on-findings', 'all', 'mandatory', 'force', 'help', 'if-stale', 'serial', 'review', 'stale', 'auto', 'local', 'write-files', 'tokens', 'waits', 'since-pass', 'apply-suggested', 'apply', 'all-features', 'baseline', 'sync', 'wait',
]);

// Flags that are boolean only for one command (elsewhere they take a value: `recovery open --check CHK`,
// `guard explain --write <path>`).
const COMMAND_BOOLEAN_FLAGS = { config: new Set(['check']), notify: new Set(['write']), review: new Set(['start', 'park']) };

// Every flag any command reads (grep `flags.` / `flags['...']` in scripts/cmd and scripts/lib), plus the global ones.
// TO REGISTER A NEW FLAG: add it to BOOLEAN_FLAGS (takes no value) or VALUE_FLAGS (takes a value) right here, nowhere else.
// An unknown flag is a usage error with a "did you mean" hint: a typo such as --verdit must not run silently without it.
// When a command starts reading a new flag, add it here (tests/unit/cli-flags.test.mjs scans the code for gaps).
export const VALUE_FLAGS = new Set([
  'add-deleted', 'add-files', 'agent', 'agent-type', 'args', 'base', 'blocks', 'category', 'check', 'command', 'correction', 'coverage-map', 'default', 'evidence', 'file', 'files',
  'flags', 'for', 'for-task', 'ids', 'includes', 'kind', 'last', 'line', 'max', 'model', 'name', 'note', 'options', 'paths', 'reason', 'recommendation', 'recommended',
  'req', 'reviewer', 'root', 'root-cause', 'scope', 'scoped-command', 'severity', 'since', 'slices', 'source', 'stage', 'step', 'summary', 'task', 'timeout', 'timeout-s',
  'test-glob', 'title', 'tool', 'type', 'verdict', 'version',
]);
export const KNOWN_FLAGS = new Set([...BOOLEAN_FLAGS, ...VALUE_FLAGS, ...Object.values(COMMAND_BOOLEAN_FLAGS).flatMap((s) => [...s])]);

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

export function suggestFlag(name) {
  let best = null;
  for (const known of KNOWN_FLAGS) {
    const d = editDistance(name, known);
    if (d <= Math.max(2, Math.floor(name.length / 3)) && (!best || d < best.d)) best = { known, d };
  }
  return best?.known ?? null;
}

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
    const name = eq === -1 ? body : body.slice(0, eq);
    if (!KNOWN_FLAGS.has(name)) {
      const hint = suggestFlag(name);
      throw new UsageError(`Unknown flag --${name}.${hint ? ` Did you mean --${hint}?` : ''} (aieos --help lists the commands and flags; put -- before a command that has its own flags)`);
    }
    if (eq !== -1) {
      flags[name] = body.slice(eq + 1);
    } else if (BOOLEAN_FLAGS.has(name) || scoped.has(name)) {
      flags[name] = true;
    } else if (i + 1 < argv.length) {
      if (argv[i + 1].startsWith('--') && argv[i + 1] !== '--') {
        throw new UsageError(`--${name} needs a value but is followed by ${argv[i + 1]}. Give it a value (use --${name}=<value> if the value itself starts with --).`);
      }
      flags[name] = argv[++i];
    } else {
      flags[name] = true;
    }
  }
  return { positional, flags };
}

export function pluginVersion() {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude-plugin', 'plugin.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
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
  doctor: '../cmd/doctor.mjs',
  migrate: '../cmd/migrate.mjs',
};

const NO_WORKSPACE_NEEDED = new Set(['init', 'detect', 'scan', 'config', 'guard', 'worktree', 'notify', 'doctor', 'migrate']);

export const HELP = `aieos <command> [args] [--root <dir>] [--json]

Workspace   init · doctor [--repair] [--json] (diagnose a workspace that will not load; --repair restores state.json from state.json.bak and removes stale lock/tmp files) · migrate [--dry-run] [--json] (upgrade older schema versions) · version | --version
            state get | state set <STATE> --reason <text> | state run [--stage <s> --step <text> --command <c> --args <a> --flags <json>] (the orchestrator's stage, reloaded after compaction) · archive [--force --reason <text>]
            config validate | config models [--scope <s>] [--kind <k>] [--review [--base <ref>]] | config settings-template | config install-settings [--local] [--auto] | config install-settings --check [--json] (read-only: are the permissions installed?)
Analysis    detect · trace · scan secrets [--fail-on-findings] · scan secrets --baseline (accept the current findings; the developer's call) · guard explain [--agent <a>] [--task <T>] -- <command...> | --write <path>
            events list [--last N] [--type t1,t2] [--since SEQ] · events tail (last 20)
            analyze shards [--max N] (one repository analyst per shard) · analyze merge [--kind survey|requirements] (fragments → markers) · analyze needs [--kind architecture] [--json] (is the architecture analyst needed? false only when architecture.md is current)
Planning    plan check [--submit] · plan merge (task-planner drafts → tasks.json, then plan check) · plan render · plan hash · plan amend <TASK> --add-files <glob,…> [--add-deleted <glob,…>] · tasks ready · tasks waves · tasks dispatch [--max N]
Execution   task packet|show|done <TASK> · task revert <TASK> [--dry-run] [--undo] · integrate accept <file> --reason <text> · task set <TASK> <STATE> --reason <text>
            tasks settle [--sync] [--wait [--timeout-s N]] [--dry-run] [--json] (REPORTED tasks are verified by a background batch that returns at once; --wait waits for it, --sync verifies inline; what is not eligible comes back as needs_attention)
            lock acquire|release <TASK> · lock release <TASK> [--reason <text>] · lock release --stale · lock list · lock sweep · lock reserve <ID> --agent <a> [--model <m>] [--scope <s>] | lock reserve --ids a,b --agent <a> · claim <TASK> · report validate <file> · report timing [--tokens] [--waits] · report prompts [--json] · integrate check
Quality     check list · check run <CHK> [--if-stale] · check run-many <CHK>... [--if-stale] [--serial] (per-check "serial": true runs alone) · check record <CHK> --verdict <V> --reason <text> [--category <c>]
            check baseline <CHK> (record the known failing tests of a FAIL; they open no recovery item, the check still FAILS and the gate still needs a PASS; asks the developer)
            check add <CHK> --name <n> --command <cmd> --category <c> [--mandatory] [--req REQ-001,…] [--timeout <s>] [--serial] [--paths a,b] [--scoped-command '<cmd> {files}'] [--test-glob a,b] [--coverage-map '<cmd> {files}']
            check affected [--task T | --files a,b | --since-pass] · check run <CHK> --files a,b (scoped run over those files)
            gate [--for release] [--complete]
            review pending [--kind <k>] [--stage <s>] [--slices <n>] [--json] · review mark <TASK...> [--reviewer REVIEW-NNN] [--kind <k>] [--reason <text>] · review status [--kind <k>] · review clock [--start | --park --reason <text>] [--json] (the verify_budget_minutes window of the final review and checks)
Recovery    recovery open --check <CHK> [--category <c>] [--note <text>] · recovery note <REC> --root-cause <t> --correction <t>
            recovery attempt <REC> · recovery list · finding add|resolve|list
            resume [--apply] [--force] (locks, reservations and IN_PROGRESS tasks left by a previous session that died; --apply frees them; a live lock of another session is kept unless --force)
Release     release prepare --version <v> · release status · release mark-deployed · release mark-validated
            approval status [plan|release]
Context     checkpoint · completion-report
Autopilot   autopilot propose [--json] · autopilot status · autopilot evaluate · autopilot replan --reason <text> · inbox [list] [--all] [--json] (decisions waiting for the developer)
            inbox park --kind question --category security|data_loss|scope_conflict|waiver --summary <text> [--options a,b] [--recommended a] [--req REQ-001,REQ-002] [--default <text>] [--blocks T1,T2]
Notify      notify detect [--write] [--json] (find desktop/webhook channels; --write adds them to notify.channels) · notify test [--json] (send one test notification)
Features    worktree new <name> [--base <ref>] (git worktree on ai-eos/<name> with its own workflow) · worktree list · worktree remove <name> [--force]
Human-only  typed by the developer in Claude Code (never available to the model or this CLI):
            /ai-eos:decide D-NNN <option> [D-NNN <option> …] · /ai-eos:decide approve autopilot|plan|release
            /ai-eos:decide accept F-NNN <reason> · /ai-eos:decide reopen REC-NNN <reason>
            /ai-eos:decide unblock RECOVERING|PLANNING|ANALYZING <reason> · /ai-eos:decide waive <category> <reason>`;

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
  // `aieos --version` (a bare flag, even with --json) must not be read as the value-taking --version of `release prepare`.
  if (argv.length && argv.every((a) => a === '--version' || a === '--json') && argv.includes('--version')) {
    process.stdout.write(argv.includes('--json') ? JSON.stringify({ version: pluginVersion() }) + '\n' : `aieos ${pluginVersion()}\n`);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  const { positional, flags } = parsed;
  const [command, ...args] = positional;
  const out = makeOut(Boolean(flags.json));
  if (command === 'version') {
    process.stdout.write(out.json ? JSON.stringify({ version: pluginVersion() }) + '\n' : `aieos ${pluginVersion()}\n`);
    return 0;
  }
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
