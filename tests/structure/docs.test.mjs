// Documentation deliverables: required files, README sections, resolvable relative links.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PLUGIN, REPO } from '../helpers/env.mjs';

const DOCS = [
  'architecture', 'installation', 'developer-guide', 'agent-guide', 'skills-guide', 'hooks-guide', 'governance',
  'security', 'troubleshooting', 'release-management',
];
const README_SECTIONS = [
  'Overview', 'Architecture', 'Features', 'Prerequisites', 'Installation', 'Commands', 'Agents', 'Workflow',
  'Configuration', 'Usage examples', 'Known limitations', 'Troubleshooting', 'Contributing',
];

function markdownFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return ['node_modules', '.git', 'fixtures', '.tmp'].includes(e.name) ? [] : markdownFiles(p);
    return e.name.endsWith('.md') ? [p] : [];
  });
}

test('all ten documentation deliverables exist with substance', () => {
  for (const d of DOCS) {
    const file = path.join(PLUGIN, 'docs', `${d}.md`);
    assert.ok(fs.existsSync(file), `docs/${d}.md`);
    assert.ok(fs.readFileSync(file, 'utf8').length > 1500, `docs/${d}.md is substantive`);
  }
});

test('README covers every required section', () => {
  const readme = fs.readFileSync(path.join(PLUGIN, 'README.md'), 'utf8');
  for (const s of README_SECTIONS) assert.match(readme, new RegExp(`^## ${s}`, 'm'), `README section ${s}`);
});

test('relative links in Markdown resolve', () => {
  const broken = [];
  for (const file of [...markdownFiles(PLUGIN), path.join(REPO, 'README.md')]) {
    const text = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const clean = target.split('#')[0];
      if (!fs.existsSync(path.resolve(path.dirname(file), clean))) broken.push(`${path.relative(REPO, file)} -> ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});

test('CHANGELOG top entry is the plugin version and the live view is documented', () => {
  const version = JSON.parse(fs.readFileSync(path.join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8')).version;
  const changelog = fs.readFileSync(path.join(PLUGIN, 'CHANGELOG.md'), 'utf8');
  const top = /^## \[(\d+\.\d+\.\d+)\]/m.exec(changelog);
  assert.equal(top?.[1], version, 'the first CHANGELOG entry is the shipped version');
  const docs = (name) => fs.readFileSync(path.join(PLUGIN, 'docs', `${name}.md`), 'utf8');
  assert.match(docs('hooks-guide'), /^## Hooks module \(live view\)/m);
  for (const hook of ['ui.render', 'turn.complete', 'command.run', 'ui.close', 'tool.call']) assert.ok(docs('hooks-guide').includes(hook), `hooks guide mentions ${hook}`);
  assert.match(docs('troubleshooting'), /\/ai-eos-live open/);
  assert.match(docs('troubleshooting'), /live\.motion/);
  assert.match(docs('developer-guide'), /claude plugin test/);
  for (const t of ['state', 'task', 'dispatch', 'report', 'lock', 'check', 'recovery', 'prompt', 'tool', 'progress', 'archive', 'usage']) {
    assert.match(docs('developer-guide'), new RegExp(`^\\| \`${t}\` \\|`, 'm'), `developer guide lists the ${t} event`);
  }
  for (const file of [path.join(PLUGIN, 'README.md'), path.join(REPO, 'README.md')]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^## Live view/m, `${path.relative(REPO, file)} has a Live view section`);
    assert.ok(text.includes('/ai-eos-live'), `${path.relative(REPO, file)} names /ai-eos-live`);
  }
});

test('1.9 unattended operation is documented: notify, reply codes, budget, all-features inbox, speculative, live proof', () => {
  const read = (...p) => fs.readFileSync(path.join(PLUGIN, ...p), 'utf8');
  const guide = read('docs', 'developer-guide.md');
  assert.match(guide, /^## Unattended operation \(1\.9\)/m);
  for (const s of ['url_env', '"on": ["decision", "blocked", "completed", "overdue", "budget"]', '/ai-eos:decide D-003 allow 7F2K', 'budget reached', 'raise 20', 'inbox --all-features', '`speculative`', 'ANTHROPIC_API_KEY']) {
    assert.ok(guide.includes(s), `developer guide documents ${s}`);
  }
  const governance = read('docs', 'governance.md');
  assert.match(governance, /^## Notifications and remote answers \(1\.9\)/m);
  assert.match(governance, /^## Budget \(1\.9\)/m);
  assert.match(read('skills', 'decide', 'SKILL.md'), /<option> <CODE>/);
  assert.match(read('skills', 'decide', 'SKILL.md'), /raise <usd>/);
  assert.match(read('skills', 'status', 'SKILL.md'), /inbox --all-features/);
  assert.match(read('skills', 'go', 'SKILL.md'), /budget reached/);
  for (const name of ['decide', 'plan', 'release', 'review', 'verify']) {
    assert.ok(!/deprecated alias/.test(read('skills', name, 'SKILL.md')), `${name}: the 1.7 verbs are retired, not aliases`);
  }
});

test('documented CLI commands exist in the engine', () => {
  const help = fs.readFileSync(path.join(PLUGIN, 'scripts', 'lib', 'cli.mjs'), 'utf8');
  const guide = fs.readFileSync(path.join(PLUGIN, 'docs', 'developer-guide.md'), 'utf8');
  for (const cmd of ['init', 'detect', 'trace', 'plan', 'tasks', 'lock', 'claim', 'task', 'integrate', 'check', 'gate', 'recovery', 'finding', 'release', 'approval', 'checkpoint', 'completion-report', 'scan']) {
    assert.ok(help.includes(`  ${cmd}: '../cmd/`) || help.includes(`'${cmd}': '../cmd/`), `engine has ${cmd}`);
    assert.ok(guide.includes(cmd), `developer guide mentions ${cmd}`);
  }
});
