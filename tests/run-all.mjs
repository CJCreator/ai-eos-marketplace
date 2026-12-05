// Run this repository's test suites with node:test.
// Usage: node tests/run-all.mjs [unit|hooks|structure|integration|install|swarm]
// The first five are AI-EOS's own suites; "swarm" is the Swarm Orchestrator plugin's suite (tests/swarm).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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

/**
 * Where the tests make their temp projects. Every engine write is fsynced and every project is a git repository, so
 * on a disk a large part of a run is spent waiting for the file system. On Linux the run gets its own directory on
 * the RAM disk (/dev/shm) when there is one; it is removed when the run ends. AIEOS_TEST_TMPDIR=<dir> picks another
 * base directory, AIEOS_TEST_TMPDIR=os keeps the OS temp dir.
 */
function runTmpDir() {
  const asked = process.env.AIEOS_TEST_TMPDIR;
  if (asked === 'os') return null;
  const base = asked || (process.platform === 'linux' ? '/dev/shm' : null);
  if (!base) return null;
  try {
    fs.accessSync(base, fs.constants.W_OK | fs.constants.X_OK);
    return fs.mkdtempSync(path.join(base, 'aieos-tests-'));
  } catch {
    return null; // no such directory, or not writable: the OS temp dir it is
  }
}

process.stdout.write(`AI-EOS self-tests: ${suites.join(', ')} (${files.length} files, node ${process.version}, ${process.platform})\n`);
// Test files run in parallel, one node process each. This is safe because every file builds its own
// fixtures with fs.mkdtemp under the OS temp dir (tests/helpers/env.mjs), servers listen on port 0, and
// HOME/CLAUDE_CONFIG_DIR overrides are per child process. Override with AIEOS_TEST_CONCURRENCY=1 to serialize.
const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const requested = Number(process.env.AIEOS_TEST_CONCURRENCY);
const concurrency = Number.isInteger(requested) && requested > 0 ? requested : Math.max(2, Math.min(cores, 8));
const tmp = runTmpDir();
process.stdout.write(`concurrency: ${concurrency} files at a time${tmp ? `; temp projects under ${tmp}` : ''}\n`);
const flags = ['--test', `--test-concurrency=${concurrency}`];
const env = tmp ? { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } : process.env;
const removeTmp = () => {
  if (!tmp) return;
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
};
const child = spawn(process.execPath, [...flags, ...files], { stdio: 'inherit', env });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    child.kill(sig);
    removeTmp();
    process.exit(1);
  });
}
child.on('error', (err) => {
  process.stderr.write(`Could not start the test runner: ${err.message}\n`);
  removeTmp();
  process.exitCode = 1;
});
child.on('close', (code) => {
  removeTmp();
  process.exitCode = code ?? 1;
});
