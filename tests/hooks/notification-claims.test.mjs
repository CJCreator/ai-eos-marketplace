// The live case behind the claims file: a guard ask, the prompt the Notification hook pairs with it (skipped, and
// claimed in prompts-paired.json), then an unrelated prompt for the same tool 3 s later. The hook logs the unrelated
// prompt, and `report prompts` keeps it: a claimed guard ask must not pair with a second line.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { buildPromptsReport } from '../../plugins/ai-eos/scripts/lib/timing.mjs';
import { cleanup, hook, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const LOG = 'engineering/.ai-eos/prompts.jsonl';
const CLAIMS = 'engineering/.ai-eos/prompts-paired.json';
const lines = (dir) => (fs.existsSync(path.join(dir, LOG)) ? fs.readFileSync(path.join(dir, LOG), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const notify = (dir) => hook('notification', { cwd: dir, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
const guardLine = (dir, ago) => {
  const entry = { at: new Date(Date.now() - ago * 1000).toISOString(), source: 'guard', tool: 'Bash', command: 'npm install x', tag: 'p2:dependency_add', tags: ['p2:dependency_add'], decision: 'ask', parked: null, agent_type: 'main', message: 'confirm' };
  fs.appendFileSync(path.join(dir, LOG), `${JSON.stringify(entry)}\n`);
  return entry;
};

test('live case: the paired prompt is skipped, an unrelated prompt 3 s later is logged and kept by the report', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const guard = guardLine(dir, 3);

  assert.equal(notify(dir).code, 0);
  assert.equal(lines(dir).length, 1, 'the prompt of the guard ask is skipped');
  const claims = JSON.parse(fs.readFileSync(path.join(dir, CLAIMS), 'utf8')).paired;
  assert.deepEqual(claims.map((c) => c.id), [`${guard.at}|Bash|npm install x`], 'the guard ask is claimed');

  assert.equal(notify(dir).code, 0);
  assert.equal(lines(dir).length, 2, 'the unrelated prompt is logged: the claimed ask takes no second line');

  const r = buildPromptsReport(dir, { events: [], allowed: new Set() });
  assert.equal(r.duplicates, 0, 'the report drops nothing');
  assert.equal(r.count, 2, 'the report counts both the guard ask and the unrelated prompt');
});
