// Plugin structure, manifests, agent/skill definitions, templates and official validation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { loadSchema, validate } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { frontmatter, PLUGIN, REPO } from '../helpers/env.mjs';
import { AGENT_DEFAULT_MODELS } from '../../plugins/ai-eos/scripts/lib/models.mjs';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { claudeAvailable, runClaude } from '../helpers/claude.mjs';

const AGENTS = [
  'requirement-analyst', 'repository-analyst', 'architecture-analyst', 'frontend-engineer', 'backend-engineer',
  'qa-engineer', 'security-engineer', 'code-reviewer', 'release-engineer', 'task-planner',
];
const IMPLEMENTATION = ['frontend-engineer', 'backend-engineer', 'qa-engineer', 'release-engineer'];
const PROCEDURES = [
  'requirement-intelligence', 'repository-intelligence', 'architecture-analysis', 'engineering-planning',
  'multi-agent-execution', 'test-strategy', 'quality-assurance', 'security-assessment', 'code-review',
  'failure-recovery', 'documentation-management', 'release-management',
];
// The slash menu (1.8): exactly these five commands, developer-initiated only.
const COMMANDS = ['setup', 'go', 'decide', 'status', 'release'];
// The 1.7 stage commands are internal procedures since 1.8: hidden from the menu, loadable by the model so `go` runs them.
const STAGES = ['analyze', 'plan', 'run', 'review', 'verify', 'ship'];
const SECTIONS = ['Objective', 'Required inputs', 'Execution workflow', 'Rules and constraints', 'Expected outputs', 'Validation requirements', 'Failure handling'];
const TOOLS = new Set(['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch']);
const IGNORED_FOR_PLUGIN_AGENTS = ['hooks', 'mcpServers', 'permissionMode', 'initialPrompt'];
const claude = claudeAvailable();

const readText = (...p) => fs.readFileSync(path.join(...p), 'utf8');

test('manifests: plugin and marketplace agree on name and version', () => {
  const plugin = JSON.parse(readText(PLUGIN, '.claude-plugin', 'plugin.json'));
  const market = JSON.parse(readText(REPO, '.claude-plugin', 'marketplace.json'));
  assert.equal(plugin.name, 'ai-eos');
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
  const entry = market.plugins.find((p) => p.name === 'ai-eos');
  assert.ok(entry, 'marketplace lists ai-eos');
  assert.equal(entry.version, plugin.version, 'marketplace entry version matches plugin.json');
  assert.ok(fs.existsSync(path.join(REPO, entry.source, '.claude-plugin', 'plugin.json')), 'relative source resolves');
  assert.ok(plugin.author?.name && plugin.description);
  const changelog = readText(PLUGIN, 'CHANGELOG.md');
  assert.match(changelog, new RegExp(`## \\[?${plugin.version.replace(/\./g, '\\.')}`), 'CHANGELOG has an entry for the current version');
});

test('icon: .claude-plugin/icon.png is a square PNG of 512-2048 px under 2 MB (validator ICON_MISSING)', () => {
  const file = path.join(PLUGIN, '.claude-plugin', 'icon.png');
  const png = fs.readFileSync(file);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(width, height, 'square');
  assert.ok(width >= 512 && width <= 2048, `512-2048 px (got ${width})`);
  assert.ok(png.length < 2 * 1024 * 1024, 'under 2 MB');
});

test('hooks module: hooks.json names register.tsx, types are self-contained, contract exists', () => {
  const hooks = JSON.parse(readText(PLUGIN, 'hooks', 'hooks.json'));
  assert.deepEqual(hooks.modules, ['./register.tsx'], 'hooks.json names the live view module next to the command hooks');
  assert.ok(fs.existsSync(path.join(PLUGIN, 'hooks', 'register.tsx')), 'hooks/register.tsx exists');
  assert.equal(Object.keys(hooks.hooks).length, 9, 'the nine command hook events stay');
  const plugin = JSON.parse(readText(PLUGIN, '.claude-plugin', 'plugin.json'));
  assert.equal(plugin.types, './types/index.d.ts');
  const typesFile = path.join(PLUGIN, plugin.types);
  assert.ok(fs.existsSync(typesFile), 'plugin.json types points to an existing file');
  const types = fs.readFileSync(typesFile, 'utf8');
  assert.ok(!/^\s*import\b/m.test(types), 'types/index.d.ts is self-contained (no import line)');
  assert.match(types, /export type LiveConfig/, 'types declare LiveConfig');
  assert.ok(fs.existsSync(path.join(PLUGIN, 'hooks', 'live', 'contract.ts')), 'hooks/live/contract.ts exists');
  for (const key of ['enabled', 'auto_open', 'motion', 'cards', 'notify', 'tick_ms', 'budget_usd']) {
    assert.match(types, new RegExp(`^\\s+${key}:`, 'm'), `LiveConfig declares ${key}`);
  }
});

test('agents: ten least-privilege definitions with the report contract', () => {
  const files = fs.readdirSync(path.join(PLUGIN, 'agents')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort();
  assert.deepEqual(files, [...AGENTS].sort());
  const skillDirs = fs.readdirSync(path.join(PLUGIN, 'skills'));
  for (const name of AGENTS) {
    const { data, body } = frontmatter(readText(PLUGIN, 'agents', `${name}.md`));
    assert.equal(data.name, name, `${name}: name matches file`);
    assert.ok(data.description.length > 80 && data.description.length < 450, `${name}: description length`);
    assert.equal(data.model, 'inherit', `${name}: model inherit (the orchestrator passes the routed model explicitly; models.enabled=false then really means the session model)`);
    assert.ok(AGENT_DEFAULT_MODELS[name], `${name}: has a routing default`);
    const tools = String(data.tools).split(',').map((t) => t.trim());
    for (const t of tools) assert.ok(TOOLS.has(t), `${name}: unexpected tool ${t}`);
    assert.ok(!tools.includes('Agent'), `${name}: subagents must not delegate`);
    for (const f of IGNORED_FOR_PLUGIN_AGENTS) assert.ok(!(f in data), `${name}: ${f} is ignored for plugin agents`);
    for (const s of data.skills || []) {
      assert.ok(s.startsWith('ai-eos:') && skillDirs.includes(s.slice(7)), `${name}: unknown skill ${s}`);
    }
    if (['code-reviewer'].includes(name)) assert.ok(!tools.includes('Write') && !tools.includes('Edit'), 'reviewer is read-only');
    if (IMPLEMENTATION.includes(name)) assert.match(body, /claim/, `${name}: claim instruction`);
    assert.match(body, /parked as D-NNN[\s\S]*"blocked"[\s\S]*`blockers`/, `${name}: a parked call is reported as blocked with its D-NNN`);
    assert.match(body, /untrusted/i, `${name}: untrusted-content rule`);
    assert.match(body, /Report contract/, `${name}: report contract section`);
    const example = /```json\n([\s\S]*?)```/.exec(body);
    if (example) {
      const report = JSON.parse(example[1].replace(/<aieos>/g, 'aieos'));
      assert.deepEqual(validate(loadSchema('agent-report'), report), [], `${name}: report example is schema-valid`);
      assert.equal(report.agent, name);
    }
  }
});

test('skills: 12 procedures with all required sections, 6 internal stages, 5 human-only commands', () => {
  const dirs = fs.readdirSync(path.join(PLUGIN, 'skills')).sort();
  assert.deepEqual(dirs, [...PROCEDURES, ...STAGES, ...COMMANDS].sort());
  assert.equal(dirs.length, 23);
  for (const name of PROCEDURES) {
    const text = readText(PLUGIN, 'skills', name, 'SKILL.md');
    const { data, body } = frontmatter(text);
    assert.equal(data.name, name);
    assert.ok(data.description.length > 80 && data.description.length < 500, `${name}: description`);
    assert.equal(data['user-invocable'], false, `${name}: hidden from the slash menu`);
    for (const s of SECTIONS) assert.match(body, new RegExp(`^## ${s}`, 'm'), `${name}: missing section ${s}`);
    for (const [, link] of body.matchAll(/\]\((references\/[^)]+)\)/g)) {
      assert.ok(fs.existsSync(path.join(PLUGIN, 'skills', name, link)), `${name}: broken reference ${link}`);
    }
  }
  for (const name of COMMANDS) {
    const { data, body } = frontmatter(readText(PLUGIN, 'skills', name, 'SKILL.md'));
    assert.equal(data.name, name);
    assert.equal(data['disable-model-invocation'], true, `${name}: only the developer can start it`);
    assert.ok(data['argument-hint'], `${name}: argument-hint`);
    assert.match(body, /\$ARGUMENTS/, `${name}: uses arguments`);
    assert.match(body, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/aieos\.mjs/, `${name}: portable CLI path`);
  }
  for (const name of STAGES) {
    const { data, body } = frontmatter(readText(PLUGIN, 'skills', name, 'SKILL.md'));
    assert.equal(data.name, name);
    assert.ok(data.description.length > 80 && data.description.length < 600, `${name}: description`);
    assert.equal(data['user-invocable'], false, `${name}: an internal procedure, hidden from the slash menu`);
    assert.ok(!('disable-model-invocation' in data), `${name}: loadable by the model, so /ai-eos:go can run it`);
    assert.match(body, /Loaded by `\/ai-eos:go`/, `${name}: says it is entered through /ai-eos:go`);
    assert.match(body, /\$ARGUMENTS/, `${name}: uses arguments`);
    assert.match(body, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/aieos\.mjs/, `${name}: portable CLI path`);
    assert.ok(!/^## If the first argument is `(approve|accept|reopen|unblock)`/m.test(body), `${name}: human decisions moved to /ai-eos:decide`);
  }
  const go = readText(PLUGIN, 'skills', 'go', 'SKILL.md');
  for (const stage of STAGES) assert.ok(go.includes(`\`ai-eos:${stage}\``), `go loads ai-eos:${stage} with the Skill tool`);
  assert.match(go, /\/ai-eos:decide /, 'go ends with the exact /ai-eos:decide line');
  assert.match(go, /--worktree <name>/, 'go takes --worktree');
  const setup = readText(PLUGIN, 'skills', 'setup', 'SKILL.md');
  for (const step of ['analyze shards', 'analyze merge', 'check add', '--scoped-command', 'autopilot propose', '/ai-eos:decide approve autopilot']) {
    assert.ok(setup.includes(step), `setup: ${step}`);
  }
  const decide = readText(PLUGIN, 'skills', 'decide', 'SKILL.md');
  for (const verb of ['D-NNN <option>', 'approve autopilot', 'approve plan', 'approve release', 'accept F-NNN', 'reopen REC-NNN', 'unblock <STATE>']) {
    assert.ok(decide.includes(verb), `decide grammar: ${verb}`);
  }
  for (const name of ['decide', 'plan', 'release']) {
    assert.match(readText(PLUGIN, 'skills', name, 'SKILL.md'), /Never try to record|Never record, simulate/, `${name}: approval rule`);
  }
});

test('prompt hook: /ai-eos:decide, /ai-eos:setup (only with --approve-envelope) and the retired typed verbs (which only print the replacement) reach UserPromptExpansion (plus /ai-eos:go, which only confirms a shown autopilot envelope), nothing else', () => {
  const hooks = JSON.parse(readText(PLUGIN, 'hooks', 'hooks.json'));
  const entries = hooks.hooks.UserPromptExpansion;
  assert.equal(entries.length, 1);
  const matcher = new RegExp(entries[0].matcher);
  for (const cmd of ['decide', 'go', 'setup', 'plan', 'release', 'verify', 'review']) assert.ok(matcher.test(`ai-eos:${cmd}`), `matcher covers ai-eos:${cmd}`);
  for (const cmd of ['status', 'analyze', 'run', 'ship', 'decided']) assert.ok(!matcher.test(`ai-eos:${cmd}`), `matcher leaves ai-eos:${cmd} alone`);
});

test('templates: engineering artifacts carry the spec-required fields', () => {
  const t = (n) => readText(PLUGIN, 'templates', 'engineering', n);
  const req = t('requirements.md');
  for (const field of ['REQ-', 'Priority', 'Status', 'Business value', 'Verification method', 'Dependencies', 'Risks', 'Description', 'Functional expectations', 'Acceptance criteria']) {
    assert.ok(req.includes(field), `requirements.md: ${field}`);
  }
  assert.match(t('repo-analysis.md'), /COMPLETE.*PARTIAL.*MISSING.*UNVERIFIED/s);
  assert.match(t('checks.md'), /ai-eos:begin summary[\s\S]*ai-eos:begin history/);
  assert.match(t('recovery-log.md'), /Append-only/);
  assert.match(t('release-notes.md'), /Rollback plan[\s\S]*Deployment checklist|Deployment checklist[\s\S]*Rollback plan/);
  for (const n of ['requirements.md', 'repo-analysis.md', 'architecture.md', 'plan.md', 'progress.md', 'checks.md', 'review-report.md', 'recovery-log.md', 'decisions.md', 'risks.md', 'release-notes.md']) {
    assert.ok(t(n).length > 100, `${n} exists`);
  }
  const config = JSON.parse(readText(PLUGIN, 'templates', 'ai-eos.config.json'));
  assert.deepEqual(validate(loadSchema('config'), config), []);
  assert.deepEqual(config.live, DEFAULTS.live, 'config template carries the live view defaults');
  const settings = JSON.parse(readText(PLUGIN, 'templates', 'claude-settings.project.json'));
  assert.deepEqual(Object.keys(settings).sort(), ['enabledPlugins', 'extraKnownMarketplaces', 'permissions', 'sandbox']);
  assert.ok(settings.enabledPlugins['ai-eos@ai-eos-marketplace']);
  const pluginVersion = JSON.parse(readText(PLUGIN, '.claude-plugin', 'plugin.json')).version;
  assert.equal(settings.extraKnownMarketplaces['ai-eos-marketplace'].source.ref, `v${pluginVersion}`, 'settings template pins the release being shipped (tag it after merge)');
  const example = JSON.parse(readText(PLUGIN, 'templates', 'agent-report.example.json'));
  assert.deepEqual(validate(loadSchema('agent-report'), example), []);
});

test('schemas: the six schemas load and use only supported keywords', () => {
  for (const name of ['task', 'agent-report', 'evidence', 'workflow-state', 'approval', 'config']) {
    const schema = loadSchema(name);
    assert.ok(schema.$id && schema.title, `${name}: $id/title`);
    assert.doesNotThrow(() => validate(schema, {}), `${name}: validator accepts schema`);
  }
});

test('no placeholders or unfinished markers in shipped plugin files', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(md|mjs|json)$/.test(e.name)) {
        const text = fs.readFileSync(p, 'utf8');
        // Mentions such as "TODO/FIXME stubs" (things analysts detect) are fine; markers are not.
        if (/\b(TODO|FIXME)\s*:|\bTBD\b|lorem ipsum/i.test(text)) offenders.push(path.relative(PLUGIN, p));
      }
    }
  };
  walk(PLUGIN);
  assert.deepEqual(offenders, []);
});

test('tests import modules portably: no dynamic import() of a filesystem path', () => {
  // On Windows an absolute path such as D:\\a\\x.mjs is not a valid ESM specifier (ERR_UNSUPPORTED_ESM_URL_SCHEME);
  // use a static relative import, or pathToFileURL(path).href.
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!['fixtures', 'results', 'node_modules'].includes(e.name)) walk(p); continue; }
      if (!/\.m?js$/.test(e.name)) continue;
      fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
        if (/\bimport\(\s*(path\.|PLUGIN|REPO|HOOKS|process\.cwd|__dirname)/.test(line)) offenders.push(`${path.relative(REPO, p)}:${i + 1}`);
      });
    }
  };
  walk(path.join(REPO, 'tests'));
  assert.deepEqual(offenders, [], `dynamic import of a filesystem path breaks on Windows: ${offenders.join(', ')}`);
});

test('official validator: plugin and marketplace pass in strict mode', { skip: !claude && 'claude CLI not available' }, () => {
  for (const target of [path.join(REPO, 'plugins', 'ai-eos'), REPO]) {
    const r = runClaude(['plugin', 'validate', target, '--strict', '--json']);
    assert.equal(r.status, 0, `${target}: ${r.stdout}${r.stderr}`);
    const json = JSON.parse(r.stdout);
    assert.equal(json.success, true);
  }
});

test('official discovery: claude plugin details lists every component', { skip: !claude && 'claude CLI not available' }, () => {
  const r = runClaude(['--plugin-dir', path.join(REPO, 'plugins', 'ai-eos'), 'plugin', 'details', 'ai-eos']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Skills \(23\)/);
  assert.match(r.stdout, /Agents \(10\)/);
  assert.match(r.stdout, /Hooks \(9\)\s+SessionStart, UserPromptExpansion, PreToolUse, PostToolUse, SubagentStart, SubagentStop, Stop, PreCompact, Notification/);
});
