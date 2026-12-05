// The in-process engine runner behind tests/helpers/env.mjs: a worker thread that keeps the engine's modules loaded
// and runs `aieos <args>` (lib/cli.mjs main) or one hook script per request, instead of a new node process each time.
// The test's thread blocks on Atomics.wait until the reply is posted, so `aieos()` and `hook()` stay synchronous.
// What a call sees is made to match a child process: its own cwd, env, stdin, stdout/stderr capture and exit code,
// and the reply is posted only when the call left nothing running (a child process exits no earlier either).
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { workerData } from 'node:worker_threads';

const { port, signal, aieosPath, cliPath } = workerData;
const flag = new Int32Array(signal);
const realCwd = process.cwd.bind(process);
const startEnv = { ...process.env };
let out = '';
let err = '';
let crashed = null;
let seq = 0;

const capture = (sink) => function write(chunk, encoding, cb) {
  sink(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
  const done = typeof encoding === 'function' ? encoding : cb;
  if (typeof done === 'function') done();
  return true;
};
process.stdout.write = capture((s) => { out += s; });
process.stderr.write = capture((s) => { err += s; });
// An error nothing caught ends a child process with exit code 1 and the stack on stderr.
process.on('uncaughtException', (e) => { crashed = e; });
process.on('unhandledRejection', (e) => { crashed = e; });

function realpathOr(dir) {
  try { return fs.realpathSync(dir); } catch { return dir; }
}

function setEnv(env) {
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, env);
}

/** Wait until the call left nothing behind on the event loop (timers, running children, pending I/O). */
async function drain() {
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve));
    const busy = process.getActiveResourcesInfo().filter((r) => r !== 'MessagePort' && r !== 'Immediate');
    if (!busy.length) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

async function runAieos(req) {
  // aieos.mjs is `main(argv).then((code) => { process.exitCode = code; })`; main is called the same way here.
  const { main } = await import(pathToFileURL(cliPath).href);
  const code = await main(req.args);
  if (process.exitCode === undefined) process.exitCode = code;
}

async function runHook(req) {
  // A hook script runs at import, so every call imports a fresh copy of the entry script (its libraries stay loaded).
  Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, writable: true, value: Readable.from([Buffer.from(req.input ?? '', 'utf8')]) });
  await import(`${pathToFileURL(req.script).href}?call=${++seq}`);
}

port.on('message', async (req) => {
  out = '';
  err = '';
  crashed = null;
  process.exitCode = undefined;
  setEnv(req.env);
  // A child process started in a directory reports its real path (macOS: /var/... is /private/var/...).
  const cwd = req.cwd ? realpathOr(req.cwd) : null;
  process.cwd = cwd ? () => cwd : realCwd;
  process.argv = [process.execPath, req.kind === 'hook' ? req.script : aieosPath, ...(req.args ?? [])];
  try {
    await (req.kind === 'hook' ? runHook(req) : runAieos(req));
    await drain();
  } catch (e) {
    crashed = e;
  }
  let code = process.exitCode ?? 0;
  if (crashed) {
    err += `${crashed?.stack || crashed}\n`;
    code = 1;
  }
  process.exitCode = undefined;
  process.cwd = realCwd;
  setEnv(startEnv);
  port.postMessage({ code, stdout: out, stderr: err });
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
