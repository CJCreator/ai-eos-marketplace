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

test('documented CLI commands exist in the engine', () => {
  const help = fs.readFileSync(path.join(PLUGIN, 'scripts', 'lib', 'cli.mjs'), 'utf8');
  const guide = fs.readFileSync(path.join(PLUGIN, 'docs', 'developer-guide.md'), 'utf8');
  for (const cmd of ['init', 'detect', 'trace', 'plan', 'tasks', 'lock', 'claim', 'task', 'integrate', 'check', 'gate', 'recovery', 'finding', 'release', 'approval', 'checkpoint', 'completion-report', 'scan']) {
    assert.ok(help.includes(`  ${cmd}: '../cmd/`) || help.includes(`'${cmd}': '../cmd/`), `engine has ${cmd}`);
    assert.ok(guide.includes(cmd), `developer guide mentions ${cmd}`);
  }
});
