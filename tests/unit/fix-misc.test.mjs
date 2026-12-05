// Regression tests for AI-EOS 2.2.0 fixes that the property tests do not pin directly: redaction of combined inputs,
// the relToRoot empty-segment collapse and the prompt de-duplication of an unrelated prompt (lib/secrets.mjs,
// lib/paths.mjs, lib/timing.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeAbs, relToRoot } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { redact } from '../../plugins/ai-eos/scripts/lib/secrets.mjs';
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
