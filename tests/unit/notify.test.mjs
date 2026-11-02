// Notifications outside the terminal and remote answers (1.9.0, item 6): N-1 (a parked decision notifies once per
// channel; a failing channel never blocks), N-2 (an answer with a valid reply code records exactly like a typed
// answer; a wrong or expired code is refused), the webhook URL from the environment only, rate limiting, the
// delivery log, BLOCKED/COMPLETED transitions, and nothing at all without notify channels.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { answerItem, checkReplyCode, openItem } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import {
  CODE_RE, deliver, desktopCommand, looksLikeCode, needsShell, newReplyCode, notifySettings, notifyTransition, webhookUrl,
} from '../../plugins/ai-eos/scripts/lib/notify.mjs';
import { validateWith } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { aieos, cleanup, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const SYNC = { AIEOS_NOTIFY_SYNC: '1' };
// A command channel without a shell: node appends its stdin (the payload) to a file.
const RECORDER = "require('fs').appendFileSync(process.argv[1], require('fs').readFileSync(0, 'utf8'))";
const recorder = (file) => ({ type: 'command', run: [process.execPath, '-e', RECORDER, file] });
const failing = { type: 'command', run: [process.execPath, '-e', 'process.exit(3)'] };

function project(notify) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const config = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...config, ...(notify ? { notify } : {}) });
  return dir;
}

const inbox = (dir) => readJson(dir, 'engineering/.ai-eos/inbox.json').items;
const log = (dir) => {
  const file = path.join(dir, 'engineering/.ai-eos/notify.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};
const payloads = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const park = (dir, summary) => aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'security', '--summary', summary, '--options', 'yes,no', '--json'], { env: SYNC });
const decide = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });
const message = (r) => r.json?.systemMessage || '';

describe('N-1: a parked decision notifies once per channel; a failing channel never blocks', () => {
  const out = path.join(tempProject(null, { git: false, init: false }), 'payloads.jsonl');
  dirs.push(path.dirname(out));
  const dir = project({ channels: [recorder(out), failing, { type: 'webhook', url_env: 'AIEOS_TEST_UNSET_HOOK' }] });

  test('parking succeeds and the command channel receives the payload with a reply code on stdin', () => {
    const r = park(dir, 'Store tokens in the session cookie?');
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const [p] = payloads(out);
    assert.equal(p.event, 'decision');
    assert.equal(p.item.id, r.json.item.id);
    assert.match(p.reply_code, CODE_RE);
    assert.equal(p.reply, `/ai-eos:decide ${p.item.id} yes ${p.reply_code}`);
    assert.match(p.text, new RegExp(`${p.item.id} · reply code ${p.reply_code}`));
    const item = inbox(dir).find((i) => i.id === p.item.id);
    assert.equal(item.reply.code, p.reply_code, 'the code is stored on the inbox item');
    assert.ok(Date.parse(item.reply.expires_at) > Date.now());
  });

  test('the delivery log has one line per channel: sent, failed, skipped', () => {
    const lines = log(dir).filter((l) => l.channel !== undefined);
    assert.deepEqual(lines.map((l) => [l.type, l.status]), [['command', 'sent'], ['command', 'failed'], ['webhook', 'skipped']]);
    assert.match(lines[2].detail, /AIEOS_TEST_UNSET_HOOK is not set/);
  });

  test('the same item is never notified twice (re-parked: reused, no new notification)', () => {
    const before = payloads(out).length;
    const r = park(dir, 'Store tokens in the session cookie?');
    assert.equal(r.json.item.reused, true);
    assert.equal(payloads(out).length, before);
  });

  test('`aieos inbox` shows the reply code', () => {
    assert.match(aieos(dir, ['inbox']).stdout, /reply code [2-9A-Z]{4}/);
  });
});

describe('N-2: remote answers with a reply code', () => {
  const out = path.join(tempProject(null, { git: false, init: false }), 'payloads.jsonl');
  dirs.push(path.dirname(out));
  const dir = project({ channels: [recorder(out)] });

  test('a wrong code is refused and records nothing; the right code records exactly like a typed answer', () => {
    const { item } = park(dir, 'Allow the admin role to export users?').json;
    const code = inbox(dir).find((i) => i.id === item.id).reply.code;
    const wrong = code === '2B3C' ? '4D5F' : '2B3C';
    assert.match(message(decide(dir, `${item.id} yes ${wrong}`)), new RegExp(`refused: reply code ${wrong} does not match ${item.id}`));
    assert.equal(inbox(dir).find((i) => i.id === item.id).status, 'open', 'nothing recorded');
    const r = decide(dir, `${item.id} yes ${code.toLowerCase()}`);
    assert.match(message(r), new RegExp(`${item.id} answered "yes" by AI-EOS Test \\(reply code ${code}\\)`));
    const answered = inbox(dir).find((i) => i.id === item.id);
    assert.equal(answered.status, 'answered');
    assert.equal(answered.answer.option, 'yes');
    assert.equal(answered.answer.by, 'AI-EOS Test');
  });

  test('an expired code is refused; typed locally, the code is optional', () => {
    const { item } = park(dir, 'Drop the legacy users table now?').json;
    const file = path.join(dir, 'engineering/.ai-eos/inbox.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const it = data.items.find((i) => i.id === item.id);
    it.reply.expires_at = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(file, JSON.stringify(data));
    assert.match(message(decide(dir, `${item.id} no ${it.reply.code}`)), /expired/);
    assert.equal(inbox(dir).find((i) => i.id === item.id).status, 'open');
    assert.match(message(decide(dir, `${item.id} no`)), new RegExp(`${item.id} answered "no"`));
  });

  test('an item that was never notified refuses any code', () => {
    const plain = project(null);
    const item = openItem(plain, { kind: 'other', summary: 'Proceed with the migration?' });
    assert.equal(item.reply, undefined);
    assert.match(message(decide(plain, `${item.id} ok 7F2K`)), /carries no reply code/);
    assert.equal(checkReplyCode(item, '7F2K').ok, false);
  });
});

describe('without notify channels nothing changes', () => {
  test('no notification, no log, no reply code', () => {
    const dir = project(null);
    const item = openItem(dir, { kind: 'other', summary: 'Anything to send?' });
    assert.equal(item.reply, undefined);
    assert.equal(fs.existsSync(path.join(dir, 'engineering/.ai-eos/notify.jsonl')), false);
    assert.equal(notifySettings({ notify: { channels: [], on: ['decision'] } }), null);
    answerItem(dir, item.id, 'ok');
  });
});

describe('rate limit, events and transitions', () => {
  test('beyond max_per_hour a notification is logged as rate_limited, not sent', () => {
    const out = path.join(tempProject(null, { git: false, init: false }), 'p.jsonl');
    dirs.push(path.dirname(out));
    const dir = project({ channels: [recorder(out)], max_per_hour: 1 });
    park(dir, 'First question to the developer?');
    const second = park(dir, 'Second question to the developer?');
    assert.equal(second.code, 0);
    assert.equal(payloads(out).length, 1);
    assert.deepEqual(log(dir).filter((l) => l.channel === undefined).map((l) => l.status), ['queued', 'rate_limited']);
    assert.equal(inbox(dir).find((i) => i.id === second.json.item.id).reply, undefined, 'no code without a notification');
  });

  test('`on` filters events: decisions off, nothing sent', () => {
    const out = path.join(tempProject(null, { git: false, init: false }), 'p.jsonl');
    dirs.push(path.dirname(out));
    const dir = project({ channels: [recorder(out)], on: ['blocked'] });
    park(dir, 'A question nobody is notified about?');
    assert.equal(payloads(out).length, 0);
  });

  test('BLOCKED and COMPLETED transitions notify once each', () => {
    const out = path.join(tempProject(null, { git: false, init: false }), 'p.jsonl');
    dirs.push(path.dirname(out));
    const dir = project({ channels: [recorder(out)] });
    process.env.AIEOS_NOTIFY_SYNC = '1';
    try {
      assert.equal(notifyTransition(dir, { from: 'RECOVERING', to: 'BLOCKED', reason: 'REC-001 failed 3 attempts' }), 'queued');
      assert.equal(notifyTransition(dir, { from: 'RECOVERING', to: 'BLOCKED', reason: 'again' }), 'duplicate', 'same transition record');
      assert.equal(notifyTransition(dir, { from: 'IN_PROGRESS', to: 'VERIFYING' }), null, 'other states are silent');
    } finally {
      delete process.env.AIEOS_NOTIFY_SYNC;
    }
    const [p] = payloads(out);
    assert.equal(p.event, 'blocked');
    assert.match(p.text, /BLOCKED.*REC-001 failed 3 attempts/);
  });
});

describe('channels', () => {
  test('a command string without shell syntax runs without a shell; with it, in the shell', () => {
    assert.equal(needsShell('ntfy publish my-topic'), false);
    assert.equal(needsShell('ntfy publish my-topic | tee x'), true);
    assert.equal(needsShell('mail -s "AI-EOS" me@example.com'), true);
  });

  test('webhook URL only from the environment; https, or http to this machine', () => {
    assert.deepEqual(webhookUrl({ url_env: 'HOOK' }, { HOOK: 'https://hooks.example.com/x' }), { url: 'https://hooks.example.com/x', error: null });
    assert.match(webhookUrl({ url_env: 'HOOK' }, { HOOK: 'http://hooks.example.com/x' }).error, /https/);
    assert.equal(webhookUrl({ url_env: 'HOOK' }, { HOOK: 'http://127.0.0.1:9/x' }).error, null);
    assert.match(webhookUrl({ url_env: 'HOOK' }, {}).error, /not set/);
    assert.match(webhookUrl({ url_env: 'lower' }, {}).error, /environment variable/);
    const config = readJson(tempProjectOnce(), 'engineering/ai-eos.config.json');
    assert.deepEqual(validateWith('config', { ...config, notify: { channels: [{ type: 'webhook', url_env: 'AIEOS_HOOK' }] } }), []);
    assert.notDeepEqual(validateWith('config', { ...config, notify: { channels: [{ type: 'webhook', url: 'https://hooks.example.com/x' }] } }), [], 'a URL literal is refused');
    assert.notDeepEqual(validateWith('config', { ...config, notify: { channels: [{ type: 'webhook', url_env: 'https://x' }] } }), []);
  });

  test('the webhook POSTs the payload as JSON; a dead endpoint fails without throwing', async () => {
    const received = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { received.push({ method: req.method, type: req.headers['content-type'], body: JSON.parse(body) }); res.end('ok'); });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.AIEOS_TEST_HOOK = `http://127.0.0.1:${server.address().port}/hook`;
    process.env.AIEOS_TEST_DEAD = 'http://127.0.0.1:9/hook';
    try {
      const payload = { event: 'decision', title: 't', text: 'x', item: { id: 'D-001' } };
      const results = await deliver({ key: 'k', payload, channels: [{ type: 'webhook', url_env: 'AIEOS_TEST_HOOK' }, { type: 'webhook', url_env: 'AIEOS_TEST_DEAD', timeout_s: 2 }] });
      assert.deepEqual(results.map((r) => r.status), ['sent', 'failed']);
      assert.equal(received[0].method, 'POST');
      assert.equal(received[0].type, 'application/json');
      assert.deepEqual(received[0].body, payload);
    } finally {
      delete process.env.AIEOS_TEST_HOOK;
      delete process.env.AIEOS_TEST_DEAD;
      server.close();
    }
  });

  test('a command that hangs is stopped at its timeout', async () => {
    const started = Date.now();
    const [r] = await deliver({ key: 'k', payload: { event: 'x', title: 't', text: 'x' }, channels: [{ type: 'command', run: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'], timeout_s: 1 }] });
    assert.deepEqual([r.status, r.detail], ['failed', 'timeout']);
    assert.ok(Date.now() - started < 10000);
  });

  test('desktop: the platform notifier, text passed through the environment; a missing tool is skipped', async () => {
    assert.equal(desktopCommand('darwin')[0], 'osascript');
    assert.match(desktopCommand('darwin')[1][1], /system attribute "AIEOS_NOTIFY_TEXT"/);
    assert.equal(desktopCommand('win32')[0], 'powershell');
    assert.equal(desktopCommand('linux')[0], 'notify-send');
    const [r] = await deliver({ key: 'k', payload: { event: 'x', title: 't', text: 'x' }, channels: [{ type: 'desktop', timeout_s: 3 }] });
    assert.ok(['sent', 'skipped', 'failed'].includes(r.status), 'never throws');
  });

  test('reply codes: four characters, a digit and a letter, no vowels', () => {
    for (let i = 0; i < 200; i++) assert.match(newReplyCode(), CODE_RE);
    assert.equal(looksLikeCode('7f2k'), true);
    assert.equal(looksLikeCode('time'), false, 'a word is not a code');
    assert.equal(looksLikeCode('1000'), false, 'an amount is not a code');
  });
});

let onceDir = null;
function tempProjectOnce() {
  if (!onceDir) onceDir = project(null);
  return onceDir;
}
