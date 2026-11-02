// Hook event emission: post-write / post-bash / notification / subagent-stop append to
// engineering/.ai-eos/events.jsonl for the live view, without changing hook results.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { cleanup, hook, PLUGIN, tempDir, tempProject, write } from '../helpers/env.mjs';

const { readEvents } = await import(path.join(PLUGIN, 'scripts', 'lib', 'events.mjs'));

const dirs = [];
after(() => dirs.forEach(cleanup));

const EVENTS = 'engineering/.ai-eos/events.jsonl';

test('post-write appends one tool event for the main session', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const file = write(dir, 'src/server/added.js', 'module.exports = 1;\n');
  const r = hook('post-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: file } });
  assert.equal(r.code, 0, r.stderr);
  const events = readEvents(dir, { types: ['tool'] });
  assert.equal(events.length, 1);
  assert.equal(events[0].tool, 'Write');
  assert.equal(events[0].agent_type, 'main');
  assert.equal(events[0].agent_id, null);
  assert.equal(events[0].task_id, null);
  assert.equal(events[0].summary, 'Write src/server/added.js');
});

test('post-bash records the command summary even when nothing was written, with secrets redacted', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const ok = hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm test' } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout, '');
  let events = readEvents(dir, { types: ['tool'] });
  assert.equal(events.length, 1);
  assert.equal(events[0].tool, 'Bash');
  assert.equal(events[0].agent_type, 'main');
  assert.equal(events[0].summary, 'npm test');

  const secret = hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'TOKEN=abc123secretvalue npm run deploy' } });
  assert.equal(secret.code, 0, secret.stderr);
  const raw = fs.readFileSync(path.join(dir, EVENTS), 'utf8');
  assert.ok(!raw.includes('abc123secretvalue'), 'secret leaked into events.jsonl');
  events = readEvents(dir, { types: ['tool'] });
  assert.equal(events.length, 2);
  assert.match(events[1].summary, /REDACTED/);

  // Engine calls are not logged.
  hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'node /x/scripts/aieos.mjs state get --json' } });
  assert.equal(readEvents(dir, { types: ['tool'] }).length, 2);
});

test('post-bash attributes the command to a lock-holding agent and its task', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/.ai-eos/locks.json', { locks: [{ task_id: 'BE-001', agent_id: 'agent-7', agent_type: 'ai-eos:backend-engineer' }] });
  const r = hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm test' }, agent_type: 'ai-eos:backend-engineer', agent_id: 'agent-7' });
  assert.equal(r.code, 0, r.stderr);
  const [e] = readEvents(dir, { types: ['tool'] });
  assert.equal(e.agent_type, 'ai-eos:backend-engineer');
  assert.equal(e.agent_id, 'agent-7');
  assert.equal(e.task_id, 'BE-001');
});

test('notification appends a prompt event naming the tool', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const r = hook('notification', { cwd: dir, notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
  assert.equal(r.code, 0, r.stderr);
  const [e] = readEvents(dir, { types: ['prompt'] });
  assert.ok(e, 'prompt event missing');
  assert.equal(e.tool, 'Bash');
  assert.match(e.summary, /permission to use Bash/);
  assert.ok(fs.existsSync(path.join(dir, 'engineering/.ai-eos/prompts.jsonl')));

  hook('notification', { cwd: dir, notification_type: 'idle', message: 'Claude is waiting for your input' });
  const events = readEvents(dir, { types: ['prompt'] });
  assert.equal(events.length, 2);
  assert.equal(events[1].tool, null);
});

test('subagent-stop appends an invalid report event when the JSON report is missing', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const r = hook('subagent-stop', { cwd: dir, agent_type: 'ai-eos:backend-engineer', agent_id: 'agent-9', stop_hook_active: true, last_assistant_message: 'done, no report' });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.json?.systemMessage, 'systemMessage expected');
  const [e] = readEvents(dir, { types: ['report'] });
  assert.ok(e, 'report event missing');
  assert.equal(e.valid, false);
  assert.equal(e.status, null);
  assert.equal(e.agent_type, 'ai-eos:backend-engineer');
  assert.equal(e.agent_id, 'agent-9');
  assert.ok(Array.isArray(e.errors) && e.errors.length >= 1 && e.errors.length <= 3);
});

test('without a workspace no events file is created and exit codes are unchanged', () => {
  const dir = tempDir();
  dirs.push(dir);
  const file = write(dir, 'a.js', 'x = 1;\n');
  assert.equal(hook('post-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: file } }).code, 0);
  assert.equal(hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm test' } }).code, 0);
  assert.equal(hook('notification', { cwd: dir, notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }).code, 0);
  assert.equal(hook('subagent-stop', { cwd: dir, agent_type: 'ai-eos:backend-engineer', stop_hook_active: true, last_assistant_message: 'no report' }).code, 0);
  assert.ok(!fs.existsSync(path.join(dir, EVENTS)));
  assert.ok(!fs.existsSync(path.join(dir, 'engineering', '.ai-eos')));
});
