// Unit tests: glob, schema validator, requirements parsing, secrets, markers, state machine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anyOverlap, globsMayOverlap, matchGlob, staticPrefix } from '../../plugins/ai-eos/scripts/lib/glob.mjs';
import { upsertSection, readSection } from '../../plugins/ai-eos/scripts/lib/markers.mjs';
import { parseRequirements } from '../../plugins/ai-eos/scripts/lib/requirements.mjs';
import { loadSchema, validate } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { findSecrets, redact } from '../../plugins/ai-eos/scripts/lib/secrets.mjs';
import { taskTransitionError, transitionError } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { parseCommand } from '../../plugins/ai-eos/scripts/lib/shell.mjs';

test('glob matching: anchoring, globstar, braces', () => {
  assert.ok(matchGlob('config/.env', '.env'));
  assert.ok(!matchGlob('config/.env', '.env', { anchored: true }));
  assert.ok(matchGlob('src/a/b/c.ts', 'src/**/*.ts'));
  assert.ok(matchGlob('src/c.ts', 'src/**/*.ts'));
  assert.ok(!matchGlob('lib/c.ts', 'src/**/*.ts'));
  assert.ok(matchGlob('test/render.test.js', 'test/{render,ui}*.test.js'));
  assert.ok(matchGlob('src/server/app.js', 'src/server/**'));
  assert.equal(staticPrefix('src/api/**/*.ts'), 'src/api/');
});

test('ownership overlap is conservative but separates disjoint trees', () => {
  assert.equal(globsMayOverlap('src/frontend/**', 'src/server/**'), false);
  assert.equal(globsMayOverlap('src/**', 'src/server/**'), true);
  assert.equal(globsMayOverlap('src/**/*.test.js', 'src/api/**'), true);
  assert.equal(globsMayOverlap('README.md', 'README.md'), true);
  assert.equal(globsMayOverlap('public/index.html', 'public/**'), true);
  assert.equal(anyOverlap(['test/api*.test.js'], ['test/render*.test.js']), null);
  assert.equal(globsMayOverlap('test/api*.test.js', 'test/**'), true);
  assert.equal(globsMayOverlap('src/a*', 'src/ab/**'), true);
});

test('schema validator: valid/invalid and unsupported keywords throw', () => {
  const report = JSON.parse(JSON.stringify({
    task_id: 'FE-001', agent: 'frontend-engineer', status: 'completed', requirements_addressed: ['REQ-001'],
    files_inspected: [], files_created: [], files_modified: ['a.js'], implementation_summary: 'Did a thing properly.',
    tests_executed: [{ name: 'unit', command: 'npm test', result: 'passed' }], evidence: [], blockers: [], risks: [], handoff: '',
  }));
  assert.deepEqual(validate(loadSchema('agent-report'), report), []);
  const bad = { ...report, status: 'done', extra: 1 };
  delete bad.handoff;
  const errors = validate(loadSchema('agent-report'), bad);
  assert.ok(errors.some((e) => e.includes('status')));
  assert.ok(errors.some((e) => e.includes('unexpected property "extra"')));
  assert.ok(errors.some((e) => e.includes('"handoff"')));
  assert.throws(() => validate({ type: 'object', patternProperties: {} }, {}), /Unsupported schema keyword/);
  assert.deepEqual(validate({ type: 'string', format: 'date-time' }, '2026-10-30T10:00:00.000Z'), []);
  assert.equal(validate({ type: 'string', format: 'date-time' }, 'yesterday').length, 1);
});

test('requirements parser ignores fenced examples and HTML comments', () => {
  const md = [
    '# Requirements', '```markdown', '## REQ-001 — Example only', '```', '<!-- ## REQ-009 — commented -->',
    '## REQ-002 — Health endpoint', '| Field | Value |', '|---|---|', '| Priority | high |', '| Status | approved |',
    '## REQ-003 — Old idea', '| Status | deferred |', '## REQ-002 — Duplicate',
  ].join('\n');
  const { requirements, duplicates } = parseRequirements(md);
  assert.deepEqual(requirements.map((r) => r.id), ['REQ-002', 'REQ-003', 'REQ-002']);
  assert.equal(requirements[0].priority, 'high');
  assert.equal(requirements[1].status, 'deferred');
  assert.deepEqual(duplicates, ['REQ-002']);
});

test('secret detection and redaction never leak values', () => {
  const text = 'token = "ghp_' + 'a'.repeat(36) + '"\nkey=AKIA' + 'B'.repeat(16) + '\npassword: "<set-me>"';
  const findings = findSecrets(text);
  assert.ok(findings.some((f) => f.rule === 'github-token'));
  assert.ok(findings.some((f) => f.rule === 'aws-access-key-id'));
  assert.ok(!findings.some((f) => f.preview.includes('a'.repeat(10))));
  const red = redact(text);
  assert.ok(!red.includes('a'.repeat(36)));
  assert.ok(red.includes('[REDACTED:github-token]'));
  assert.ok(red.includes('<set-me>'));
});

test('marker sections replace only generated content', () => {
  let text = '# Plan\n\nHuman notes stay.\n';
  text = upsertSection(text, 'tasks', 'v1');
  text = upsertSection(text, 'tasks', 'v2');
  assert.ok(text.includes('Human notes stay.'));
  assert.equal(readSection(text, 'tasks'), 'v2');
  assert.equal(text.match(/ai-eos:begin tasks/g).length, 1);
});

test('workflow state machine enforces actors and legal transitions', () => {
  assert.equal(transitionError('DRAFT', 'ANALYZING', 'orchestrator'), null);
  assert.match(transitionError('AWAITING_APPROVAL', 'READY', 'orchestrator'), /reserved/);
  assert.equal(transitionError('AWAITING_APPROVAL', 'READY', 'hook:approval'), null);
  assert.match(transitionError('VERIFYING', 'COMPLETED', 'orchestrator'), /gate/);
  assert.equal(transitionError('VERIFYING', 'COMPLETED', 'engine:gate'), null);
  assert.match(transitionError('IN_PROGRESS', 'BLOCKED', 'orchestrator'), /engine or a human/);
  assert.match(transitionError('BLOCKED', 'PLANNING', 'orchestrator'), /reserved/);
  assert.match(transitionError('DRAFT', 'VERIFYING', 'orchestrator'), /Illegal/);
  assert.match(transitionError('PLANNING', 'READY', 'orchestrator'), /plan check/);
  assert.equal(taskTransitionError('IN_PROGRESS', 'REPORTED'), null);
  assert.match(taskTransitionError('PENDING', 'VERIFIED'), /Illegal/);
});

test('shell parser follows nesting and skips heredoc bodies', () => {
  const heads = (cmd) => parseCommand(cmd).map((s) => s.words[0]);
  assert.deepEqual(heads('a && b || c; d | e'), ['a', 'b', 'c', 'd', 'e']);
  assert.ok(heads('echo $(whoami)').includes('whoami'));
  assert.ok(heads('bash -c "ls; rm x"').includes('rm'));
  assert.ok(heads('sudo -u x env A=1 timeout 5 rm y').includes('rm'));
  assert.deepEqual(heads('cat <<EOF\nrm -rf /\nEOF\nls'), ['cat', 'ls']);
  const seg = parseCommand('echo hi 2>&1 > out.txt')[0];
  assert.deepEqual(seg.redirects, [{ op: '>', target: 'out.txt' }]);
});

test('config install-settings merges permission rules without removing existing ones', async () => {
  const { mergeSettings } = await import('../../plugins/ai-eos/scripts/cmd/config.mjs');
  const template = { permissions: { allow: ['Bash(npm test*)', 'Read'], ask: ['Bash(git push *)'], deny: ['Read(./.env)'] }, sandbox: { enabled: true }, enabledPlugins: { p: true } };
  const current = { permissions: { allow: ['Read', 'Bash(make *)'], deny: [] }, sandbox: { enabled: false }, model: 'x' };
  const merged = mergeSettings(current, template);
  assert.deepEqual(merged.permissions.allow, ['Read', 'Bash(make *)', 'Bash(npm test*)']);
  assert.deepEqual(merged.permissions.ask, ['Bash(git push *)']);
  assert.deepEqual(merged.permissions.deny, ['Read(./.env)']);
  assert.equal(merged.sandbox.enabled, false, 'existing sandbox settings are kept');
  assert.equal(merged.model, 'x');
  assert.equal(merged.enabledPlugins.p, true);
  assert.deepEqual(mergeSettings(merged, template), merged, 'idempotent');
  assert.equal(mergeSettings({}, template, { local: true }).enabledPlugins, undefined, 'local settings get permissions only');
});

test('markRequirementsImplemented rewrites only the Status rows of the given requirements', async () => {
  const { markRequirementsImplemented } = await import('../../plugins/ai-eos/scripts/lib/archive.mjs');
  const text = [
    '# Requirements', '', '```markdown', '## REQ-001 — Example', '| Status | approved |', '```', '',
    '## REQ-001 — Health', '', '| Field | Value |', '|---|---|', '| Status | approved |', '',
    '## REQ-002 — Badge', '', '| Status | approved |', '',
    '## REQ-003 — Deferred thing', '', '| Status | deferred |', '',
  ].join('\n');
  const r = markRequirementsImplemented(text, ['REQ-001', 'REQ-003']);
  assert.deepEqual(r.changed, ['REQ-001', 'REQ-003']);
  assert.match(r.text, /## REQ-001 — Health\n\n\| Field \| Value \|\n\|---\|---\|\n\| Status \| implemented \|/);
  assert.match(r.text, /## REQ-002 — Badge\n\n\| Status \| approved \|/, 'untouched');
  assert.match(r.text, /```markdown\n## REQ-001 — Example\n\| Status \| approved \|/, 'fenced example untouched');
  assert.deepEqual(markRequirementsImplemented(r.text, ['REQ-001']).changed, [], 'idempotent');
});

test('applyConcernPolicy defers only classifier-safe concerns, only in auto mode, only when configured', async () => {
  const { applyConcernPolicy } = await import('../../plugins/ai-eos/scripts/lib/guardctx.mjs');
  const cfg = (concerns) => ({ guards: { concerns } });
  const ask = (tags) => ({ decision: 'ask', reasons: ['r'], tags });
  assert.equal(applyConcernPolicy(ask(['removal']), { config: cfg('classifier'), permissionMode: 'auto' }).decision, null);
  assert.equal(applyConcernPolicy(ask(['p2', 'off_plan']), { config: cfg('classifier'), permissionMode: 'auto' }).deferredToClassifier, true);
  assert.equal(applyConcernPolicy(ask(['removal', 'other']), { config: cfg('classifier'), permissionMode: 'auto' }).decision, 'ask', 'one human concern keeps the prompt');
  assert.equal(applyConcernPolicy(ask(['script']), { config: cfg('classifier'), permissionMode: 'auto' }).decision, 'ask');
  assert.equal(applyConcernPolicy(ask(['governance']), { config: cfg('classifier'), permissionMode: 'auto' }).decision, 'ask');
  assert.equal(applyConcernPolicy(ask(['replan']), { config: cfg('classifier'), permissionMode: 'auto' }).decision, 'ask');
  assert.equal(applyConcernPolicy(ask(['removal']), { config: cfg('classifier'), permissionMode: 'default' }).decision, 'ask');
  assert.equal(applyConcernPolicy(ask(['removal']), { config: cfg('ask'), permissionMode: 'auto' }).decision, 'ask');
  assert.equal(applyConcernPolicy({ decision: 'deny', reasons: ['x'], tags: ['removal'] }, { config: cfg('classifier'), permissionMode: 'auto' }).decision, 'deny');
});

test('glob: ** and * match a filename that contains a newline', () => {
  assert.equal(matchGlob('src/a\nb.js', 'src/**'), true);
  assert.equal(matchGlob('src/dir/a\nb.js', 'src/**'), true);
  assert.equal(matchGlob('src/a\nb.js', 'src/*.js'), true);
  assert.equal(matchGlob('x/a\nb.js', '**/*.js'), true);
  assert.equal(matchGlob('src/a\nb.js', 'src/a?b.js'), true);
  assert.equal(matchGlob('src/a\nb.ts', 'src/*.js'), false);
});
