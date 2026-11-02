// One ask, one prompt row: the Notification hook skips its prompts.jsonl line when the guard logged the
// same ask (source 'guard', same tool, same actor) in the last 10 seconds. Each guard line pairs once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { readEvents } from '../../plugins/ai-eos/scripts/lib/events.mjs';
import { cleanup, hook, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const LOG = 'engineering/.ai-eos/prompts.jsonl';
const lines = (dir) => (fs.existsSync(path.join(dir, LOG)) ? fs.readFileSync(path.join(dir, LOG), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const notify = (dir, tool, extra = {}) => hook('notification', { cwd: dir, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: `Claude needs your permission to use ${tool}`, ...extra });
const guardLine = (dir, { ago = 1, tool = 'Bash', command = 'npm install x', agent_type = 'main', decision = 'ask' } = {}) => {
  const entry = { at: new Date(Date.now() - ago * 1000).toISOString(), source: 'guard', tool, command, tag: 'p2:dependency_add', tags: ['p2:dependency_add'], decision, parked: null, agent_type, message: 'confirm' };
  fs.appendFileSync(path.join(dir, LOG), `${JSON.stringify(entry)}\n`);
};

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}

test('a guard ask followed by its prompt gives one row; the live view still sees the prompt', () => {
  const dir = project();
  const g = hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm install left-pad' } });
  assert.equal(g.json?.hookSpecificOutput?.permissionDecision, 'ask', g.stdout);
  assert.equal(lines(dir).length, 1);
  assert.equal(notify(dir, 'Bash').code, 0);
  const rows = lines(dir);
  assert.equal(rows.length, 1, 'the Notification line was skipped');
  assert.equal(rows[0].source, 'guard');
  assert.equal(readEvents(dir, { types: ['prompt'] }).length, 1, 'the prompt event is still emitted');

  // The guard line is used: another prompt right after it is a different one, and is logged.
  notify(dir, 'Bash');
  assert.equal(lines(dir).length, 2);
  assert.equal(lines(dir)[1].source, 'notification');
});

test('two asks pair with two prompts; other tools, old lines, parks and other actors do not pair', () => {
  const dir = project();
  guardLine(dir, { command: 'npm install a' });
  guardLine(dir, { command: 'npm install b' });
  notify(dir, 'Bash');
  notify(dir, 'Bash');
  assert.equal(lines(dir).filter((l) => l.source === 'notification').length, 0, 'both skipped');

  notify(dir, 'Read');
  assert.equal(lines(dir).filter((l) => l.source === 'notification').length, 1, 'other tool');

  guardLine(dir, { ago: 30, command: 'npm install c' });
  notify(dir, 'Bash');
  assert.equal(lines(dir).filter((l) => l.source === 'notification').length, 2, 'older than 10 s');

  guardLine(dir, { command: 'npm install d', decision: 'park' });
  notify(dir, 'Bash');
  assert.equal(lines(dir).filter((l) => l.source === 'notification').length, 3, 'a park is a denial, not a prompt');

  guardLine(dir, { command: 'npm install e', agent_type: 'ai-eos:backend-engineer' });
  notify(dir, 'Bash', { agent_type: 'ai-eos:frontend-engineer' });
  assert.equal(lines(dir).filter((l) => l.source === 'notification').length, 4, 'another agent');
  notify(dir, 'Bash', { agent_type: 'ai-eos:backend-engineer' });
  assert.equal(lines(dir).filter((l) => l.source === 'notification').length, 4, 'the same agent pairs');
});
