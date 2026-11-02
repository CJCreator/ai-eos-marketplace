// One inbox across worktrees (1.9.0, item 9): F-1 (`aieos inbox --all-features` lists the open items of every
// checkout, marked with the feature, and says which session answers them), answers staying per worktree, and the
// reply-code hint that names the worktree a code belongs to.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { featureInboxes } from '../../plugins/ai-eos/scripts/lib/features.mjs';
import { openItem } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { aieos, cleanup, hook, readJson, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const decide = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });

describe('F-1: inbox --all-features lists items from two worktrees', () => {
  const main = tempProject('node-web');
  dirs.push(main);
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'base');
  const wt = {};
  for (const name of ['auth', 'billing']) {
    const r = aieos(main, ['worktree', 'new', name, '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    wt[name] = r.json.path;
    dirs.push(r.json.path);
  }
  const mainItem = openItem(main, { kind: 'other', summary: 'Main checkout: rename the CLI?' });
  const auth1 = openItem(wt.auth, { kind: 'question', summary: 'Which OAuth provider?', options: ['google', 'github'] });
  openItem(wt.auth, { kind: 'other', summary: 'Keep the legacy login page?' });
  const billing = openItem(wt.billing, { kind: 'other', summary: 'Charge in cents?' });
  decide(wt.billing, `${billing.id} ok`);
  // A notification went out for auth's first item: its reply code is on the item.
  const file = path.join(wt.auth, 'engineering/.ai-eos/inbox.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.items[0].reply = { code: '7F2K', issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString() };
  fs.writeFileSync(file, JSON.stringify(data));

  test('from the main checkout: its own items, then every worktree\'s open ones marked [feature]', () => {
    const r = aieos(main, ['inbox', '--all-features', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.open, 1);
    assert.equal(r.json.total_open, 3);
    const byName = Object.fromEntries(r.json.features.map((f) => [f.name, f.items.map((i) => i.id)]));
    assert.deepEqual(byName, { auth: [auth1.id, 'D-002'], billing: [] }, 'answered items left out');
    const text = aieos(main, ['inbox', '--all-features']).stdout;
    assert.match(text, new RegExp(`${mainItem.id} \\[other\\] Main checkout`));
    assert.match(text, new RegExp(`\\[auth\\] ${auth1.id} \\[question\\] Which OAuth provider\\? · reply code 7F2K`));
    assert.match(text, /\[auth\] D-002 \[other\] Keep the legacy login page\?/);
    assert.match(text, /answer in a Claude Code session in worktree auth/);
    assert.doesNotMatch(text, /\[billing\]/);
    assert.doesNotMatch(aieos(main, ['inbox']).stdout, /\[auth\]/, 'without the flag: this checkout only');
  });

  test('from a worktree: the main checkout is `main`, the worktree itself is not repeated', () => {
    const r = aieos(wt.billing, ['inbox', '--all-features', '--json']);
    assert.deepEqual(r.json.features.map((f) => f.name).sort(), ['auth', 'main']);
    assert.match(aieos(wt.billing, ['inbox', '--all-features']).stdout, /\[main\] D-001 .*answer in a Claude Code session in the main checkout/s);
    assert.equal(featureInboxes(wt.auth)[0].name, 'auth');
    assert.equal(featureInboxes(wt.auth)[0].self, true);
  });

  test('answers stay per worktree; a reply code typed in the wrong checkout names the right one', () => {
    const r = decide(main, `D-009 google 7F2K`);
    assert.match(r.json.systemMessage, /no such inbox item/);
    assert.match(r.json.systemMessage, new RegExp(`Code 7F2K belongs to ${auth1.id} in worktree auth`));
    const wrong = decide(main, `${mainItem.id} ok 7F2K`);
    assert.match(wrong.json.systemMessage, /refused: .*carries no reply code.*belongs to D-001 in worktree auth/s);
    assert.equal(readJson(main, 'engineering/.ai-eos/inbox.json').items[0].status, 'open', 'nothing recorded in main');
    assert.match(decide(wt.auth, `${auth1.id} github 7F2K`).json.systemMessage, /answered "github"/);
  });
});
