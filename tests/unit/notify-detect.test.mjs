// 1.9.1: notification channel detection, `aieos notify detect/test`, and the status warning.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { detectChannels, newChannels } from '../../plugins/ai-eos/scripts/lib/notify.mjs';
import { renderStatus } from '../../plugins/ai-eos/scripts/lib/status.mjs';
import { aieos, cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const project = () => { const d = tempProject('node-web'); dirs.push(d); return d; };
const has = (...tools) => (c) => tools.includes(c);
const types = (r) => r.channels.map((c) => c.type);
const X11 = { DISPLAY: ':0' };

describe('detectChannels', () => {
  test('linux: notify-send plus a desktop session', () => {
    assert.deepEqual(types(detectChannels(X11, 'linux', has('notify-send'))), ['desktop']);
    assert.deepEqual(types(detectChannels({ WAYLAND_DISPLAY: 'w0' }, 'linux', has('notify-send'))), ['desktop']);
    assert.deepEqual(types(detectChannels({}, 'linux', has('notify-send'))), [], 'no desktop session');
    assert.deepEqual(types(detectChannels(X11, 'linux', has())), [], 'no tool');
  });
  test('darwin and win32 tools', () => {
    assert.deepEqual(types(detectChannels({}, 'darwin', has('osascript'))), ['desktop']);
    assert.deepEqual(types(detectChannels({}, 'darwin', has('notify-send'))), []);
    assert.deepEqual(types(detectChannels({}, 'win32', has('powershell'))), ['desktop']);
    assert.deepEqual(types(detectChannels({}, 'win32', has())), []);
    assert.deepEqual(types(detectChannels({}, 'freebsd', has('notify-send'))), []);
  });
  test('webhook only from a valid AIEOS_NOTIFY_WEBHOOK, written as url_env', () => {
    const ok = detectChannels({ AIEOS_NOTIFY_WEBHOOK: 'https://hooks.example.com/x' }, 'linux', has());
    assert.deepEqual(ok.channels, [{ type: 'webhook', url_env: 'AIEOS_NOTIFY_WEBHOOK' }]);
    assert.ok(!JSON.stringify(ok).includes('hooks.example.com'), 'the URL is never returned');
    assert.equal(detectChannels({ AIEOS_NOTIFY_WEBHOOK: 'http://localhost:9/x' }, 'linux', has()).channels.length, 1);
    for (const bad of ['http://example.com/x', 'not a url', 'ftp://x.test/y']) {
      const r = detectChannels({ AIEOS_NOTIFY_WEBHOOK: bad }, 'linux', has());
      assert.equal(r.channels.length, 0, bad);
      assert.ok(r.notes.some((n) => n.startsWith('webhook:')));
    }
  });
  test('both together', () => {
    const r = detectChannels({ ...X11, AIEOS_NOTIFY_WEBHOOK: 'https://h.test/x' }, 'linux', has('notify-send'));
    assert.deepEqual(types(r), ['desktop', 'webhook']);
  });
  test('newChannels skips what is configured', () => {
    const d = [{ type: 'desktop' }, { type: 'webhook', url_env: 'AIEOS_NOTIFY_WEBHOOK' }];
    assert.deepEqual(newChannels([{ type: 'desktop' }], d), [d[1]]);
    assert.deepEqual(newChannels([{ type: 'webhook', url_env: 'OTHER' }], [d[1]]), [d[1]]);
    assert.deepEqual(newChannels(d, d), []);
  });
});

describe('aieos notify', () => {
  const env = { AIEOS_NOTIFY_WEBHOOK: 'http://127.0.0.1:9/hook', AIEOS_NOTIFY_SYNC: '1' };
  const channelsOf = (dir) => readJson(dir, 'engineering/ai-eos.config.json').notify?.channels;

  test('detect without --write changes nothing; --write is idempotent', () => {
    const dir = project();
    const before = JSON.stringify(readJson(dir, 'engineering/ai-eos.config.json'));
    const r = aieos(dir, ['notify', 'detect', '--json'], { env });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.json.detected.some((c) => c.type === 'webhook'));
    assert.equal(JSON.stringify(readJson(dir, 'engineering/ai-eos.config.json')), before);
    const w1 = aieos(dir, ['notify', 'detect', '--write', '--json'], { env });
    assert.equal(w1.code, 0, w1.stderr);
    assert.equal(w1.json.written, true);
    const once = channelsOf(dir);
    assert.ok(once.some((c) => c.type === 'webhook' && c.url_env === 'AIEOS_NOTIFY_WEBHOOK'));
    assert.ok(!JSON.stringify(once).includes('127.0.0.1'));
    const w2 = aieos(dir, ['notify', 'detect', '--write', '--json'], { env });
    assert.equal(w2.json.written, false);
    assert.deepEqual(channelsOf(dir), once);
  });

  test('--write never clobbers channels the developer configured', () => {
    const dir = project();
    const cfg = readJson(dir, 'engineering/ai-eos.config.json');
    const mine = { type: 'command', run: ['echo', 'hi'] };
    write(dir, 'engineering/ai-eos.config.json', { ...cfg, notify: { channels: [mine], on: ['blocked'] } });
    const r = aieos(dir, ['notify', 'detect', '--write', '--json'], { env });
    assert.equal(r.code, 0, r.stderr);
    const n = readJson(dir, 'engineering/ai-eos.config.json').notify;
    assert.deepEqual(n.channels[0], mine);
    assert.deepEqual(n.on, ['blocked']);
  });

  test('notify test: refuses without channels, reports each channel', () => {
    const dir = project();
    const none = aieos(dir, ['notify', 'test', '--json'], { env });
    assert.equal(none.code, 1);
    assert.equal(none.json.channels, 0);
    const cfg = readJson(dir, 'engineering/ai-eos.config.json');
    const rec = "require('fs').writeFileSync(process.argv[1], require('fs').readFileSync(0,'utf8'))";
    const file = path.join(dir, 'got.json');
    write(dir, 'engineering/ai-eos.config.json', { ...cfg, notify: { channels: [{ type: 'command', run: [process.execPath, '-e', rec, file] }, { type: 'command', run: [process.execPath, '-e', 'process.exit(3)'] }] } });
    const r = aieos(dir, ['notify', 'test', '--json'], { env });
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.results.map((x) => x.status), ['sent', 'failed']);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).title, 'AI-EOS test notification');
  });
});

describe('status notify warning', () => {
  test('count is reported; the warning needs a valid autopilot and zero channels', () => {
    const dir = project();
    const s0 = aieos(dir, ['state', 'get', '--json']);
    assert.equal(s0.json.notify.channels, 0);
    assert.equal(s0.json.autopilot_valid, false);
    assert.ok(!renderStatus(s0.json).includes('no notification channel'));
    assert.ok(renderStatus({ ...s0.json, autopilot_valid: true }).includes('autopilot is approved but no notification channel is configured'));
    assert.ok(!renderStatus({ ...s0.json, autopilot_valid: true, notify: { channels: 1 } }).includes('no notification channel'));
  });
});
