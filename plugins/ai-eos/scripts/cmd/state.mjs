import { RuleError, UsageError } from '../lib/errors.mjs';
import { loadState, setWorkflowState, WORKFLOW_STATES } from '../lib/state.mjs';
import { buildStatus, renderStatus, writeStatusSection } from '../lib/status.mjs';
import { readRunState, writeRunState } from '../lib/runstate.mjs';

const RUN_USAGE = 'Usage: aieos state run --stage <name> --step <text> [--command <c>] [--args "<a>"] [--flags <json>]  |  aieos state run [--json]';

/** `state run`: record (or with no --stage, print) the orchestrator's run state, which survives compaction. */
function runSubcommand({ root, flags, out }) {
  if (!flags.stage) {
    const run = readRunState(root);
    const text = run
      ? `Run: ${[run.command ? `/ai-eos:${run.command}` : null, run.args || null].filter(Boolean).join(' ') || '(no command)'}, stage ${run.stage ?? '-'}, step ${run.step ?? '-'}`
      : 'No run state recorded.';
    out.print(text, run ?? { run: null });
    return 0;
  }
  if (flags.stage === true || flags.step === true) throw new UsageError(RUN_USAGE);
  const patch = { stage: String(flags.stage), step: flags.step === undefined ? undefined : String(flags.step) };
  if (flags.command !== undefined) {
    if (flags.command === true) throw new UsageError(RUN_USAGE);
    patch.command = String(flags.command);
  }
  if (flags.args !== undefined) {
    if (flags.args === true) throw new UsageError(RUN_USAGE);
    patch.args = String(flags.args);
  }
  if (flags.flags !== undefined) {
    if (flags.flags === true) throw new UsageError(RUN_USAGE);
    let parsed;
    try { parsed = JSON.parse(String(flags.flags)); } catch { throw new UsageError(`--flags must be a JSON object. ${RUN_USAGE}`); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new UsageError(`--flags must be a JSON object. ${RUN_USAGE}`);
    patch.flags = parsed;
  }
  const next = writeRunState(root, patch);
  out.print(`Run state: stage ${next.stage}${next.step ? `, step ${next.step}` : ''}`, next);
  return 0;
}

export async function run({ root, args, flags, out }) {
  const [sub = 'get', target] = args;
  if (sub === 'run') return runSubcommand({ root, flags, out });
  if (sub === 'get') {
    const status = buildStatus(root);
    writeStatusSection(root, status);
    out.print(renderStatus(status), status);
    return 0;
  }
  if (sub === 'set') {
    if (!target || !WORKFLOW_STATES.includes(target)) {
      throw new UsageError(`Usage: aieos state set <${WORKFLOW_STATES.join('|')}> --reason <text>`);
    }
    if (!flags.reason || flags.reason === true) throw new UsageError('--reason <text> is required');
    const before = loadState(root).state;
    try {
      setWorkflowState(root, target, { actor: 'orchestrator', reason: String(flags.reason) });
    } catch (err) {
      throw new RuleError(err.message);
    }
    out.print(`Workflow state: ${before} -> ${target}`, { ok: true, from: before, to: target });
    return 0;
  }
  throw new UsageError('Usage: aieos state get | aieos state set <STATE> --reason <text>');
}
