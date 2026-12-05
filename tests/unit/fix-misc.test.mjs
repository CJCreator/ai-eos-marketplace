// Regression tests for AI-EOS 2.2.0 fixes that the property tests do not pin directly: redaction of combined inputs,
// the relToRoot empty-segment collapse and the prompt de-duplication of an unrelated prompt (lib/secrets.mjs,
// lib/paths.mjs, lib/timing.mjs).
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { normalizeAbs, relToRoot } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { findSecrets, redact } from '../../plugins/ai-eos/scripts/lib/secrets.mjs';
import { dedupePrompts } from '../../plugins/ai-eos/scripts/lib/timing.mjs';
import { bound } from '../helpers/perf.mjs';

test('redaction: a dash-ended token followed by punctuation is redacted (the boundary is not a word character)', () => {
  for (const token of [`SG.${'a'.repeat(16)}.${'b'.repeat(16)}-`, `sk-ant-${'a'.repeat(19)}-`, `glpat-${'a'.repeat(19)}-`]) {
    const out = redact(`token=${token}, next`);
    assert.ok(!out.includes(token), out);
    assert.equal(redact(out), out, 'idempotent');
  }
});

test('redaction: two secrets in one line are both removed, a placeholder beside them is kept', () => {
  const out = redact('password=hunter2hunter2 AKIAAAAAAAAAAAAAAAAA api_key=example_key_value');
  assert.ok(!out.includes('hunter2hunter2'), out);
  assert.ok(!out.includes('AKIA'), out);
  assert.ok(out.includes('example_key_value'), out);
});

test('redaction: a name=value secret whose value is an earlier marker is still redacted, once', () => {
  const out = redact('DB_PASSWORD=aaaaaaaa,AKIAAAAAAAAAAAAAAAAA');
  assert.ok(!out.includes('aaaaaaaa'), out);
  assert.equal(redact(out), out, 'idempotent');
});

test('redaction: a placeholder value stays, even when it contains the word redacted in a marker', () => {
  assert.equal(redact('password=changeme123'), 'password=changeme123');
  assert.equal(redact('password=[REDACTED:aws-access-key-id]'), 'password=[REDACTED:aws-access-key-id]');
});

test('relToRoot: an empty segment left by a backslash next to a slash is collapsed', () => {
  assert.equal(relToRoot('/proj/\\/src', '/proj'), 'src');
  // On Windows normalizeAbs also adds the drive letter, so compare with the clean path normalised the same way.
  assert.equal(normalizeAbs('/proj/\\/src'), normalizeAbs('/proj/src'));
});

test('dedupePrompts: a Notification line for a different tool is never dropped', () => {
  const at = (sec) => new Date(Date.parse('2026-12-01T10:00:00.000Z') + sec * 1000).toISOString();
  const log = [
    { at: at(0), source: 'guard', decision: 'ask', tool: 'Bash', command: 'rm x' },
    { at: at(1), source: 'notification', message: 'Claude needs your permission to use Write' },
  ];
  assert.deepEqual(dedupePrompts(log).prompts, log);
});

test('dedupePrompts: a Notification line more than 10 seconds from the guard ask is kept', () => {
  const at = (sec) => new Date(Date.parse('2026-12-01T10:00:00.000Z') + sec * 1000).toISOString();
  const log = [
    { at: at(0), source: 'guard', decision: 'ask', tool: 'Bash', command: 'rm x' },
    { at: at(11), source: 'notification', message: 'Claude needs your permission to use Bash' },
  ];
  assert.deepEqual(dedupePrompts(log).prompts, log);
});

test('dedupePrompts with claims: a claimed guard ask takes no line, so an unrelated prompt 3 s later is kept', () => {
  const at = (sec) => new Date(Date.parse('2026-12-01T10:00:00.000Z') + sec * 1000).toISOString();
  const guard = { at: at(0), source: 'guard', decision: 'ask', tool: 'Bash', command: 'rm x' };
  const unrelated = { at: at(3), source: 'notification', message: 'Claude needs your permission to use Bash' };
  const log = [guard, unrelated];
  // Without claims the legacy pairing drops the unrelated line (the bug); the hook's claim keeps it.
  assert.equal(dedupePrompts(log).duplicates, 1);
  const claimed = dedupePrompts(log, [`${guard.at}|Bash|rm x`]);
  assert.equal(claimed.duplicates, 0);
  assert.deepEqual(claimed.prompts, log);
  assert.deepEqual(claimed.paired, []);
});

test('redaction: a slack token whose body ends in "-" and is followed by "_" is redacted (base behaviour kept)', () => {
  assert.ok(!redact('xoxb-111111111-_x').includes('111111111'));
});

test('redaction: a prefixed variable-length token takes the whole run, even when followed by "_" and letters', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  assert.equal(redact(`${token}_x done`), '[REDACTED:github-token] done');
});

// Timing: every input is 1 MB. Each adversarial kind used to be quadratic (a rule restarted its scan at every dash or
// dot boundary inside one long run); each call must finish in under a second.
const MB = 1_000_000;
/** `unit` repeated to exactly 1 MB (the last copy cut short). */
const filled = (unit) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
const ADVERSARIAL = {
  'sk-': 'sk-'.repeat(MB / 3),
  'SG.': 'SG.'.repeat(MB / 3),
  'sk-ant-a-': `sk-ant-${'a-'.repeat(MB / 2)}`,
  'a-': 'a-'.repeat(MB / 2),
  'password-': 'x-'.repeat(MB / 2),
  'password': 'password'.repeat(MB / 8),
  'eyJ-': 'eyJ-'.repeat(MB / 4),
  'AccountKey=': 'AccountKey='.repeat(MB / 11),
  'url credential': 'a://a:'.repeat(MB / 6),
  'PEM header': '-----BEGIN PRIVATE KEY-----\n'.repeat(MB / 30),
  'name=<': 'password=<'.repeat(MB / 11),
  'normal text': 'the quick brown fox jumps over the lazy dog 0123456789 '.repeat(MB / 56),
  // Many findings on one line: each finding used to hash the whole line, and the placeholder brackets rescanned.
  'many jwt findings on one line': filled('eyJaaaaaaaaaa.eyJbbbbbbbbbb.cccccccccc '),
  'many credential-url findings on one line': filled('a://u:pass@h '),
  'many ghp_ findings on one line': filled(`ghp_${'a'.repeat(36)} `),
  'many api_key:" findings on one line': filled('api_key:"abcdefgh" '),
  'many PEM headers on one line': filled('-----BEGIN PRIVATE KEY----- '),
  'password=x${${ placeholder': `password=x${'${'.repeat(MB / 2)}`,
  'password=<<<< placeholder': `password=${'<'.repeat(MB)}`,
  '<<<< placeholder': '<'.repeat(MB),
};
for (const [name, text] of Object.entries(ADVERSARIAL)) {
  test(`timing: findSecrets and redact of 1 MB of ${name} each take under 1 s (with AIEOS_PERF=1)`, () => {
    for (const [fn, label] of [[(t) => findSecrets(t), 'findSecrets'], [(t) => redact(t), 'redact']]) {
      const started = performance.now();
      fn(text);
      const ms = performance.now() - started;
      assert.ok(ms < bound(1000), `${label} took ${ms.toFixed(0)} ms`);
    }
  });
}
