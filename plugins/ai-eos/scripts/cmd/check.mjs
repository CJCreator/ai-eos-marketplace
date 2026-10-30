import { buildCatalog, latestByCheck, listEvidence, recordVerdict, RECORDABLE, renderChecks } from '../lib/checks.mjs';
import { CATEGORIES } from '../lib/config.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { updateJson } from '../lib/io.mjs';
import { workspace } from '../lib/paths.mjs';
import { runCheckWithRecovery } from '../lib/recovery.mjs';
import { validateWith } from '../lib/schema.mjs';

const ID = /^CHK-[A-Z0-9][A-Z0-9-]{1,40}$/;

export async function run({ root, args, flags, out }) {
  const [sub = 'list', checkId] = args;

  if (sub === 'list') {
    const catalog = buildCatalog(root);
    const latest = latestByCheck(listEvidence(root));
    const rows = [...catalog.values()].map((c) => ({ ...c, latest: latest.get(c.check_id) || null }));
    out.print(
      rows.map((c) => `${c.check_id} [${c.category}${c.mandatory ? ', mandatory' : ''}] ${c.latest ? `${c.latest.verdict} ${c.latest.evidence_id}` : 'NOT RUN'} — ${c.command}`).join('\n') || 'No checks defined.',
      { checks: rows },
    );
    return 0;
  }

  if (sub === 'run') {
    if (!checkId) throw new UsageError('Usage: aieos check run <CHK-ID>');
    let result;
    try {
      result = runCheckWithRecovery(root, checkId);
    } catch (err) {
      if (err instanceof RuleError) throw err;
      throw new RuleError(err.message);
    }
    const { evidence: e, recovery } = result;
    const lines = [
      `${e.verdict === 'PASS' ? '✓' : '✗'} ${e.check_id} ${e.verdict} — ${e.actual_result}`,
      `  evidence: ${e.evidence_id} · log: ${e.log_path}`,
    ];
    if (e.verdict !== 'PASS' && e.failure_details) lines.push('  failure (tail):', ...e.failure_details.split('\n').slice(-15).map((l) => `    ${l}`));
    if (recovery) lines.push(`  recovery: ${recovery.id} attempt ${recovery.attempts.length}/${recovery.max_attempts} → ${recovery.status}`);
    out.print(lines.join('\n'), { evidence: e, recovery });
    return e.verdict === 'PASS' ? 0 : 1;
  }

  if (sub === 'record') {
    if (!checkId) throw new UsageError('Usage: aieos check record <CHK-ID> --verdict "SKIPPED|NOT APPLICABLE|BLOCKED" --reason <text> [--category <c>]');
    const verdict = String(flags.verdict || '').toUpperCase().replace(/_/g, ' ');
    if (!RECORDABLE.includes(verdict)) throw new UsageError(`--verdict must be one of: ${RECORDABLE.join(', ')}`);
    if (!ID.test(checkId)) throw new UsageError('Check IDs look like CHK-UNIT or CHK-NODE-LINT');
    if (flags.category && !CATEGORIES.includes(flags.category)) throw new UsageError(`--category must be one of ${CATEGORIES.join(', ')}`);
    try {
      const e = recordVerdict(root, checkId, verdict, flags.reason === true ? '' : flags.reason, { category: flags.category, name: flags.name });
      out.print(`Recorded ${e.check_id} ${e.verdict} (${e.evidence_id}): ${e.reason}`, { evidence: e });
      return 0;
    } catch (err) {
      throw new RuleError(err.message);
    }
  }

  if (sub === 'add') {
    // Adding checks only makes gates stricter, so it needs no approval; editing or removing
    // checks requires changing ai-eos.config.json by hand (a P2 change that prompts the human).
    const entry = {
      check_id: checkId,
      name: flags.name,
      command: flags.command,
      category: flags.category,
      mandatory: flags.mandatory === true || flags.mandatory === 'true',
    };
    if (flags.req) entry.requirement_ids = String(flags.req).split(',').map((s) => s.trim()).filter(Boolean);
    if (flags.timeout) entry.timeout_s = Number(flags.timeout);
    const errors = validateWith('config', { schema_version: 1, checks: [entry] });
    if (errors.length) throw new UsageError(`Invalid check: ${errors.join('; ')}\nUsage: aieos check add <CHK-ID> --name <n> --command <cmd> --category <c> [--mandatory] [--req REQ-001,REQ-002] [--timeout <s>]`);
    updateJson(workspace(root).config, { schema_version: 1 }, (config) => {
      config.checks = config.checks || [];
      if (config.checks.some((c) => c.check_id === entry.check_id)) {
        throw new RuleError(`${entry.check_id} already exists in ai-eos.config.json (edit the file to change it)`);
      }
      config.checks.push(entry);
    });
    renderChecks(root);
    out.print(`Added ${entry.check_id} (${entry.category}${entry.mandatory ? ', mandatory' : ''}): ${entry.command}`, { ok: true, check: entry });
    return 0;
  }
  throw new UsageError('Usage: aieos check list | run <CHK> | record <CHK> --verdict <V> --reason <R> | add <CHK> --name --command --category [--mandatory]');
}
