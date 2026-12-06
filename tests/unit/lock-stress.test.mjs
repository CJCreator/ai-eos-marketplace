// withLock/updateJson under contention, stale-lock breaking and token-guarded release.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { cleanup, PLUGIN, tempDir } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const ioUrl = pathToFileURL(path.join(PLUGIN, 'scripts', 'lib', 'io.mjs')).href;
const io = await import(ioUrl);
const HOST = (os.hostname() || 'host').replace(/\s+/g, '_');

function runNode(code) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(err))));
  });
}

test('stress: 16 processes x 25 updateJson increments lose no update', async () => {
  const dir = tempDir();
  dirs.push(dir);
  const file = path.join(dir, 'counter.json').replace(/\\/g, '/');
  // 400 updates run one at a time under the lock; on a loaded Windows runner they take 5 to 13 s in all, so a process
  // that keeps losing the race can wait past withLock's 8 s default. The test is about lost updates, not wait time.
  const code = `import { updateJson } from '${ioUrl}'; for (let i = 0; i < 25; i++) updateJson('${file}', { n: 0 }, (d) => { d.n += 1; }, { timeoutMs: 60000 });`;
  await Promise.all(Array.from({ length: 16 }, () => runNode(code)));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 400);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.lock') || f.includes('.stale.') || f.endsWith('.tmp')), []);
});

test('stress with stale-lock breaking: dead-holder locks are broken by exactly one waiter', async () => {
  const dir = tempDir();
  dirs.push(dir);
  const file = path.join(dir, 'c.json');
  // Plant a lock whose holder is long dead, then let 8 processes race to break it.
  const dead = await new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', '0']);
    c.on('exit', () => resolve(c.pid));
  });
  fs.writeFileSync(`${file}.lock`, `${dead} ${HOST} ${'a'.repeat(16)} ${new Date().toISOString()}`);
  const code = `import { updateJson } from '${ioUrl}'; for (let i = 0; i < 10; i++) updateJson('${file.replace(/\\/g, '/')}', { n: 0 }, (d) => { d.n += 1; });`;
  await Promise.all(Array.from({ length: 8 }, () => runNode(code)));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 80);
});

test('a lock held by a live process longer than staleMs is not stolen', () => {
  const dir = tempDir();
  dirs.push(dir);
  const lock = path.join(dir, 'x.lock');
  let inner = false;
  io.withLock(lock, () => {
    // Age the file far beyond staleMs while we (a live pid) still hold it.
    const old = new Date(Date.now() - 20000);
    fs.utimesSync(lock, old, old);
    assert.throws(() => io.withLock(lock, () => { inner = true; }, { timeoutMs: 300, staleMs: 5000 }), /Timed out/);
  }, { staleMs: 5000 });
  assert.equal(inner, false);
});

test('a lock whose recorded pid is dead is broken immediately', async () => {
  const dir = tempDir();
  dirs.push(dir);
  const lock = path.join(dir, 'y.lock');
  const dead = await new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', '0']);
    c.on('exit', () => resolve(c.pid));
  });
  fs.writeFileSync(lock, `${dead} ${HOST} ${'b'.repeat(16)} ${new Date().toISOString()}`);
  const t = Date.now();
  assert.equal(io.withLock(lock, () => 'ran', { timeoutMs: 2000 }), 'ran');
  assert.ok(Date.now() - t < 1500, 'no waiting for staleMs');
});

test('an old lock with unknown format is still broken by age', () => {
  const dir = tempDir();
  dirs.push(dir);
  const lock = path.join(dir, 'z.lock');
  fs.writeFileSync(lock, 'legacy');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  assert.equal(io.withLock(lock, () => 'ran', { timeoutMs: 2000, staleMs: 1000 }), 'ran');
});

test('release removes the lock file only while it still carries the holder token', () => {
  const dir = tempDir();
  dirs.push(dir);
  const lock = path.join(dir, 'w.lock');
  io.withLock(lock, () => {
    // Moved aside, not deleted: withLock still holds the file open, and on Windows with Node 20 a deleted open file
    // keeps its name until it is closed, so a new file could not be created there (EPERM).
    fs.renameSync(lock, `${lock}.moved`);
    fs.writeFileSync(lock,`${process.pid} ${HOST} ${'c'.repeat(16)} ${new Date().toISOString()}`); // somebody else's lock
  });
  assert.ok(fs.existsSync(lock), "another holder's lock survives our release");
});

test('atomicWrite leaves no temp file and replaces content', () => {
  const dir = tempDir();
  dirs.push(dir);
  const file = path.join(dir, 'a.json');
  io.atomicWriteJson(file, { a: 1 });
  io.atomicWriteJson(file, { a: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 2 });
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
});
