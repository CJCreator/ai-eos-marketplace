// Unit tests: the secrets baseline (`aieos scan secrets --baseline`), the scan's skip rules (tests/fixtures,
// engineering, guards.exempt_paths) and the rule that a baseline suppresses only the findings it recorded.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, describe, test } from 'node:test';
import { applySecretsBaseline, findSecrets, scanTree, secretsBaselinePath } from '../../plugins/ai-eos/scripts/lib/secrets.mjs';
import { aieos, cleanup, read, tempDir, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const TOKEN = `ghp_${'a'.repeat(36)}`;
// Only the github-token rule matches this line (a "token = ..." assignment would also match the generic rule).
const LEAK = `const gh = "${TOKEN}";\n`;

/** A project with one committed-looking source file holding a GitHub token. */
function project() {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'src/config.js', `export ${LEAK}`);
  return dir;
}

describe('applySecretsBaseline', () => {
  const finding = (file, hash, rule = 'github-token') => ({ file, rule, severity: 'high', line: 1, preview: 'ghp_…', hash });

  test('suppresses only the recorded findings: same file, rule and line content', () => {
    const baseline = { findings: [{ file: 'src/a.js', rule: 'github-token', hash: 'h1' }] };
    const findings = [
      finding('src/a.js', 'h1'), // recorded
      finding('src/a.js', 'h2'), // another line in the same file
      finding('src/b.js', 'h1'), // the same line content in another file
      finding('src/a.js', 'h1', 'aws-access-key-id'), // another rule
    ];
    const { fresh, known } = applySecretsBaseline(findings, baseline);
    assert.equal(known.length, 1);
    assert.deepEqual(fresh.map((f) => `${f.file}|${f.rule}|${f.hash}`), ['src/a.js|github-token|h2', 'src/b.js|github-token|h1', 'src/a.js|aws-access-key-id|h1']);
  });

  test('matches by count: a second copy of an accepted line is reported', () => {
    const baseline = { findings: [{ file: 'src/a.js', rule: 'github-token', hash: 'h1' }] };
    const { fresh, known } = applySecretsBaseline([finding('src/a.js', 'h1'), finding('src/a.js', 'h1')], baseline);
    assert.equal(known.length, 1);
    assert.equal(fresh.length, 1);
  });

  test('without a baseline every finding is fresh', () => {
    const { fresh, known } = applySecretsBaseline([finding('src/a.js', 'h1')], null);
    assert.equal(fresh.length, 1);
    assert.equal(known.length, 0);
  });
});

describe('scanTree skip rules', () => {
  test('tests/fixtures and engineering are never scanned, exempt_paths are skipped, other files are', () => {
    const dir = tempDir('aieos-scan-');
    dirs.push(dir);
    write(dir, 'src/app.js', LEAK);
    write(dir, 'tests/fixtures/planted.js', LEAK);
    write(dir, 'engineering/notes.md', LEAK);
    write(dir, 'docs/guide.md', LEAK);
    const everything = scanTree(dir);
    assert.deepEqual([...new Set(everything.findings.map((f) => f.file))].sort(), ['docs/guide.md', 'src/app.js']);

    const config = { guards: { exempt_paths: ['docs/**'] } };
    const exempt = scanTree(dir, { config });
    assert.deepEqual([...new Set(exempt.findings.map((f) => f.file))], ['src/app.js']);
  });

  test('findings carry a hash of the trimmed line content, not of the line number', () => {
    const [a] = findSecrets(`x = 1\n    ${LEAK.trim()}\n`);
    const [b] = findSecrets(`${LEAK.trim()}\n`);
    assert.equal(a.line, 2);
    assert.equal(a.hash, b.hash);
  });
});

describe('aieos scan secrets --baseline', () => {
  test('the baseline records the findings by file, rule and line hash, never the value', () => {
    const dir = project();
    assert.equal(aieos(dir, ['scan', 'secrets', '--fail-on-findings']).code, 1, 'an unbaselined high finding fails');
    const r = aieos(dir, ['scan', 'secrets', '--baseline']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const raw = read(dir, 'engineering/.ai-eos/secrets-baseline.json');
    assert.ok(!raw.includes('ghp_aaaa'), 'the baseline file holds no secret value');
    const data = JSON.parse(raw);
    assert.equal(data.findings.length, 1);
    assert.deepEqual(Object.keys(data.findings[0]).sort(), ['file', 'hash', 'rule']);
    assert.equal(data.findings[0].file, 'src/config.js');
    assert.equal(data.findings[0].rule, 'github-token');
    assert.equal(data.findings[0].hash, findSecrets(`export ${LEAK}`)[0].hash);
    assert.ok(fs.existsSync(secretsBaselinePath(dir)));
  });

  test('after a baseline, scan fails only on findings that are not in it', () => {
    const dir = project();
    assert.equal(aieos(dir, ['scan', 'secrets', '--baseline']).code, 0);
    const clean = aieos(dir, ['scan', 'secrets', '--fail-on-findings']);
    assert.equal(clean.code, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout, /0 potential secret\(s\) \(0 high\), 1 accepted in the baseline/);

    write(dir, 'src/other.js', `const t = "ghp_${'c'.repeat(36)}";\n`);
    const fresh = aieos(dir, ['scan', 'secrets', '--fail-on-findings', '--json']);
    assert.equal(fresh.code, 1);
    assert.ok(fresh.json.findings.every((f) => f.file === 'src/other.js'), 'only the new finding is reported');
    assert.equal(fresh.json.known, 1);
  });

  test('a second copy of an accepted line in the same file is a new finding', () => {
    const dir = project();
    assert.equal(aieos(dir, ['scan', 'secrets', '--baseline']).code, 0);
    write(dir, 'src/config.js', `export ${LEAK}export ${LEAK}`);
    const r = aieos(dir, ['scan', 'secrets', '--fail-on-findings', '--json']);
    assert.equal(r.code, 1);
    assert.equal(r.json.findings.length, 1);
    assert.equal(r.json.known, 1);
  });

  test('without --fail-on-findings a new finding is reported but the scan exits 0', () => {
    const dir = project();
    assert.equal(aieos(dir, ['scan', 'secrets', '--baseline']).code, 0);
    write(dir, 'src/more.js', `const t = "ghp_${'d'.repeat(36)}";\n`);
    const r = aieos(dir, ['scan', 'secrets']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /\[high\] github-token src\/more\.js/);
  });

  test('the config is read: a path in guards.exempt_paths is not scanned', () => {
    const dir = project();
    write(dir, 'src/config.js', 'export const ok = 1;\n');
    write(dir, 'vendor-x/leak.js', LEAK);
    const before = aieos(dir, ['scan', 'secrets', '--json']).json.findings.map((f) => f.file);
    assert.ok(before.includes('vendor-x/leak.js'));
    write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, guards: { exempt_paths: ['vendor-x/**'] } });
    const after = aieos(dir, ['scan', 'secrets', '--json']).json.findings.map((f) => f.file);
    assert.deepEqual(after, []);
  });
});
