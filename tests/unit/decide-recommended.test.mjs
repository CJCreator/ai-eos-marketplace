// /ai-eos:decide recommended [kinds]: answers open items with their recommended option (typed only).
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { getItem, openItem, openItems } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { aieos, cleanup, hook, read, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const typed = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });
const message = (r) => r.json?.systemMessage || '';

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}

describe('decide recommended', () => {
  test('nothing open', () => {
    const dir = project();
    assert.match(message(typed(dir, 'recommended')), /no open inbox items/);
  });

  test('answers permission and question with the recommendation; skips plan, budget, unblock and unrecommended', () => {
    const dir = project();
    const perm = openItem(dir, { kind: 'permission', summary: 'npm install left-pad', key: 'k-perm' });
    const q = openItem(dir, { kind: 'question', summary: 'Which database?', options: ['postgres', 'sqlite'], recommended: 'sqlite', detail: { question: 'Which database?' } });
    const free = openItem(dir, { kind: 'question', summary: 'Free text question', options: [] });
    const plan = openItem(dir, { kind: 'plan', summary: 'Approve the plan' });
    const budget = openItem(dir, { kind: 'budget', summary: 'Budget reached' });
    const unblock = openItem(dir, { kind: 'unblock', summary: 'Unblock' });
    const m = message(typed(dir, 'recommended'));
    assert.match(m, new RegExp(`${perm.id} answered "allow"`));
    assert.match(m, new RegExp(`${q.id} answered "sqlite"`));
    assert.equal(getItem(dir, perm.id).status, 'answered');
    assert.ok(getItem(dir, perm.id).grant, 'allow creates the one-shot grant');
    assert.equal(getItem(dir, q.id).answer.option, 'sqlite');
    assert.match(read(dir, 'engineering/requirements.md'), /sqlite/);
    assert.match(m, new RegExp(`${free.id} \\[question\\] skipped: it has no recommended option\\. Type /ai-eos:decide ${free.id} <answer>`));
    for (const it of [plan, budget, unblock]) {
      assert.match(m, new RegExp(`${it.id} \\[${it.kind}\\] skipped: a ${it.kind} item always needs your own answer\\. Type /ai-eos:decide ${it.id} `));
      assert.equal(getItem(dir, it.id).status, 'open');
    }
    assert.match(m, new RegExp(`${plan.id} .*/ai-eos:decide ${plan.id} approve\\|reject`));
    assert.match(m, new RegExp(`${budget.id} .*raise <usd>\\|stop`));
  });

  test('a kind list restricts what is answered; recovery uses its recommendation', () => {
    const dir = project();
    const perm = openItem(dir, { kind: 'permission', summary: 'p' });
    const rec = openItem(dir, { kind: 'recovery', summary: 'REC-009 blocked', detail: { rec_id: 'REC-009' }, recommended: 'leave' });
    const m = message(typed(dir, 'recommended recovery'));
    assert.match(m, new RegExp(`${rec.id} answered "leave"`));
    assert.match(m, new RegExp(`${perm.id} \\[permission\\] skipped: kind permission was not requested`));
    assert.equal(getItem(dir, perm.id).status, 'open');
    assert.equal(openItems(dir).length, 1);
    assert.match(message(typed(dir, 'recommended bogus')), /unknown kind: bogus/);
  });

  test('allow-similar recommendation is never taken', () => {
    const dir = project();
    const it = openItem(dir, { kind: 'permission', summary: 'p', options: ['allow', 'allow-similar', 'deny'], recommended: 'allow-similar' });
    assert.match(message(typed(dir, 'recommended')), /skipped: its recommendation \(allow-similar\) grants more than one call/);
    assert.equal(getItem(dir, it.id).status, 'open');
  });

  test('there is no CLI path', () => {
    const dir = project();
    openItem(dir, { kind: 'permission', summary: 'p' });
    assert.notEqual(aieos(dir, ['inbox', 'recommended']).code, 0);
    assert.notEqual(aieos(dir, ['decide', 'recommended']).code, 0);
    assert.equal(openItems(dir).length, 1);
  });
});
