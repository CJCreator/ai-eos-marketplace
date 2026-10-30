// File and process I/O primitives shared by the aieos CLI and every hook.
// Zero dependencies; synchronous by design so hooks stay short and predictable.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function nowIso() {
  return new Date().toISOString();
}

/** Read all of stdin and parse it as JSON. Empty stdin yields {}. */
export async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export function readText(p, fallback = null) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

export function readJson(p, fallback = null) {
  const text = readText(p, null);
  if (text === null) return fallback;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in ${p}: ${err.message}`);
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Write via temp file + rename so readers never observe a partial file. */
export function atomicWrite(p, content) {
  ensureDir(path.dirname(p));
  const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content);
  // Windows may briefly refuse the rename while another process has the target open.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, p);
      return;
    } catch (err) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
        throw err;
      }
      sleepSync(25);
    }
  }
}

export function atomicWriteJson(p, obj) {
  atomicWrite(p, JSON.stringify(obj, null, 2) + '\n');
}

/**
 * Run fn while holding an exclusive lock file. Locks older than staleMs are
 * treated as abandoned (a crashed process) and broken.
 */
export function withLock(lockPath, fn, { timeoutMs = 8000, staleMs = 15000 } = {}) {
  ensureDir(path.dirname(lockPath));
  const start = Date.now();
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid} ${nowIso()}`);
      break;
    } catch (err) {
      // Windows reports EPERM/EACCES/EBUSY while another process is deleting the lock file.
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { /* lock vanished between calls; retry */ }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for lock ${lockPath}`);
      }
      sleepSync(15 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lockPath); } catch { /* already removed */ }
  }
}

/** Read-modify-write a JSON file under its lock. mutate receives the current value. */
export function updateJson(p, fallback, mutate) {
  return withLock(`${p}.lock`, () => {
    const current = readJson(p, structuredClone(fallback));
    const result = mutate(current);
    atomicWriteJson(p, current);
    return result;
  });
}

export function appendText(p, text) {
  ensureDir(path.dirname(p));
  fs.appendFileSync(p, text);
}

/** Hash text with CRLF normalized so git autocrlf does not change the result. */
export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex');
}

export function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

export function listFiles(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}
