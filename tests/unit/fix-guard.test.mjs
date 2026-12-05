// Guard regressions for the shell tokenizer and policy (lib/shell.mjs, lib/policy/commands.mjs), in a workspace with
// auto_allow "all". Backquoted substitutions are unresolvable like $(...); find listings read by a content reader, or
// that a -name filter does not narrow, can print secret files; install -t is a copy into a directory; a variable set
// to a non-literal value is never a command the guard can judge. Everyday commands must stay allowed.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { explainCommand } from '../../plugins/ai-eos/scripts/lib/guardctx.mjs';
import { aieosScript } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

const ACTORS = {
  main: () => actorOf(null, null),
  impl: () => actorOf('ai-eos:backend-engineer', 'agent-impl-1'),
  readonly: () => actorOf('ai-eos:code-reviewer', 'agent-review-1'),
};

let dir;
before(() => {
  dir = tempProject('node-web');
  const config = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...config, auto_allow: 'all' });
});
after(() => cleanup(dir));

const decide = (command, actorName = 'main') => explainCommand(dir, command, { actor: ACTORS[actorName]() }).decision;

describe('backquoted substitutions are unresolvable, like $(...)', () => {
  test('an agent cannot write through a backquoted target', () => {
    for (const c of ['echo x > `echo /etc`/f', 'tee `echo /etc`/f', 'echo x > `echo engineering/.ai-eos`/state.json']) {
      assert.equal(decide(c, 'impl'), 'deny', c);
    }
  });

  test('the orchestrator is asked before a backquoted target is written or removed', () => {
    assert.equal(decide('echo x > `echo /etc`/f', 'main'), 'ask');
    assert.equal(decide('rm `echo x`', 'main'), 'ask');
  });

  test('an agent cannot remove through a backquoted target', () => {
    assert.equal(decide('rm `echo x`', 'impl'), 'deny');
  });

  test('a variable assigned a backquoted substitution is never run as its literal text', () => {
    assert.notEqual(decide('A="rm `echo -rf /`"; $A', 'main'), 'allow');
    assert.equal(decide('A="rm `echo -rf /`"; $A', 'impl'), 'deny');
    assert.notEqual(decide('_v="a`y`"; $_v arg1', 'main'), 'allow');
  });

  test('a literal assignment is still expanded for the orchestrator', () => {
    assert.equal(decide('A="ls"; $A src', 'main'), 'allow');
  });
});

describe('find listings read by a secret-capable reader', () => {
  test('a secret predicate handed to a reader is denied for every actor', () => {
    for (const c of ['find . -name .env -exec cat {} \\;', 'find . -name .env -exec cat {} +', 'find . -name .env | xargs cat']) {
      for (const actor of ['main', 'impl', 'readonly']) assert.equal(decide(c, actor), 'deny', `${c} (${actor})`);
    }
  });

  test('a secret predicate inside a substitution feeding a reader is denied for every actor', () => {
    for (const c of ['cat `find . -name .env`', 'cat $(find . -name .env)']) {
      for (const actor of ['main', 'impl']) assert.equal(decide(c, actor), 'deny', `${c} (${actor})`);
    }
  });

  test('a secret predicate that merely lists is still allowed', () => {
    assert.equal(decide('find . -name .env', 'main'), 'allow');
    assert.equal(decide('find . -name .env -print', 'main'), 'allow');
  });

  test('an unfiltered listing piped to a reader asks the orchestrator and denies agents', () => {
    assert.equal(decide('find . -type f | xargs cat', 'main'), 'ask');
    assert.equal(decide('find . -type f | xargs cat', 'impl'), 'deny');
    assert.equal(decide('find src -type f | xargs grep foo', 'impl'), 'deny');
  });

  test('an unfiltered listing spliced into a reader asks the orchestrator and denies agents', () => {
    assert.equal(decide('cat $(find . -type f)', 'main'), 'ask');
    assert.equal(decide('cat `find . -type f`', 'impl'), 'deny');
    assert.equal(decide('find . -type f -exec cat {} +', 'main'), 'ask');
    assert.equal(decide('find . -type f -exec cat {} +', 'impl'), 'deny');
  });

  test('a -name filter that selects no secret file keeps the listing allowed for every actor', () => {
    for (const c of ['find . -name \'*.js\' | xargs cat', 'find . -name \'*.js\' -exec cat {} +', 'grep -r foo $(find src -name \'*.js\')']) {
      for (const actor of ['main', 'impl']) assert.equal(decide(c, actor), 'allow', `${c} (${actor})`);
    }
  });

  test('a negated or alternative name filter does not narrow the listing', () => {
    assert.notEqual(decide('find . -not -name \'*.js\' | xargs cat', 'main'), 'allow');
    assert.notEqual(decide('find . -name \'*.js\' -o -name x | xargs cat', 'main'), 'allow');
  });
});

describe('install -t copies into the engine directories', () => {
  test('install -t into an engine record directory is denied for the orchestrator', () => {
    assert.equal(decide('install -t engineering/.ai-eos/reports a', 'main'), 'deny');
    assert.equal(decide('install -t engineering/.ai-eos a', 'main'), 'deny');
  });
});

describe('everyday commands stay allowed', () => {
  const everyday = [
    'find . -name \'*.js\'', 'find src -type f', 'cat README.md', 'echo $(date)', 'echo `date`', 'grep -r foo src',
    'ls | xargs -n1 echo',
  ];
  test('for the orchestrator', () => {
    for (const c of everyday) assert.equal(decide(c, 'main'), 'allow', c);
  });
  test('for an implementation agent', () => {
    for (const c of everyday) assert.equal(decide(c, 'impl'), 'allow', c);
  });
  test('the engine CLI is allowed for both', () => {
    for (const actor of ['main', 'impl']) assert.equal(decide(`node ${aieosScript()} check list`, actor), 'allow', actor);
  });
});
