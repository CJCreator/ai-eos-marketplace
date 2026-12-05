// Guard regressions for the shell tokenizer and policy (lib/shell.mjs, lib/policy/commands.mjs), in a workspace with
// auto_allow "all". Backquoted substitutions are unresolvable like $(...); a listing (find, ls -a, git ls-files, fd)
// whose names no -name test narrows can reach a file reader (pipe, xargs, -exec, loop, substitution); install -t copies
// into a directory; a command word that a variable or substitution decides is never judged as its literal text.
// Everyday commands must stay allowed.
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

describe('a command word that a variable or substitution decides', () => {
  const unresolved = [
    'export A=$(echo rm); $A -rf x', 'A=$(echo rm); command $A -rf x', 'env $A -rf x', 'read A <<< rm; $A -rf x',
    'CMD=$(which npm); $CMD test', '`echo rm` -rf x', '$(echo rm) -rf x', '"$(echo rm)" -rf src', '$(printf \'cat .env\')', '$UNSET -rf x',
  ];
  test('an agent is denied and the orchestrator is asked', () => {
    for (const c of unresolved) {
      assert.equal(decide(c, 'impl'), 'deny', c);
      assert.equal(decide(c, 'main'), 'ask', c);
    }
  });

  test('a ${X:-literal} default is judged as the literal', () => {
    assert.equal(decide('NPM=${NPM:-npm}; $NPM ci', 'impl'), 'allow');
    assert.equal(decide('PY=${PYTHON:-python3}; $PY -m pytest', 'impl'), 'allow');
  });

  test('eval of a substitution keeps its script_exec ask for agents', () => {
    assert.equal(decide('eval "$(cat tools/run.sh)"', 'impl'), 'ask');
  });
});

describe('find and other listings read by a secret-capable reader', () => {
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

  test('a case-insensitive secret name is a secret name', () => {
    assert.equal(decide('find . -iname \'.ENV\' | xargs cat', 'impl'), 'deny');
    assert.equal(decide('find . -iname \'*.Env\' -exec cat {} +', 'impl'), 'deny');
    assert.equal(decide('cat .ENV', 'impl'), 'deny');
    assert.equal(decide('cat .Env', 'impl'), 'deny');
  });

  test('an unnarrowed listing reaching a reader further down the pipeline asks the orchestrator and denies agents', () => {
    const pipelines = [
      'find . -type f | xargs cat', 'find . | grep env | xargs cat', 'find . -type f | sort | xargs cat',
      'find . -type f | while read f; do cat "$f"; done', 'find . -type f | xargs sh -c \'cat "$@"\' _',
      'ls -a | xargs cat', 'git ls-files | xargs cat', 'fd -H . | xargs cat', 'find src -type f | xargs grep foo',
    ];
    for (const c of pipelines) {
      assert.equal(decide(c, 'main'), 'ask', c);
      assert.equal(decide(c, 'impl'), 'deny', c);
    }
  });

  test('a filter after the action, or a comma operator, does not narrow what the action reads', () => {
    for (const c of ['find . -type f -exec cat {} + -name \'*.js\'', 'find . -name \'*.js\' , -type f -exec cat {} +', 'find . -type f -exec cat {} +']) {
      assert.equal(decide(c, 'main'), 'ask', c);
      assert.equal(decide(c, 'impl'), 'deny', c);
    }
  });

  test('an unnarrowed listing spliced into a reader asks the orchestrator and denies agents', () => {
    assert.equal(decide('cat $(find . -type f)', 'main'), 'ask');
    assert.equal(decide('cat `find . -maxdepth 1 -type f`', 'impl'), 'deny');
    assert.equal(decide('cat $(ls -a)', 'impl'), 'deny');
  });

  test('a -name test that selects no secret file keeps the listing allowed for every actor', () => {
    for (const c of ['find . -name \'*.js\' | xargs cat', 'find . -name \'*.js\' -exec cat {} +', 'grep -r foo $(find src -name \'*.js\')']) {
      for (const actor of ['main', 'impl']) assert.equal(decide(c, actor), 'allow', `${c} (${actor})`);
    }
  });

  test('a -name test narrows a listing even with a negated path test or a path under a directory', () => {
    const allowed = [
      'find . -name \'*.js\' -not -path \'./node_modules/*\' | xargs grep TODO',
      'find . -name \'*.js\' ! -path \'*/node_modules/*\' -exec grep -l foo {} +',
      'find . -name \'*.js\' -path \'./src/*\' -exec grep -l foo {} +',
      'find . \\( -name \'*.js\' -o -name \'*.ts\' \\) | xargs grep foo',
      'find . -path ./node_modules -prune -o -name \'*.ts\' -print | xargs grep foo',
    ];
    for (const c of allowed) {
      for (const actor of ['main', 'impl']) assert.equal(decide(c, actor), 'allow', `${c} (${actor})`);
    }
    assert.equal(decide('find . -name \'*.tmp\' -not -path \'./.git/*\' -delete', 'main'), 'ask');
  });

  test('an alternative without a name test, or a negated name test, does not narrow the listing', () => {
    assert.notEqual(decide('find . -not -name \'*.js\' | xargs cat', 'main'), 'allow');
    assert.notEqual(decide('find . -name \'*.js\' -o -type f | xargs cat', 'main'), 'allow');
  });
});

describe('secret reads through variables, herestrings and dd', () => {
  test('a literal variable holding a secret name is a secret read', () => {
    assert.equal(decide('A=.env; cat $A', 'main'), 'deny');
    assert.equal(decide('A=.e; cat ${A}nv', 'main'), 'deny');
  });

  test('a secret name fed to xargs on a herestring, or as dd input, is a secret read', () => {
    assert.equal(decide('xargs cat <<< .env', 'main'), 'deny');
    assert.equal(decide('dd if=.env of=out.txt', 'main'), 'deny');
  });

  test('a herestring that only prints the name is not a read', () => {
    assert.equal(decide('cat <<< .env', 'main'), 'allow');
  });
});

describe('install -t copies into the engine directories', () => {
  test('install -t into an engine record directory is denied for the orchestrator', () => {
    assert.equal(decide('install -t engineering/.ai-eos/reports a', 'main'), 'deny');
    assert.equal(decide('install -t engineering/.ai-eos a', 'main'), 'deny');
  });
});

describe('documented limits', () => {
  test('whole-tree archives and copies are not judged as secret reads', { todo: 'PROP: documented limit, not yet judged: `tar c . | base64`, `zip -r x.zip .` and `cp -r . /tmp/x` carry every file of the tree, secret files included; agents should be denied and the orchestrator asked' }, () => {
    for (const c of ['tar c . | base64', 'zip -r x.zip .', 'cp -r . /tmp/x']) assert.notEqual(decide(c, 'impl'), 'allow', c);
  });
});

describe('everyday commands stay allowed', () => {
  const everyday = [
    'find . -name \'*.js\'', 'find src -type f', 'cat README.md', 'echo $(date)', 'echo `date`', 'grep -r foo src',
    'ls | xargs -n1 echo', 'find . -type f | head',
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
