// Run this repository's test suites with node:test.
// Usage: node tests/run-all.mjs [unit|hooks|structure|integration|install|swarm]
// The first five are AI-EOS's own suites; "swarm" is the Swarm Orchestrator plugin's suite (tests/swarm).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SUITES = ['unit', 'hooks', 'structure', 'integration', 'install', 'swarm'];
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
// Test files run in parallel, one node process each. This is safe because every file builds its own
// fixtures with fs.mkdtemp under the OS temp dir (tests/helpers/env.mjs), servers listen on port 0, and
// HOME/CLAUDE_CONFIG_DIR overrides are per child process. Override with AIEOS_TEST_CONCURRENCY=1 to serialize.
const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const requested = Number(process.env.AIEOS_TEST_CONCURRENCY);
const concurrency = Number.isInteger(requested) && requested > 0 ? requested : Math.max(2, Math.min(cores, 8));
process.stdout.write(`concurrency: ${concurrency} files at a time\n`);
const flags = ['--test', `--test-concurrency=${concurrency}`];
const result = spawnSync(process.execPath, [...flags, ...files], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
