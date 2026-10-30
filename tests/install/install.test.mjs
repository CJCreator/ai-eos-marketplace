// Installation, upgrade and rollback through a real git marketplace (smart HTTP), in an
// isolated CLAUDE_CONFIG_DIR so the developer's own Claude Code configuration is untouched.
// Follows the commands documented in docs/installation.md. Makes no model calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import { spawn } from 'node:child_process';
import { cleanup, REPO, tempDir } from '../helpers/env.mjs';
import { claudeAvailable as hasClaude, runClaude } from '../helpers/claude.mjs';

// The git server must run in its own process: spawnSync(claude) blocks this event loop.
function startGitServerProcess(root) {
  const child = spawn(process.execPath, [path.join(REPO, 'tests', 'helpers', 'git-http-server.mjs'), root, '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => {
      const m = /on (\d+)/.exec(String(d));
      if (m) resolve({ port: Number(m[1]), close: async () => child.kill() });
    });
    child.on('error', reject);
  });
}

const claudeAvailable = hasClaude();
let serverRoot;
let repoDir;
let configDir;
let git;
let base;

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout: 180000, input: '', ...opts });
}
function claude(...args) {
  const r = runClaude(args, { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, timeout: 180000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
function installed() {
  const r = claude('plugin', 'list', '--json');
  return JSON.parse(r.out.slice(r.out.indexOf('['))).filter((p) => p.id === 'ai-eos@ai-eos-marketplace').map((p) => p.version);
}
function gitIn(...args) {
  const r = sh('git', ['-c', 'user.name=release-bot', '-c', 'user.email=release@example.com', ...args], { cwd: repoDir });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
function setVersion(v) {
  for (const rel of ['plugins/ai-eos/.claude-plugin/plugin.json', '.claude-plugin/marketplace.json']) {
    const file = path.join(repoDir, rel);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"version": "\d+\.\d+\.\d+"/g, `"version": "${v}"`));
  }
}

describe('team installation via git marketplace', { skip: !claudeAvailable && 'claude CLI not available' }, () => {
  before(async () => {
    serverRoot = tempDir('aieos-git-');
    repoDir = path.join(serverRoot, 'ai-eos-marketplace');
    fs.cpSync(REPO, repoDir, { recursive: true, filter: (src) => !/[\\/](\.git|tests|node_modules)([\\/]|$)/.test(path.relative(REPO, src) ? src.slice(REPO.length) : '') });
    sh('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
    setVersion('1.0.0');
    gitIn('add', '-A');
    gitIn('commit', '-qm', 'release 1.0.0');
    gitIn('tag', 'v1.0.0');
    configDir = tempDir('aieos-claude-config-');
    git = await startGitServerProcess(serverRoot);
    base = `http://127.0.0.1:${git.port}/ai-eos-marketplace/.git`;
  });
  after(async () => {
    await git?.close();
    cleanup(configDir);
    cleanup(serverRoot);
  });

  test('install: marketplace add + plugin install (user scope)', () => {
    const add = claude('plugin', 'marketplace', 'add', base);
    assert.equal(add.code, 0, add.out);
    const inst = claude('plugin', 'install', 'ai-eos@ai-eos-marketplace', '--scope', 'user');
    assert.equal(inst.code, 0, inst.out);
    assert.deepEqual(installed(), ['1.0.0']);
    const cache = path.join(configDir, 'plugins', 'cache', 'ai-eos-marketplace', 'ai-eos', '1.0.0');
    for (const rel of ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'scripts/aieos.mjs', 'agents/backend-engineer.md', 'skills/run/SKILL.md', 'LICENSE']) {
      assert.ok(fs.existsSync(path.join(cache, rel)), `installed copy has ${rel}`);
    }
    assert.ok(!fs.existsSync(path.join(cache, 'tests')), 'test fixtures are not distributed');
  });

  test('upgrade: a new version on main reaches developers via marketplace update + plugin update', () => {
    setVersion('1.0.1');
    gitIn('commit', '-qam', 'release 1.0.1');
    gitIn('tag', 'v1.0.1');
    assert.equal(claude('plugin', 'marketplace', 'update', 'ai-eos-marketplace').code, 0);
    const up = claude('plugin', 'update', 'ai-eos@ai-eos-marketplace');
    assert.equal(up.code, 0, up.out);
    assert.match(up.out, /1\.0\.0 to 1\.0\.1/);
    assert.deepEqual(installed(), ['1.0.1']);
  });

  test('rollback: reverting main to the previous release downgrades on update', () => {
    gitIn('reset', '-q', '--hard', 'v1.0.0');
    assert.equal(claude('plugin', 'marketplace', 'update', 'ai-eos-marketplace').code, 0);
    const down = claude('plugin', 'update', 'ai-eos@ai-eos-marketplace');
    assert.equal(down.code, 0, down.out);
    assert.deepEqual(installed(), ['1.0.0']);
  });

  test('pinning: a marketplace pinned to a tag installs exactly that release', () => {
    gitIn('reset', '-q', '--hard', 'v1.0.1');
    assert.equal(claude('plugin', 'marketplace', 'remove', 'ai-eos-marketplace').code, 0);
    assert.deepEqual(installed(), [], 'removing a marketplace uninstalls its plugins');
    assert.equal(claude('plugin', 'marketplace', 'add', `${base}#v1.0.0`).code, 0);
    assert.equal(claude('plugin', 'install', 'ai-eos@ai-eos-marketplace', '--scope', 'user').code, 0);
    assert.deepEqual(installed(), ['1.0.0'], 'pinned to v1.0.0 although main is at 1.0.1');
  });

  test('uninstall leaves no enabled plugin behind', () => {
    const r = claude('plugin', 'uninstall', 'ai-eos@ai-eos-marketplace', '--scope', 'user');
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(installed(), []);
  });
});
