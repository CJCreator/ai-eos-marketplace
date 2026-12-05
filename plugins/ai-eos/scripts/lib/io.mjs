// File and process I/O primitives shared by the aieos CLI and every hook.
// Zero dependencies; synchronous by design so hooks stay short and predictable.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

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
    throw new Error(`Invalid JSON in ${p}: ${err.message}`, { cause: err });
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Best-effort fsync of a directory so a rename survives power loss. Not possible on Windows. */
function fsyncDir(dir) {
  if (process.platform === 'win32') return;
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch { /* directories cannot always be fsynced (some file systems); the rename still happened */ } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Write via temp file + rename so readers never observe a partial file. The temp file is fsynced before
 * the rename (and the directory afterwards on POSIX) so a crash leaves the old or the new content, never a torn file.
 * `{ sync: false }` skips the fsyncs for derived copies (the .bak).
 */
export function atomicWrite(p, content, { sync = true } = {}) {
  ensureDir(path.dirname(p));
  const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, content);
    if (sync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // Windows may briefly refuse the rename while another process has the target open.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, p);
      if (sync) fsyncDir(path.dirname(p));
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

/** Is a process with this pid alive on this machine? Unknown answers count as alive (never break a live lock). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

// Lock file content: "<pid> <host> <token> <iso time>". The token identifies this holder so release and
// stale-breaking never act on somebody else's lock.
function parseLock(text) {
  const m = /^(\d+) (\S+) ([0-9a-f]{16,}) (\S+)/.exec(String(text ?? ''));
  return m ? { pid: Number(m[1]), host: m[2], token: m[3], at: m[4] } : null;
}

const HOST = (os.hostname() || 'host').replace(/\s+/g, '_');

/** Why a lock file may be broken, or null when it must be respected (live, or already gone). */
export function lockStaleReason(lockPath, staleMs) {
  let st;
  let text;
  try {
    st = fs.statSync(lockPath);
    text = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return null; // vanished: the caller simply retries the acquire
  }
  const age = Date.now() - st.mtimeMs;
  const info = parseLock(text);
  if (info && info.host === HOST) {
    if (!pidAlive(info.pid)) return `holder pid ${info.pid} is gone`;
    // A live holder keeps its lock past staleMs (a slow operation is not a crash); only a hard ceiling frees it
    // so a hung process or a recycled pid cannot block everyone forever.
    return age > staleMs * 8 ? `held for ${Math.round(age / 1000)}s by a live pid` : null;
  }
  // Other host, or not (yet) parseable: an empty file is a holder between open and write, so only age counts.
  return age > staleMs ? `lock is ${Math.round(age / 1000)}s old` : null;
}

/**
 * Break a stale lock. Breaking is serialized by a short-lived breaker file (`<lock>.break`, created exclusively):
 * the staleness check is repeated while holding it and only then is the lock removed. A lock that changed hands
 * since the first look is therefore judged again (its new holder is alive) and left alone, and nobody can create
 * the lock between that second check and the removal, because the stale file still occupies the name.
 * Returns true when this call removed the lock; false means "retry later".
 */
function breakStale(lockPath, staleMs) {
  if (!lockStaleReason(lockPath, staleMs)) return false;
  const breaker = `${lockPath}.break`;
  let fd;
  try {
    fd = fs.openSync(breaker, 'wx');
  } catch (err) {
    // Another process is breaking it. A breaker left by a crashed process is removed once it is clearly orphaned.
    if (err.code === 'EEXIST' && lockStaleReason(breaker, Math.min(staleMs, 2000))) {
      try { fs.unlinkSync(breaker); } catch { /* somebody else removed it */ }
    }
    return false;
  }
  try {
    fs.writeSync(fd, `${process.pid} ${HOST} ${crypto.randomBytes(8).toString('hex')} ${nowIso()}`);
    if (!lockStaleReason(lockPath, staleMs)) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(breaker); } catch { /* already removed */ }
  }
}

/**
 * Run fn while holding an exclusive lock file. A lock is broken only when its holder (same machine) is dead,
 * or when it is far past staleMs; breaking is serialized and re-checked, so exactly one waiter wins. Release removes the file
 * only while it still carries this holder's token.
 */
export function withLock(lockPath, fn, { timeoutMs = 8000, staleMs = 15000 } = {}) {
  ensureDir(path.dirname(lockPath));
  const start = Date.now();
  const token = crypto.randomBytes(8).toString('hex');
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, `${process.pid} ${HOST} ${token} ${nowIso()}`);
      } catch (err) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
        throw err;
      }
      break;
    } catch (err) {
      // Windows reports EPERM/EACCES/EBUSY while another process is deleting the lock file.
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      if (err.code === 'EEXIST' && breakStale(lockPath, staleMs)) continue;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for lock ${lockPath}`, { cause: err });
      }
      sleepSync(15 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try {
      if (parseLock(fs.readFileSync(lockPath, 'utf8'))?.token === token) fs.unlinkSync(lockPath);
    } catch { /* already removed */ }
  }
}

// The workflow state is the one file with no other source of truth: keep the previous good copy next to it.
function wantsBackup(p) {
  return path.basename(p) === 'state.json' && path.basename(path.dirname(p)) === '.ai-eos';
}

/**
 * Read-modify-write a JSON file under its lock. mutate receives the current value.
 * For state.json the previous (parseable) content is kept as state.json.bak before it is replaced.
 * lockOptions ({ timeoutMs, staleMs }) go to withLock; the defaults suit every engine caller.
 */
export function updateJson(p, fallback, mutate, lockOptions = undefined) {
  return withLock(`${p}.lock`, () => {
    const text = readText(p, null);
    let current;
    if (text === null) current = structuredClone(fallback);
    else {
      try {
        current = JSON.parse(text);
      } catch (err) {
        throw new Error(`Invalid JSON in ${p}: ${err.message}`, { cause: err });
      }
    }
    const result = mutate(current);
    if (text !== null && wantsBackup(p)) atomicWrite(`${p}.bak`, text, { sync: false });
    atomicWriteJson(p, current);
    return result;
  }, lockOptions);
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
