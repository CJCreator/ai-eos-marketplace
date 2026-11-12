// `aieos migrate [--dry-run] [--json]`: upgrade the workspace's versioned files to this plugin's schema versions.
import { migrateWorkspace } from '../lib/migrate.mjs';
import { RuleError } from '../lib/errors.mjs';

function describe(f) {
  if (f.status === 'absent') return `- ${f.file}: not present`;
  if (f.status === 'current') return `- ${f.file}: schema version ${f.from} (current)`;
  if (f.status === 'error') return `- ${f.file}: ERROR ${f.error}`;
  const verb = f.status === 'migrated' ? 'migrated' : 'would migrate';
  return `- ${f.file}: ${verb} ${f.from} -> ${f.to}\n${f.steps.map((s) => `    ${s.from} -> ${s.to}: ${s.describe}`).join('\n')}`;
}

export async function run({ root, flags, out }) {
  const result = migrateWorkspace(root, { dryRun: Boolean(flags['dry-run']) });
  if (!result.ok) {
    throw new RuleError('Migration refused; nothing was changed', result.files.filter((f) => f.status === 'error').map((f) => `${f.file}: ${f.error}`));
  }
  const ig = result.gitignore;
  const pending = result.files.some((f) => f.status === 'migrate' || f.status === 'migrated') || Boolean(ig?.missing.length);
  const igLine = ig?.missing.length ? [`- ${ig.file}: ${result.dryRun ? 'would add' : 'added'} ${ig.missing.join(', ')}`] : [];
  const lines = [
    result.dryRun ? 'Migration plan (dry run, nothing written):' : (pending ? 'Migration done:' : 'Nothing to migrate.'),
    ...result.files.map(describe),
    ...igLine,
    ...(result.backup ? [`Originals saved in ${result.backup}/`] : []),
    ...result.warnings.map((w) => `! ${w}`),
  ];
  out.print(lines.join('\n'), result);
  return 0;
}
