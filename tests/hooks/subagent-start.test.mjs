// SubagentStart / SubagentStop `agent` events for the concurrency report: AI-EOS agents only,
// workspace only, never blocking.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readEvents } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { cleanup, hook, tempDir, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const start = (cwd, extra = {}) => ({ cwd, hook_event_name: 'SubagentStart', session_id: 's', transcript_path: `${cwd}/t.jsonl`, agent_id: 'agent-1', agent_type: 'ai-eos:backend-engineer', ...extra });

test('subagent-start appends an agent start event for an AI-EOS agent and prints nothing', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const r = hook('subagent-start', start(dir));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '', 'never blocks or injects anything');
  const events = readEvents(dir, { types: ['agent'] });
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'start');
  assert.equal(events[0].agent_type, 'ai-eos:backend-engineer');
  assert.equal(events[0].agent_id, 'agent-1');
  assert.equal(events[0].session_id, 's', 'the parent session (aieos resume tells dead-session agents apart by it)');
});

test('subagent-start ignores non-AI-EOS agents', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  for (const agent_type of ['general-purpose', 'Explore', '', undefined]) {
    const r = hook('subagent-start', start(dir, { agent_type }));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '');
  }
  assert.equal(readEvents(dir, { types: ['agent'] }).length, 0);
});

test('subagent-start is a no-op without a workspace', () => {
  const dir = tempDir();
  dirs.push(dir);
  const r = hook('subagent-start', start(dir));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '');
  const bare = tempProject('node-web', { init: false });
  dirs.push(bare);
  assert.equal(hook('subagent-start', start(bare)).code, 0);
  assert.equal(readEvents(bare).length, 0);
});

test('subagent-stop logs the stop only when the agent really stops (not on the one-time block)', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const base = { cwd: dir, hook_event_name: 'SubagentStop', agent_id: 'agent-1', agent_type: 'ai-eos:backend-engineer', stop_hook_active: false, last_assistant_message: 'done' };
  hook('subagent-stop', { ...base, agent_type: 'general-purpose' });
  const blocked = hook('subagent-stop', base);
  assert.equal(blocked.json.decision, 'block', 'existing behaviour unchanged');
  assert.equal(readEvents(dir, { types: ['agent'] }).length, 0, 'a blocked agent keeps running');
  const final = hook('subagent-stop', { ...base, stop_hook_active: true });
  assert.match(final.json.systemMessage, /without a valid report/);
  const events = readEvents(dir, { types: ['agent'] });
  assert.equal(events.length, 1);
  assert.deepEqual({ action: events[0].action, agent_type: events[0].agent_type, agent_id: events[0].agent_id, task_id: events[0].task_id },
    { action: 'stop', agent_type: 'ai-eos:backend-engineer', agent_id: 'agent-1', task_id: null });
});
