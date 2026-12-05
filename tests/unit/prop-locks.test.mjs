// B04 (45b87d3, 4e21497): file locks (lib/io.mjs).
//   A lock whose holder is a live process on this machine is never stale below the hard ceiling (8 × staleMs), however
//   old it is; a dead holder's lock is stale at any age; a lock from another host (or one not yet written) is judged
//   by age alone. withLock never breaks a live lock, and its release removes the lock file only while the file
//   still carries its own token.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { lockStaleReason, withLock } from '../../plugins/ai-eos/scripts/lib/io.mjs';
import { bool, forAll, int, pick, record, string } from '../helpers/prop.mjs';
import { cleanup, tempDir } from '../helpers/env.mjs';

const HOST = (os.hostname() || 'host').replace(/\s+/g, '_');
const HEX = '0123456789abcdef';
// A pid that is certainly not running: above the Linux and macOS pid limits (4194304, 99999) and Windows' typical range.
const DEAD_PID = 2 ** 30 + 7;

let dir;
before(() => { dir = tempDir('aieos-prop-lock-'); });
after(() => cleanup(dir));

const lockFile = (name) => path.join(dir, `${name}.lock`);
const writeLock = (file, text, ageMs) => {
  fs.writeFileSync(file, text);
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(file, t, t);
};

test('B04 lockStaleReason: live holders are respected below the ceiling, dead ones never (400 runs)', () => {
  const input = record({
    holder: pick(['live', 'dead', 'otherHost', 'empty', 'garbage']),
    staleMs: int(1_000, 60_000),
    // Age as a fraction of the ceiling, in per mille: anywhere from fresh to twice the ceiling.
    agePermille: int(0, 2000),
    token: string({ chars: HEX, minLength: 16, maxLength: 32 }),
    livePid: pick(['self', 'parent']),
  });
  forAll(input, ({ holder, staleMs, agePermille, token, livePid }) => {
    const file = lockFile('stale');
    const ceiling = staleMs * 8;
    const age = Math.round((ceiling * agePermille) / 1000);
    const pid = livePid === 'self' ? process.pid : process.ppid;
    const at = new Date().toISOString();
    const text = {
      live: `${pid} ${HOST} ${token.padEnd(16, '0')} ${at}`,
      dead: `${DEAD_PID} ${HOST} ${token.padEnd(16, '0')} ${at}`,
      otherHost: `${pid} not-${HOST} ${token.padEnd(16, '0')} ${at}`,
      empty: '',
      garbage: `holder ${token}`,
    }[holder];
    writeLock(file, text, age);
    const reason = lockStaleReason(file, staleMs);
    // A second of slack on each boundary: the age is measured again inside lockStaleReason.
    if (holder === 'live') {
      if (age < ceiling - 1000) assert.equal(reason, null, `a live holder's lock, ${age} ms old (ceiling ${ceiling}), was judged stale: ${reason}`);
      if (age > ceiling + 1000) assert.ok(reason, 'past the ceiling even a live holder\'s lock is stale');
    } else if (holder === 'dead') {
      assert.ok(reason, `a dead holder's lock (${age} ms old) was respected`);
    } else {
      if (age < staleMs - 1000) assert.equal(reason, null, `${holder}: ${age} ms < ${staleMs}`);
      if (age > staleMs + 1000) assert.ok(reason, `${holder}: ${age} ms > ${staleMs}`);
    }
  }, { runs: 400 });
});

test('B04 withLock never breaks a live holder\'s lock below the ceiling (12 runs, each waits 40 ms)', () => {
  forAll(record({ staleMs: int(1_000, 30_000), agePermille: int(130, 900), token: string({ chars: HEX, minLength: 16, maxLength: 16 }) }), ({ staleMs, agePermille, token }) => {
    const file = lockFile('live');
    const text = `${process.ppid} ${HOST} ${token} ${new Date().toISOString()}`;
    writeLock(file, text, Math.round((staleMs * 8 * agePermille) / 1000));
    let entered = false;
    assert.throws(() => withLock(file, () => { entered = true; }, { timeoutMs: 40, staleMs }), /Timed out/);
    assert.equal(entered, false);
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'the live lock is untouched');
    fs.rmSync(file, { force: true });
  }, { runs: 12, shrinkBudget: 20 });
});

test('B04 withLock releases only its own lock (300 runs)', () => {
  const input = record({
    // What happens to the lock file while fn runs.
    meanwhile: pick(['nothing', 'replaced', 'removed', 'replacedThenThrow', 'throw', 'truncated']),
    token: string({ chars: HEX, minLength: 16, maxLength: 24 }),
    otherHost: bool(),
  });
  forAll(input, ({ meanwhile, token, otherHost }) => {
    const file = lockFile('release');
    fs.rmSync(file, { force: true });
    const other = `${process.ppid} ${otherHost ? `not-${HOST}` : HOST} ${token.padEnd(16, '0')} ${new Date().toISOString()}`;
    const fn = () => {
      if (meanwhile === 'replaced' || meanwhile === 'replacedThenThrow') {
        // Somebody judged this lock stale, removed it and took the name. Windows can refuse to create a name whose
        // delete is still pending (EPERM); the other holder then overwrites it, which leaves the same bytes behind.
        fs.rmSync(file);
        try {
          fs.writeFileSync(file, other, { flag: 'wx' });
        } catch (err) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EEXIST'].includes(err.code)) throw err;
          for (let k = 0; ; k++) {
            try { fs.writeFileSync(file, other); break; } catch (again) { if (k >= 50) throw again; }
          }
        }
      }
      if (meanwhile === 'removed') fs.rmSync(file);
      if (meanwhile === 'truncated') fs.writeFileSync(file, '');
      if (meanwhile.endsWith('hrow') || meanwhile === 'throw') throw new Error('boom');
      return 'done';
    };
    if (meanwhile.toLowerCase().includes('throw')) assert.throws(() => withLock(file, fn), /boom/);
    else assert.equal(withLock(file, fn), 'done');
    const left = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (meanwhile.startsWith('replaced')) assert.equal(left, other, 'the new holder\'s lock survives the release');
    else if (meanwhile === 'truncated') assert.equal(left, '', 'a lock this holder cannot recognise is not removed');
    else assert.equal(left, null, 'the holder removes its own lock');
    fs.rmSync(file, { force: true });
  }, { runs: 300 });
});
