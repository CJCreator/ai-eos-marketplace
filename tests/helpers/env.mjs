// Shared test helpers: temp projects from fixtures, CLI and hook runners.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PLUGIN = path.join(REPO, 'plugins', 'ai-eos');
export const AIEOS = path.join(PLUGIN, 'scripts', 'aieos.mjs');
export const HOOKS = path.join(PLUGIN, 'hooks', 'scripts');
export const FIXTURES = path.join(REPO, 'tests', 'fixtures');

// Child processes must not inherit a real session's project dir.
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  return env;
}

export function tempDir(prefix = 'aieos-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Copy a fixture into a fresh temp dir, git-init it (no commits) and return its path. */
export function tempProject(fixture = 'node-web', { git = true, init = true } = {}) {
  const dir = tempDir(`aieos-${fixture}-`);
  if (fixture) fs.cpSync(path.join(FIXTURES, fixture), dir, { recursive: true });
  if (git) {
    spawnSync('git', ['init', '-q'], { cwd: dir });
    // The same as `git config user.name …` and `git config user.email …`, without two more processes per project.
    try {
      fs.appendFileSync(path.join(dir, '.git', 'config'), '[user]\n\tname = AI-EOS Test\n\temail = test@example.com\n');
    } catch {
      spawnSync('git', ['config', 'user.name', 'AI-EOS Test'], { cwd: dir });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    }
  }
  if (init) {
    const r = aieos(dir, ['init']);
    if (r.code !== 0) throw new Error(`aieos init failed: ${r.stderr}`);
  }
  return dir;
}

export function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* best effort on Windows */ }
}

// ---------------------------------------------------------------- engine runner
// `aieos()` and `hook()` run the engine inside this test process by default: one worker thread per test file keeps the
// engine's modules loaded (tests/helpers/engine-worker.mjs), which saves a node start (about 50 ms) per call. The
// result has the same shape as a child process gives: exit code, stdout, stderr and the parsed JSON.
// A real child process is used instead:
//   - by `aieosSpawn()` / `hookSpawn()` (for a test whose point is the process itself: its pid, a crash, a race);
//   - for a call that passes its own `env` (a child process starts with that environment; cached lookups in the
//     engine, such as the shell or the python command, would not see it);
//   - for every call when AIEOS_TEST_SPAWN=1 (the whole suite must pass both ways).
const SPAWN_ALWAYS = process.env.AIEOS_TEST_SPAWN === '1';
let engine = null;

function engineCall(req) {
  if (!engine) {
    const signal = new SharedArrayBuffer(4);
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(new URL('./engine-worker.mjs', import.meta.url), {
      workerData: { port: port2, signal, aieosPath: AIEOS, cliPath: path.join(PLUGIN, 'scripts', 'lib', 'cli.mjs') },
      transferList: [port2],
      stdout: true,
      stderr: true,
    });
    worker.unref();
    port1.unref();
    engine = { worker, port: port1, flag: new Int32Array(signal) };
  }
  Atomics.store(engine.flag, 0, 0);
  engine.port.postMessage(req);
  Atomics.wait(engine.flag, 0, 0);
  // The worker posts the reply before it raises the flag, but a message between threads can become readable a
  // moment after the flag: wait for it rather than return nothing (and hand this reply to the next call).
  let reply = receiveMessageOnPort(engine.port);
  const deadline = Date.now() + 10000;
  while (!reply) {
    if (Date.now() > deadline) throw new Error('engine worker raised its flag but sent no reply within 10 s');
    Atomics.wait(engine.flag, 0, 0, 1);
    reply = receiveMessageOnPort(engine.port);
  }
  return reply.message;
}

function withJson(r, parse) {
  let json = null;
  if (parse) {
    try { json = JSON.parse(r.stdout); } catch { /* not json */ }
  }
  return { code: r.code, stdout: r.stdout, stderr: r.stderr, json };
}

/** Run `aieos <args>` as a real child process. */
export function aieosSpawn(cwd, args, { env } = {}) {
  const r = spawnSync(process.execPath, [AIEOS, ...args], { cwd, encoding: 'utf8', env: cleanEnv(env), timeout: 120000 });
  return withJson({ code: r.status, stdout: r.stdout, stderr: r.stderr }, args.includes('--json'));
}

export function aieos(cwd, args, { env } = {}) {
  if (SPAWN_ALWAYS || env) return aieosSpawn(cwd, args, { env });
  return withJson(engineCall({ kind: 'aieos', cwd, args: args.map(String), env: cleanEnv() }), args.includes('--json'));
}

/** Run a hook script as a real child process, with a JSON payload on stdin. */
export function hookSpawn(name, input, { env } = {}) {
  const r = spawnSync(process.execPath, [path.join(HOOKS, `${name}.mjs`)], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: cleanEnv(env),
    timeout: 60000,
  });
  return withJson({ code: r.status, stdout: r.stdout, stderr: r.stderr }, Boolean(r.stdout.trim()));
}

/** Run a hook script with a JSON payload on stdin. */
export function hook(name, input, { env } = {}) {
  if (SPAWN_ALWAYS || env) return hookSpawn(name, input, { env });
  const r = engineCall({ kind: 'hook', script: path.join(HOOKS, `${name}.mjs`), input: typeof input === 'string' ? input : JSON.stringify(input), env: cleanEnv() });
  return withJson(r, Boolean(r.stdout.trim()));
}

export function decisionOf(result) {
  return result.json?.hookSpecificOutput?.permissionDecision ?? null;
}

export function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

export function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

export function readJson(dir, rel) {
  return JSON.parse(read(dir, rel));
}

/** Minimal YAML frontmatter parser (scalars, quoted strings, inline/block lists, booleans). */
export function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: null, body: text };
  const data = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && key) {
      if (!Array.isArray(data[key])) data[key] = [];
      data[key].push(unquote(item[1]));
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      const v = kv[2].trim();
      if (v === '') data[key] = '';
      else if (v.startsWith('[') && v.endsWith(']')) data[key] = v.slice(1, -1).split(',').map((s) => unquote(s.trim())).filter(Boolean);
      else if (v === 'true' || v === 'false') data[key] = v === 'true';
      else data[key] = unquote(v);
    } else if (key && typeof data[key] === 'string' && /^\s+/.test(line)) {
      data[key] = `${data[key]} ${line.trim()}`.trim();
    }
  }
  return { data, body: m[2] };
}

function unquote(s) {
  return /^(['"]).*\1$/.test(s) ? s.slice(1, -1) : s;
}
