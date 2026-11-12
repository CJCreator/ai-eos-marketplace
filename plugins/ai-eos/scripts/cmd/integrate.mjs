import { UsageError } from '../lib/errors.mjs';
import { acceptFiles, evaluateIntegration, orchestratorEditsMode } from '../lib/integration.mjs';
import { table, writeSection } from '../lib/markers.mjs';
import { workspace } from '../lib/paths.mjs';

const USAGE = 'Usage: aieos integrate check | aieos integrate accept <file>... --reason <text>';

export async function run({ root, args, flags, out }) {
  const [sub = 'check', ...rest] = args;
  if (sub === 'accept') return accept({ root, files: rest, flags, out });
  if (sub !== 'check') throw new UsageError(USAGE);
  const result = evaluateIntegration(root);
  const { violations, conflicts, unreported, generated, orchestrator_edits: orchestratorEdits, phantom, accepted } = result;
  const failOnMain = orchestratorEditsMode(root) === 'fail';
  const ok = result.ok;
  const rows = [
    ...violations.map((v) => ['ownership violation', v]),
    ...conflicts.map((c) => ['concurrent edit', c]),
    ...unreported.map((f) => ['changed but in no report or hook record', f]),
    ...orchestratorEdits.map((f) => [failOnMain ? 'orchestrator edit (not in any report)' : 'orchestrator edit (review)', f]),
    ...generated.map((f) => ['generated file (attributed to its manifest)', f]),
    ...accepted.map((f) => ['accepted by the developer', f]),
    ...phantom.map((f) => ['reported but unchanged (or committed)', f]),
  ];
  const verdict = !result.applicable ? 'not checked' : ok ? 'no ownership violations, conflicts or unaccounted changes' : 'ISSUES FOUND';
  writeSection(
    workspace(root).md('review-report.md'),
    'integration',
    `Checked ${new Date().toISOString()}: **${verdict}**\n\n${rows.length ? table(['Kind', 'Detail'], rows) : '_Nothing to report._'}${result.applicable ? '' : `\n\n_${result.reason}._`}`,
  );
  out.print(
    [`Integration check: ${result.applicable ? (ok ? 'OK' : 'ISSUES FOUND') : `not checked (${result.reason})`}`, ...rows.map(([k, d]) => `  ${k}: ${d}`),
      ...(unreported.length ? ['  The completion gate stays blocked until these are reported, or the developer accepts each: aieos integrate accept <file> --reason <text>'] : [])].join('\n'),
    { ok, applicable: result.applicable, violations, conflicts, orchestrator_edits: orchestratorEdits, unreported, generated, accepted, phantom },
  );
  return ok ? 0 : 1;
}

function accept({ root, files, flags, out }) {
  const reason = flags.reason === true ? '' : String(flags.reason ?? '').trim();
  if (!files.length || !reason) throw new UsageError('Usage: aieos integrate accept <file>... --reason <text> (a developer decision: say why these changes need no report)');
  const accepted = acceptFiles(root, files, { reason });
  out.print(
    `Accepted ${accepted.length} changed file(s) for the integration gate: ${accepted.join(', ')}\nThe acceptance is void if a file's content changes again.`,
    { ok: true, accepted, reason },
  );
  return 0;
}
