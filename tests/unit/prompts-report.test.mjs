// `aieos report prompts` and `aieos config install-settings --apply-suggested`: prompts grouped by
// tool + command head + guard tag, allow rules suggested for read-only commands only, and merged into
// the project settings only when the developer passes the flag.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { applySuggested } from '../../plugins/ai-eos/scripts/cmd/config.mjs';
import { buildPromptsReport, commandHead, dedupePrompts, renderPromptsReport, suggestRule } from '../../plugins/ai-eos/scripts/lib/timing.mjs';
import { aieos, cleanup, tempDir, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const msg = (tool) => `Claude needs your permission to use ${tool}`;

const PROMPTS = [
  { at: at(0), type: 'permission_prompt', message: msg('Bash'), agent_type: null },
  { at: at(60), type: 'permission_prompt', message: msg('Bash'), agent_type: 'ai-eos:backend-engineer' },
  { at: at(120), type: 'permission_prompt', message: msg('Bash'), agent_type: null },
  { at: at(180), type: 'permission_prompt', message: msg('Bash'), agent_type: null },
  { at: at(240), type: 'permission_prompt', message: msg('Bash'), agent_type: null },
  { at: at(300), type: 'permission_prompt', message: msg('Read'), agent_type: null },
  // 1.8.0 guard entries carry tool, command and tag themselves.
  { at: at(360), tool: 'Bash', command: 'npm install left-pad', tag: 'p2:dependency_add', message: 'guard ask', agent_type: null },
  { at: at(420), tool: 'Bash', command: 'git status --short', tag: null, message: 'x', agent_type: null },
  { at: at(480), type: 'permission_prompt', message: msg('WebFetch'), agent_type: null },
];
let seq = 0;
const tool = (s, t, summary, agent_type = 'main') => ({ ts: at(s), seq: ++seq, type: 'tool', tool: t, agent_type, summary });
const EVENTS = [
  tool(2, 'Bash', 'git shortlog -sn'),
  tool(61, 'Bash', 'git push origin main', 'ai-eos:backend-engineer'),
  tool(125, 'Bash', 'cd src && git shortlog -e'),
  tool(181, 'Bash', 'rm -rf dist'),
  tool(242, 'Bash', 'cat package.json > copy.json'),
  tool(301, 'Read', 'Read src/a.js'),
];

test('command heads: two words for subcommands, one for argument-taking tools, env and cd stripped', () => {
  assert.equal(commandHead('git log --oneline'), 'git log');
  assert.equal(commandHead('FOO=1 git diff HEAD'), 'git diff');
  assert.equal(commandHead('cd web && npm ls react'), 'npm ls');
  assert.equal(commandHead('cat README.md | head'), 'cat');
  assert.equal(commandHead('ls -la'), 'ls');
  assert.equal(commandHead('gh pr view 12'), 'gh pr view');
  assert.equal(commandHead('node --version'), 'node --version');
  assert.equal(commandHead('./scripts/deploy.sh prod'), 'deploy.sh prod');
  assert.equal(commandHead(''), null);
});

test('rules only for read-only commands and tools; never write, delete, push, deploy or a guard ask', () => {
  const g = (tool, head, samples = [], tag = null) => suggestRule({ tool, head, samples, tag }).rule;
  assert.equal(g('Bash', 'git log', ['git log -5']), 'Bash(git log*)');
  assert.equal(g('PowerShell', 'git status'), 'PowerShell(git status*)');
  assert.equal(g('Bash', 'cat', ['cat a']), 'Bash(cat *)');
  assert.equal(g('Read', null), 'Read');
  for (const head of ['git push', 'rm', 'git commit', 'npm install', 'npm publish', 'kubectl delete', 'terraform apply', 'git reset', 'deploy.sh prod', 'find', 'sed', 'npm test', 'git branch']) {
    assert.equal(g('Bash', head, [`${head} x`]), null, head);
  }
  assert.equal(g('Bash', 'cat', ['cat a > b']), null, 'redirect');
  assert.equal(g('Bash', 'git status', [], 'off_plan'), null, 'guard ask');
  assert.equal(g('Write', null), null);
  assert.equal(g('WebFetch', null), null);
  assert.equal(g('Bash', null), null);
});

test('buildPromptsReport groups by tool, command head and tag, correlating older entries with tool events', () => {
  const r = buildPromptsReport('/nonexistent', { prompts: PROMPTS, events: EVENTS, allowed: new Set(['Bash(git status*)']) });
  assert.equal(r.count, PROMPTS.length);
  const by = Object.fromEntries(r.groups.map((x) => [x.key, x]));
  assert.equal(by['Bash|git shortlog|'].count, 2);
  assert.equal(by['Bash|git shortlog|'].last_seen, at(120));
  assert.equal(by['Bash|git shortlog|'].rule, 'Bash(git shortlog*)');
  assert.deepEqual(by['Bash|git shortlog|'].samples, ['git shortlog -sn', 'cd src && git shortlog -e']);
  assert.equal(by['Bash|git push|'].rule, null);
  assert.deepEqual(by['Bash|git push|'].actors, { 'ai-eos:backend-engineer': 1 });
  assert.equal(by['Bash|rm|'].rule, null);
  assert.equal(by['Bash|cat|'].rule, null, 'the recorded cat wrote a file');
  assert.equal(by['Read||'].rule, 'Read');
  assert.equal(by['Bash|npm install|p2:dependency_add'].rule, null);
  assert.equal(by['Bash|git status|'].already_allowed, true);
  assert.equal(by['WebFetch||'].rule, null);
  assert.deepEqual(r.suggested, ['Bash(git shortlog*)', 'Read']);
  assert.equal(r.groups[0].key, 'Bash|git shortlog|', 'most frequent first');
  const text = renderPromptsReport(r);
  assert.match(text, /suggest allow Bash\(git shortlog\*\)/);
  assert.match(text, /install-settings --auto --apply-suggested/);
  assert.equal(renderPromptsReport({ count: 0, groups: [], suggested: [] }), 'Permission prompts: none recorded.');
});

test('applySuggested dedupes and never adds a rule that is asked or denied', () => {
  const { settings, added } = applySuggested({ permissions: { allow: ['Read'], deny: ['Bash(cat *)'] } }, ['Read', 'Bash(git shortlog*)', 'Bash(git shortlog*)', 'Bash(cat *)']);
  assert.deepEqual(added, ['Bash(git shortlog*)']);
  assert.deepEqual(settings.permissions.allow, ['Read', 'Bash(git shortlog*)']);
});

function seedLog(dir) {
  const dot = path.join(dir, 'engineering', '.ai-eos');
  fs.writeFileSync(path.join(dot, 'prompts.jsonl'), `${PROMPTS.map((p) => JSON.stringify(p)).join('\n')}\nnot json\n`);
  fs.writeFileSync(path.join(dot, 'events.jsonl'), `${EVENTS.map((e) => JSON.stringify(e)).join('\n')}\n`);
}

test('CLI: report prompts [--json], and install-settings --apply-suggested only with the flag', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const home = tempDir('aieos-home-');
  dirs.push(home);
  const env = { HOME: home, USERPROFILE: home };
  seedLog(dir);

  const r = aieos(dir, ['report', 'prompts', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.json.suggested.includes('Bash(git shortlog*)'));
  assert.ok(r.json.suggested.every((rule) => !/push|rm|install|deploy/.test(rule)));
  const human = aieos(dir, ['report', 'prompts']);
  assert.match(human.stdout, /Permission prompts: 9/);

  // Without the flag: behaviour unchanged (template rules only).
  const plain = aieos(dir, ['config', 'install-settings', '--auto', '--json'], { env });
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(plain.json.suggested_added, undefined);
  const settingsFile = path.join(dir, '.claude', 'settings.json');
  assert.ok(!JSON.parse(fs.readFileSync(settingsFile, 'utf8')).permissions.allow.includes('Bash(git shortlog*)'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).permissions.defaultMode, 'auto');

  // With it: the suggested rules are merged once, and reported.
  const applied = aieos(dir, ['config', 'install-settings', '--auto', '--json', '--apply-suggested'], { env });
  assert.equal(applied.code, 0, applied.stderr);
  assert.deepEqual(applied.json.suggested_added, ['Bash(git shortlog*)']);
  const allow = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).permissions.allow;
  assert.equal(allow.filter((x) => x === 'Bash(git shortlog*)').length, 1);
  const again = aieos(dir, ['config', 'install-settings', '--auto', '--apply-suggested'], { env });
  assert.match(again.stdout, /No suggested allow rules to add/);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).permissions.allow.filter((x) => x === 'Bash(git shortlog*)').length, 1);

  // Once allowed, the report says so instead of suggesting it again.
  const after2 = aieos(dir, ['report', 'prompts', '--json']);
  assert.ok(!after2.json.suggested.includes('Bash(git shortlog*)'));
  assert.ok(after2.json.groups.find((g) => g.head === 'git shortlog').already_allowed);
});

test('old logs: each guard ask pairs with the nearest Notification line within 10 s, and the guard line wins', () => {
  const guard = (s, command, extra = {}) => ({ at: at(s), source: 'guard', tool: 'Bash', command, tag: 'p2:dependency_add', decision: 'ask', agent_type: 'main', message: 'confirm', ...extra });
  const note = (s, t = 'Bash', agent_type = null) => ({ at: at(s), type: 'permission_prompt', message: msg(t), agent_type });
  const log = [
    guard(1000, 'npm install a'), note(1001), note(1002), // one pair; the second prompt stays
    guard(1100, 'npm install b'), note(1100.5, 'Read'), note(1109), // Read does not pair; Bash at +9 s does
    guard(1200, 'npm install c'), note(1215), // 15 s apart: no pair
    guard(1300, 'npm install d', { decision: 'park', parked: 'D-001' }), note(1301), // a park is no prompt
    guard(1400, 'npm install e', { agent_type: 'ai-eos:backend-engineer' }), note(1401, 'Bash', 'ai-eos:frontend-engineer'), note(1402, 'Bash', 'ai-eos:backend-engineer'),
    note(1499), guard(1500, 'npm install f'), // the Notification may come first
  ];
  const { prompts, duplicates } = dedupePrompts(log);
  assert.equal(duplicates, 4);
  assert.deepEqual(prompts.map((p) => `${p.source || 'note'}@${(Date.parse(p.at) - T0) / 1000}`), [
    'guard@1000', 'note@1002', 'guard@1100', 'note@1100.5', 'guard@1200', 'note@1215', 'guard@1300', 'note@1301',
    'guard@1400', 'note@1401', 'guard@1500',
  ]);

  const r = buildPromptsReport('/nonexistent', { prompts: log, events: [], allowed: new Set() });
  assert.equal(r.count, log.length - 4);
  assert.equal(r.duplicates, 4);
  const dep = r.groups.find((g) => g.key === 'Bash|npm install|p2:dependency_add');
  assert.equal(dep.count, 6, 'every guard line is kept and counted');
  assert.match(renderPromptsReport(r), /4 duplicate Notification line\(s\) of guard asks not counted/);
  assert.equal(buildPromptsReport('/nonexistent', { prompts: PROMPTS, events: EVENTS, allowed: new Set() }).duplicates, 0, 'nothing to pair');
});
