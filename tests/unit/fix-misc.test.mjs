// Regression tests for AI-EOS 2.2.0 fixes that the property tests do not pin directly: redaction of combined inputs,
// the relToRoot empty-segment collapse and the prompt de-duplication of an unrelated prompt (lib/secrets.mjs,
// lib/paths.mjs, lib/timing.mjs).
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { normalizeAbs, relToRoot } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { findSecrets, redact } from '../../plugins/ai-eos/scripts/lib/secrets.mjs';
import { dedupePrompts } from '../../plugins/ai-eos/scripts/lib/timing.mjs';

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
  assert.equal(normalizeAbs('/proj/\\/src'), '/proj/src');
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

test('dedupePrompts with markers: only the note a marker names is dropped; an unmarked note after it is kept', () => {
  const at = (sec) => new Date(Date.parse('2026-12-01T10:00:00.000Z') + sec * 1000).toISOString();
  const log = [
    { at: at(0), source: 'guard', decision: 'ask', tool: 'Bash', command: 'rm x' },
    { at: at(1), source: 'notification', id: 'n1', message: 'Claude needs your permission to use Bash' },
    { at: at(1), source: 'paired', pair_id: 'g1', note_id: 'n1' },
    { at: at(2), source: 'notification', id: 'n2', message: 'Claude needs your permission to use Bash' },
  ];
  const once = dedupePrompts(log);
  assert.equal(once.duplicates, 1);
  assert.deepEqual(once.prompts, [log[0], log[2], log[3]]);
  assert.deepEqual(dedupePrompts(once.prompts).prompts, once.prompts, 'a second pass changes nothing');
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
};
for (const [name, text] of Object.entries(ADVERSARIAL)) {
  test(`timing: findSecrets and redact of 1 MB of ${name} each take under 1 s`, () => {
    for (const [fn, label] of [[(t) => findSecrets(t), 'findSecrets'], [(t) => redact(t), 'redact']]) {
      const started = performance.now();
      fn(text);
      const ms = performance.now() - started;
      assert.ok(ms < 1000, `${label} took ${ms.toFixed(0)} ms`);
    }
  });
}
