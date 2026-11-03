// 1.9.1 classification: `install-settings --check` and `notify detect` only read; the writing forms are for the
// orchestrator (notify) or stay a governance ask (install-settings without --check).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { aieosScript } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand } from '../../plugins/ai-eos/scripts/lib/policy.mjs';

const AIEOS = aieosScript();
const ctx = (actor) => ({ actor, config: { ...DEFAULTS }, aieosPath: AIEOS, root: process.cwd(), relToRoot: (p) => p, toolName: 'Bash', autoAllow: true });
const sub = actorOf('ai-eos:code-reviewer', 'agent-1');
const main = actorOf(null, null);
const run = (args, actor) => evaluateCommand(`node "${AIEOS}" ${args}`, ctx(actor)).decision;

test('read-only forms are allowed for everyone', () => {
  for (const actor of [sub, main]) {
    assert.equal(run('config install-settings --check --json', actor), 'allow');
    assert.equal(run('notify detect --json', actor), 'allow');
  }
});

test('notify detect --write and notify test: orchestrator allowed, subagents denied', () => {
  assert.equal(run('notify detect --write --json', main), 'allow');
  assert.equal(run('notify test --json', main), 'allow');
  assert.equal(run('notify detect --write', sub), 'deny');
  assert.equal(run('notify test', sub), 'deny');
});

test('install-settings without --check is not read-only: subagents are denied, the main session is asked once', () => {
  assert.equal(run('config install-settings --auto', sub), 'deny');
  assert.equal(run('config install-settings --auto', main), 'ask');
});
