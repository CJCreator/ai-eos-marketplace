// P29 (6fdac98, redaction): no generated secret survives `redact` in any surrounding text, and `redact` is idempotent
// (lib/secrets.mjs). The surrounding text is arbitrary (unicode, whitespace, both separators, NUL); it is joined to the
// secret by a delimiter that is not a word character, as it is in logs and prose. A secret value never contains a
// placeholder word (example, changeme, xxxxxx …): those are deliberately kept.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from '../../plugins/ai-eos/scripts/lib/secrets.mjs';
import { ALNUM, filter, forAll, int, map, oneOf, pick, record, string, tuple } from '../helpers/prop.mjs';

// The placeholder rule of lib/secrets.mjs, as documented there.
const PLACEHOLDER = /(?:x{6,}|\*{4,}|<[^>]+>|\$\{[^}]+\}|changeme|example|placeholder|dummy|your[_-]|redacted|test[_-]?(?:key|token|secret))/i;
const UPPER_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const B64 = `${ALNUM}/+=`;
const URLSAFE = `${ALNUM}_-`;
const HEX = '0123456789abcdef';
// A body never ends with '-': the token patterns end in \b, which a trailing dash before a delimiter defeats (todo test below).
const chars = (alphabet, min, max = min) => filter(string({ chars: alphabet, minLength: min, maxLength: max }), (s) => !PLACEHOLDER.test(s) && !s.endsWith('-'));

// Each kind gives { secret, token }: `token` is what appears in the text, `secret` the part that must disappear.
const whole = (prefix, body) => map(body, (b) => ({ secret: `${prefix}${b}`, token: `${prefix}${b}` }));
const KINDS = {
  'aws-access-key-id': whole('AKIA', chars(UPPER_DIGITS, 16)),
  'aws-secret-access-key': map(tuple(pick(['aws_secret_access_key=', 'AWS_SECRET_ACCESS_KEY: ', 'secretAccessKey="']), chars(B64, 40)), ([k, v]) => ({ secret: v, token: `${k}${v}` })),
  'github-token': whole('ghp_', chars(ALNUM, 36, 44)),
  'gitlab-token': whole('glpat-', chars(URLSAFE, 20, 26)),
  'slack-token': whole('xoxb-', chars(`${ALNUM}-`, 10, 30)),
  'stripe-key': map(tuple(pick(['sk_live_', 'rk_live_', 'sk_test_']), chars(ALNUM, 20, 30)), ([p, b]) => ({ secret: `${p}${b}`, token: `${p}${b}` })),
  'google-api-key': whole('AIza', chars(URLSAFE, 35)),
  'anthropic-key': whole('sk-ant-', chars(URLSAFE, 20, 40)),
  'openai-key': whole('sk-proj-', chars(URLSAFE, 32, 48)),
  'npm-token': whole('npm_', chars(ALNUM, 36, 40)),
  'huggingface-token': whole('hf_', chars(ALNUM, 30, 36)),
  'twilio-key': whole('SK', chars(HEX, 32)),
  'sendgrid-key': map(tuple(chars(URLSAFE, 16, 22), chars(URLSAFE, 16, 22)), ([a, b]) => ({ secret: `SG.${a}.${b}`, token: `SG.${a}.${b}` })),
  jwt: map(tuple(chars(URLSAFE, 10, 20), chars(URLSAFE, 10, 20), chars(URLSAFE, 10, 30)), ([a, b, c]) => ({ secret: `eyJ${a}.eyJ${b}.${c}`, token: `eyJ${a}.eyJ${b}.${c}` })),
  'credential-url': map(tuple(pick(['https', 'postgres', 'redis']), chars(ALNUM, 3, 8), chars(`${ALNUM}!%*-`, 8, 20), pick(['db.example.org', 'localhost:5432', 'api.internal'])), ([s, u, p, h]) => ({ secret: p, token: `${s}://${u}:${p}@${h}/x` })),
  'private-key': map(tuple(pick(['RSA ', 'EC ', 'OPENSSH ', '']), chars(`${B64}\n`, 24, 80)), ([k, body]) => ({ secret: body.trim(), token: `-----BEGIN ${k}PRIVATE KEY-----\n${body.trim()}\n-----END ${k}PRIVATE KEY-----` })),
  'bearer-header': map(chars(`${ALNUM}._~+/-`, 16, 40), (t) => ({ secret: t, token: `Authorization: Bearer ${t}` })),
  'name-value-secret': map(tuple(pick(['DB_PASSWORD', 'api_key', 'CLIENT_SECRET', 'github_token']), chars(ALNUM, 8, 20)), ([n, v]) => ({ secret: v, token: `${n}=${v}` })),
};
const secret = oneOf(...Object.entries(KINDS).map(([kind, arb]) => map(arb, (v) => ({ kind, ...v }))));
// Not a word character on either side (JavaScript's \b is ASCII-only: é, 中 and NUL are delimiters too).
const delimiter = pick([' ', '\n', '\t', '\r\n', '"', "'", ',', ';', '(', ')', '|', '<', '>', '[', ']', '{', '}', '\0', 'é', '中', ' / ', ' \\ ']);
const text = record({
  before: string({ maxLength: 20 }), d1: delimiter, s: secret, d2: delimiter, after: string({ maxLength: 20 }),
  second: oneOf(pick([null]), record({ d: delimiter, s: secret })),
});
// A name=value secret runs to the next whitespace, ; | ' or ": when another secret follows it after any other
// delimiter, the earlier redaction marker becomes part of its value and excuses it (todo test below). The main
// property ends such a value with one of its own terminators.
const ENDS_VALUE = [' ', '\n', '\t', ';', '|', '"', "'"];
const end = (s, d, i) => (s.kind === 'name-value-secret' && !ENDS_VALUE.includes(d) ? ENDS_VALUE[i % ENDS_VALUE.length] : d);
const compose = (v) => `${v.before}${v.d1}${v.s.token}${end(v.s, v.d2, v.before.length)}${v.second ? `${v.second.s.token}${end(v.second.s, v.second.d, v.after.length)}` : ''}${v.after}`;

test('P29 no generated secret survives redact, whatever text surrounds it', () => {
  forAll(text, (v) => {
    const input = compose(v);
    const out = redact(input);
    for (const s of [v.s, v.second?.s].filter(Boolean)) {
      assert.ok(!out.includes(s.secret), `${s.kind} survived in ${JSON.stringify(out)}`);
    }
  }, { runs: 500 });
});

test('P29 redact is idempotent', () => {
  forAll(text, (v) => {
    const once = redact(compose(v));
    assert.equal(redact(once), once);
  }, { runs: 500 });
});

test('P29 control: text without a secret comes back unchanged', () => {
  forAll(record({ a: string({ maxLength: 30 }), n: int(0, 3) }), ({ a }) => {
    if (/[A-Za-z0-9]{16,}/.test(a)) return; // long word-character runs could legitimately look like a token
    assert.equal(redact(a), a);
  }, { runs: 300 });
});

test('P29 a name=value secret followed by another secret after a comma is redacted', { todo: 'PROP: redact("DB_PASSWORD=aaaaaaaa,AKIAAAAAAAAAAAAAAAAA") keeps the password: the AWS rule runs first, the name-value rule then reads the value "aaaaaaaa,[REDACTED:aws-access-key-id]", and the word "redacted" in it counts as a placeholder' }, () => {
  const input = 'DB_PASSWORD=aaaaaaaa,AKIAAAAAAAAAAAAAAAAA';
  assert.ok(!redact(input).includes('aaaaaaaa'), redact(input));
});

test('P29 a token whose last character is a dash is redacted', { todo: 'PROP: found with PROP_SEED=4242 and 987654321: redact(" AIza" + "a".repeat(34) + "- ") keeps the Google API key; the same for glpat-, sk-ant-, xoxb-, SG. and JWT tokens whose body ends in "-" at the minimum length: the patterns end in \\b, and there is no word boundary between "-" and a following space' }, () => {
  for (const token of [`AIza${'a'.repeat(34)}-`, `glpat-${'a'.repeat(19)}-`, `sk-ant-${'a'.repeat(19)}-`]) assert.ok(!redact(` ${token} `).includes(token), token);
});
