// G1: autopilot envelope cases: plain registry installs under an empty allowlist, scoped deletes and discards,
// merged-branch deletes, removal of packages this workflow added, and the never-list additions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { NEVER_TAGS } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { NEVER_CATEGORIES, insideEnvelope } from '../../plugins/ai-eos/scripts/lib/guardctx.mjs';
import { aieos, cleanup, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const AP = (over = {}) => ({
  enabled: true, allowed_paths: ['src/**', 'test/**', 'docs/**'], forbidden_paths: ['.github/**', '**/package-lock.json'],
  p2: { allow: ['dependency_add'], ecosystems: ['npm'], dependency_allowlist: [], ...(over.p2 || {}) }, max_tasks: 12, max_estimate_minutes: 180,
});
const TASKS = [{ task_id: 'BE-001', files_owned: ['src/server/**', 'test/api*.test.js'] }];
const dep = (packages, extra = {}) => ({ category: 'p2:dependency_add', reason: 'x', packages, ecosystem: 'npm', manager: 'npm', ...extra });
const inside = (concern, ap = AP(), opts = {}) => insideEnvelope(concern, ap, { tasks: TASKS, ...opts });

describe('G1: dependency_add with an empty allowlist', () => {
  for (const [cmd, pkgs] of [['npm i -D vitest', ['vitest']], ['pnpm add zod', ['zod']], ['npm install @types/node', ['@types/node']]]) {
    test(`allows ${cmd}`, () => assert.equal(inside(dep(pkgs), AP(), { command: cmd }), true));
  }
  for (const [cmd, pkgs] of [
    ['npm i -g x', ['x']], ['npm i --global x', ['x']], ['sudo npm i x', ['x']], ['npm i github:x/y', ['github:x/y']], ['npm i x/y', ['x/y']],
    ['npm i ./local.tgz', ['./local.tgz']], ['npm i https://e.com/a.tgz', ['https://e.com/a.tgz']], ['npm i file:../x', ['file:../x']], ['npm i ../x', ['../x']],
  ]) {
    test(`parks ${cmd}`, () => assert.equal(inside(dep(pkgs), AP(), { command: cmd }), false));
  }
  test('parks an ecosystem that is not allowed, and a command that is not visible', () => {
    assert.equal(inside(dep(['requests'], { ecosystem: 'pypi', manager: 'pip' }), AP(), { command: 'pip install requests' }), false);
    assert.equal(inside(dep(['zod']), AP(), { command: null }), false);
  });
  test('a non-empty allowlist still restricts', () => {
    const ap = AP({ p2: { dependency_allowlist: ['lodash*'] } });
    assert.equal(inside(dep(['lodash']), ap, { command: 'npm i lodash' }), true);
    assert.equal(inside(dep(['zod']), ap, { command: 'npm i zod' }), false);
  });
});

describe('G1: dependency_remove only for packages this workflow added', () => {
  const rm = { category: 'p2:dependency_remove', reason: 'x', packages: ['zod'], ecosystem: 'npm', manager: 'npm' };
  test('allowed when recorded, parked otherwise', () => {
    assert.equal(inside(rm, AP(), { added: ['zod'] }), true);
    assert.equal(inside(rm, AP(), { added: [] }), false);
    assert.equal(inside(rm, AP({ p2: { dependency_allowlist: ['lodash*'] } }), { added: ['zod'] }), false);
  });
});

describe('G1: bulk_delete, git_discard and branch delete', () => {
  const c = (category, paths, extra = {}) => ({ category, reason: 'x', paths, ...extra });
  test('owned literal in-project paths are inside the envelope', () => {
    assert.equal(inside(c('bulk_delete', ['src/server/routes'])), true);
    assert.equal(inside(c('git_discard', ['src/server/a.js'])), true);
  });
  test('no paths, unowned, wildcard, root and forbidden paths still park', () => {
    for (const x of [null, [], ['src'], ['src/other/a.js'], ['src/server/*.js'], ['.'], ['../x'], ['/etc'], ['.github/x.yml']]) {
      assert.equal(inside(c('bulk_delete', x)), false, JSON.stringify(x));
      assert.equal(inside(c('git_discard', x)), false, JSON.stringify(x));
    }
  });
  test('a branch delete needs a merged, unprotected branch', () => {
    assert.equal(inside(c('git_branch_delete', null, { reason: 'Deleting merged branch feature.' })), true);
    assert.equal(inside(c('git_branch_delete', null, { merged: true })), true);
    assert.equal(inside(c('git_branch_delete', null, { reason: 'Force-deleting a branch.' })), false);
    assert.equal(inside(c('git_branch_delete', null, { reason: 'Deleting merged branch main (protected).' })), false);
  });
});

describe('G1: never-list additions', () => {
  test('git_config, git_remote and replan are in both lists', () => {
    for (const k of ['git_config', 'git_remote', 'replan']) {
      assert.ok(NEVER_CATEGORIES.has(k), `NEVER_CATEGORIES ${k}`);
      assert.ok(NEVER_TAGS.includes(k), `NEVER_TAGS ${k}`);
    }
    for (const k of NEVER_TAGS) assert.ok(NEVER_CATEGORIES.has(k), `${k} is in NEVER_TAGS but not NEVER_CATEGORIES`);
  });
});

describe('G1: hook round trip', () => {
  test('an auto-allowed install leaves an FYI note; a global install is parked', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    const config = readJson(dir, 'engineering/ai-eos.config.json');
    write(dir, 'engineering/ai-eos.config.json', { ...config, require_plan_approval: false, autopilot: AP() });
    aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
    const decide = hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: 'approve autopilot' });
    assert.match(decide.json?.systemMessage || '', /autopilot policy approved/);
    const bash = (command) => hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command } });
    const ok = bash('npm i -D vitest');
    assert.notEqual(ok.json?.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(ok.json));
    assert.match(read(dir, 'engineering/.ai-eos/autopilot-notes.jsonl'), /"packages":\["vitest"\]/);
    const bad = bash('npm i -g vitest');
    assert.notEqual(bad.json?.hookSpecificOutput?.permissionDecision, 'allow');
    const notes = fs.readFileSync(path.join(dir, 'engineering/.ai-eos/autopilot-notes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(!notes.some((n) => /\s(-g|--global)(\s|$)/.test(n.command || '')), 'the global install left no FYI note');
  });
});
