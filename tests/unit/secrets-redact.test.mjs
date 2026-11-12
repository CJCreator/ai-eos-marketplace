// redact(): table-driven, synthetic tokens only (every value below is made up and shaped like a real one).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactDeep } from '../../plugins/ai-eos/scripts/lib/reports.mjs';
import { findSecrets, redact } from '../../plugins/ai-eos/scripts/lib/secrets.mjs';

const rep = (ch, n) => ch.repeat(n);
const GH = `ghp_${rep('aB3dE5gH7j', 4)}`;
const PEM_BODY = ['MIIEowIBAAKCAQEA1234567890abcdefghijklmnopqrstuv', 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'].join('\n');

// [name, input, secret fragment that must be gone, rule id expected in the output]
const MUST_REDACT = [
  ['aws access key id', 'key AKIAIOSFODNN7ABCDEFG here', 'AKIAIOSFODNN7ABCDEFG', 'aws-access-key-id'],
  ['aws secret (env form)', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYabcdefghij', 'wJalrXUtnFEMI', 'aws-secret-access-key'],
  ['aws secret (json form)', '"SecretAccessKey": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYabcdefghij"', 'wJalrXUtnFEMI', 'aws-secret-access-key'],
  ['aws session token', `aws_session_token=FwoGZXIvYXdzE${rep('a1B2', 8)}`, 'FwoGZXIvYXdzE', 'aws-session-token'],
  ['github token', `token ${GH}`, GH, 'github-token'],
  ['github pat', `github_pat_${rep('a1B2c3D4e5', 7)}`, 'github_pat_a1B2', 'github-token'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFW', 'eyJzdWIiOiIx', 'jwt'],
  ['rsa key block', `-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`, 'MIIEowIBAAKCAQEA', 'private-key'],
  ['openssh key block', `-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\n-----END OPENSSH PRIVATE KEY-----`, 'b3BlbnNzaC1r', 'private-key'],
  ['pgp key block', '-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQdGBFabcdefghij\n-----END PGP PRIVATE KEY BLOCK-----', 'lQdGBFabcdefghij', 'private-key'],
  ['url password', 'postgres://admin:s3cretpw@db.corp.net:5432/app', 's3cretpw', 'credential-url'],
  ['url password on an example host (placeholder test is on the secret only)', 'postgres://admin:s3cretpw@db.example.org:5432/app', 's3cretpw', 'credential-url'],
  ['url short password', 'https://user:ab@host.net/x', ':ab@', 'credential-url'],
  ['url query password', 'GET https://api.corp.net/x?password=hunter2hunter2&user=a', 'hunter2hunter2', 'url-query-secret'],
  ['url query access_token', 'https://api.corp.net/x?access_token=abcdef1234567890abcdef', 'abcdef1234567890abcdef', 'url-query-secret'],
  ['bearer header', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', 'abcdefghijklmnopqrstuvwxyz012345', 'bearer-header'],
  ['bearer in curl', "curl -H 'Authorization: Bearer abc.def.ghi-1234567890'", 'abc.def.ghi-1234567890', 'bearer-header'],
  ['basic header', 'Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==', 'dXNlcjpwYXNzd29yZDEyMw', 'basic-header'],
  ['npmrc auth token', '//registry.npmjs.org/:_authToken=12345678-aaaa-bbbb-cccc-1234567890ab', '12345678-aaaa', 'npmrc-auth-token'],
  ['npm token', `npm_${rep('aB3dE5gH7j', 4)}`, 'npm_aB3dE5gH7j', 'npm-token'],
  ['unquoted password assignment', 'password=hunter2hunter2hunter2', 'hunter2hunter2', 'name-value-secret'],
  ['env style secret', 'DB_PASSWORD=supersecretvalue123 node app.js', 'supersecretvalue123', 'name-value-secret'],
  ['quoted password', 'password="hunter2hunter2hunter2"', 'hunter2hunter2', 'generic-secret-assignment'],
  ['short quoted password', 'password: "abc123xyz"', 'abc123xyz', 'generic-secret-assignment'],
  ['slack token', 'xoxb-1234567890-abcdefghij', 'xoxb-1234567890', 'slack-token'],
  ['slack webhook', 'https://hooks.slack.com/services/T0ABCDEF1/B0ABCDEF1/aB3dE5gH7jK9mN2pQ4rS6tU8', 'aB3dE5gH7jK9mN2pQ4rS6tU8', 'slack-webhook'],
  ['stripe test key', `sk_test_${rep('a1B2c3D4e5', 3)}`, 'sk_test_a1B2', 'stripe-key'],
  ['google api key', `AIza${rep('Ab1', 11)}Zz`, 'AIzaAb1', 'google-api-key'],
  ['azure account key', `AccountKey=${rep('abcdEFGH12', 5)}==;`, 'abcdEFGH12abcdEFGH12', 'azure-account-key'],
  ['sendgrid key', `SG.${rep('aB3dE5gH7j', 2)}.${rep('kL9mN2pQ4r', 2)}`, 'SG.aB3d', 'sendgrid-key'],
  ['huggingface token', `hf_${rep('aB3dE5gH7j', 4)}`, 'hf_aB3d', 'huggingface-token'],
  ['docker auth', '"auth": "dXNlcjpwYXNzd29yZDEyMw=="', 'dXNlcjpwYXNzd29yZDEyMw', 'docker-auth'],
];

for (const [name, input, secret, rule] of MUST_REDACT) {
  test(`redact: ${name}`, () => {
    const out = redact(`before\n${input}\nafter`);
    assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
    assert.ok(out.includes(`[REDACTED:${rule}]`), `expected rule ${rule}: ${out}`);
    assert.ok(out.startsWith('before\n') && out.endsWith('\nafter'), 'surrounding text is kept');
  });
}

const MUST_KEEP = [
  ['placeholder url', 'postgres://user:<password>@localhost/db'],
  ['variable reference', 'password=${DB_PASSWORD}'],
  ['shell expansion', 'token=$(cat token.txt)'],
  ['prose', 'The token is checked before the password prompt, see docs/auth.md'],
  ['a public key', '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq\n-----END PUBLIC KEY-----'],
  ['short bearer word', 'Bearer of bad news'],
  ['plain url', 'https://example.org/path?page=2&sort=asc'],
];
for (const [name, input] of MUST_KEEP) {
  test(`redact keeps: ${name}`, () => assert.equal(redact(input), input));
}

test('redact: a key block cut off by a log tail (no END line) is redacted to the end of the text', () => {
  const out = redact(`log tail\n-----BEGIN PRIVATE KEY-----\n${PEM_BODY}`);
  assert.equal(out, 'log tail\n[REDACTED:private-key]');
});

test('redact is idempotent and never throws on empty or non-string input', () => {
  const once = redact(`url postgres://admin:s3cretpw@db.corp.net/x and ${GH}`);
  assert.equal(redact(once), once);
  assert.equal(redact(undefined), '');
  assert.equal(redact(null), '');
  assert.equal(redact(42), '42');
});

test('findSecrets (the tree scan) still finds the high-confidence shapes and ignores output-only rules', () => {
  const found = findSecrets([`const a = "${GH}";`, 'token = await getToken();', 'postgres://admin:s3cretpw@db.example.org/x', '-----BEGIN PGP PRIVATE KEY BLOCK-----'].join('\n'));
  const rules = found.map((f) => f.rule);
  assert.ok(rules.includes('github-token'));
  assert.ok(rules.includes('credential-url'), 'a host named example no longer excuses a password');
  assert.ok(rules.includes('private-key'));
  assert.ok(!rules.includes('name-value-secret'), 'unquoted assignments are not a scan rule (source code is full of them)');
  assert.ok(!found.some((f) => f.line === 2));
});

test('redactDeep redacts every string of a nested report and leaves other values alone', () => {
  const report = { task_id: 'BE-001', n: 3, ok: true, none: null, tests_executed: [{ name: 'x', output_excerpt: `failed with ${GH}` }], nested: { a: ['DB_PASSWORD=supersecretvalue123'] } };
  const out = redactDeep(report);
  assert.equal(out.task_id, 'BE-001');
  assert.equal(out.n, 3);
  assert.equal(out.none, null);
  assert.ok(!JSON.stringify(out).includes(GH));
  assert.ok(!JSON.stringify(out).includes('supersecretvalue123'));
});
