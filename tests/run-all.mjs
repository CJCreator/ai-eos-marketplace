// Run AI-EOS's own test suites with node:test. Usage: node tests/run-all.mjs [unit|hooks|structure|integration|install]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SUITES = ['unit', 'hooks', 'structure', 'integration', 'install'];
const selected = process.argv.slice(2).filter((a) => SUITES.includes(a));
const suites = selected.length ? selected : SUITES;

const files = suites.flatMap((suite) => {
  const dir = path.join(here, suite);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join(dir, f));
});

if (!files.length) {
  process.stderr.write(`No test files found for: ${suites.join(', ')}\n`);
  process.exit(1);
}

process.stdout.write(`AI-EOS self-tests: ${suites.join(', ')} (${files.length} files, node ${process.version}, ${process.platform})\n`);
const major = Number(process.versions.node.split('.')[0]);
const flags = major >= 20 ? ['--test', '--test-concurrency=1'] : ['--test'];
const result = spawnSync(process.execPath, [...flags, ...files], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
