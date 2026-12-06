// Run this repository's test suites with node:test.
// Usage: node tests/run-all.mjs [unit|hooks|structure|integration|install|swarm]
// The first five are AI-EOS's own suites; "swarm" is the Swarm Orchestrator plugin's suite (tests/swarm).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from 'node:test';
import { spec, tap } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SUITES = ['unit', 'hooks', 'structure', 'integration', 'install', 'swarm'];
const selected = process.argv.slice(2).filter((a) => SUITES.includes(a));
const suites = selected.length ? selected : SUITES;

// Files that mostly wait (a worker's debounce, a lock timeout, the official validator) rather than compute. They start
// first, so their waiting overlaps the rest of the run instead of being its tail. The order changes nothing else.
// (`node --test <files>` sorts its files by name, so the files are handed to node:test's run() in this order instead.)
const SLOW_FIRST = ['unit/settle-async.test.mjs', 'swarm/ledger-rules.test.mjs', 'structure/structure.test.mjs', 'unit/settle.test.mjs'];
const rank = (file) => {
  const i = SLOW_FIRST.indexOf(path.relative(here, file).split(path.sep).join('/'));
  return i === -1 ? SLOW_FIRST.length : i;
};

const files = suites.flatMap((suite) => {
  const dir = path.join(here, suite);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join(dir, f));
}).map((file, i) => ({ file, i })).sort((a, b) => rank(a.file) - rank(b.file) || a.i - b.i).map((x) => x.file);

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
// One and a half files per core: a test file spends much of its time waiting for its own child processes (version
// control, check commands, background workers), so one file per core leaves cores idle. Not on Windows, where starting
// a process is expensive: there the extra files overload the machine (the 16-process lock stress test then waits past
// its lock timeout), so it stays at one file per core, as before.
const perCore = process.platform === 'win32' ? 1 : 1.5;
const concurrency = Number.isInteger(requested) && requested > 0 ? requested : Math.max(2, Math.min(Math.ceil(cores * perCore), 12));
const tmp = runTmpDir();
process.stdout.write(`concurrency: ${concurrency} files at a time${tmp ? `; temp projects under ${tmp}` : ''}\n`);
if (tmp) Object.assign(process.env, { TMPDIR: tmp, TMP: tmp, TEMP: tmp }); // inherited by every test file's process
const removeTmp = () => {
  if (!tmp) return;
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
};
process.on('exit', removeTmp);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(1));

// One node process per file, as `node --test` does; the same reporters it picks by default (spec on a terminal, else TAP).
const stream = run({ files, concurrency });
// A failing `todo` test (a recorded counterexample) is reported as test:fail too, but must not fail the run.
stream.on('test:fail', (e) => { if (e?.todo === undefined || e.todo === false) process.exitCode = 1; });
stream.compose(process.stdout.isTTY ? spec : tap).pipe(process.stdout);
