// 1.9.1: first contact (SessionStart in a repository without a workspace) and `config install-settings --check`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { aieos, cleanup, hook, readJson, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const mk = (opts) => { const d = tempProject('node-web', opts); dirs.push(d); return d; };
const start = (dir) => hook('session-start', { cwd: dir, hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' });
const ctx = (r) => r.json?.hookSpecificOutput?.additionalContext ?? '';

describe('session-start first contact', () => {
  test('git repository without a workspace: one short block', () => {
    const dir = mk({ init: false });
    const r = start(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(ctx(r), /no AI-EOS workspace yet\. Run \/ai-eos:setup once/);
    assert.match(ctx(r), /\/ai-eos:go <request>/);
    assert.match(ctx(r), /allow list not installed/);
    assert.ok(ctx(r).split('\n').length <= 3);
  });
  test('permissions installed are reported as installed', () => {
    const dir = mk({ init: false });
    assert.equal(aieos(dir, ['config', 'install-settings']).code, 0);
    assert.match(ctx(start(dir)), /allow list installed/);
  });
  test('not a repository: silent', () => {
    const dir = mk({ git: false, init: false });
    const r = start(dir);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), '');
  });
  test('with a workspace: the normal context, no first-contact text', () => {
    const dir = mk();
    const r = start(dir);
    assert.match(ctx(r), /AI-EOS workflow context/);
    assert.doesNotMatch(ctx(r), /no AI-EOS workspace yet/);
  });
});

describe('config install-settings --check', () => {
  test('not installed, then installed; read-only; exit 0 both ways', () => {
    const dir = mk({ init: false });
    const before = aieos(dir, ['config', 'install-settings', '--check', '--json']);
    assert.equal(before.code, 0, before.stderr);
    assert.equal(before.json.installed, false);
    assert.equal(path.resolve(before.json.file), path.join(fs.realpathSync(dir), '.claude', 'settings.json'));
    assert.ok(before.json.missing.length > 0);
    assert.equal(fs.existsSync(path.join(dir, '.claude', 'settings.json')), false, 'nothing written');
    assert.equal(aieos(dir, ['config', 'install-settings']).code, 0);
    const after = aieos(dir, ['config', 'install-settings', '--check', '--json']);
    assert.equal(after.code, 0);
    assert.equal(after.json.installed, true);
    assert.deepEqual(after.json.missing, []);
  });
  test('a missing rule is listed; --local looks at settings.local.json', () => {
    const dir = mk({ init: false });
    aieos(dir, ['config', 'install-settings']);
    const file = path.join(dir, '.claude', 'settings.json');
    const s = readJson(dir, '.claude/settings.json');
    const dropped = s.permissions.deny.pop();
    fs.writeFileSync(file, JSON.stringify(s));
    const r = aieos(dir, ['config', 'install-settings', '--check', '--json']);
    assert.equal(r.json.installed, false);
    assert.deepEqual(r.json.missing, [dropped]);
    const local = aieos(dir, ['config', 'install-settings', '--check', '--local', '--json']);
    assert.match(local.json.file, /settings\.local\.json$/);
    assert.equal(local.json.installed, false);
  });
});
