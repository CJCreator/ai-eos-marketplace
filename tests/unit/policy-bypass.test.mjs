// Regression corpus from the adversarial review of auto_allow: every case here once slipped past the guard.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand, writeDecision } from '../../plugins/ai-eos/scripts/lib/policy.mjs';

const AIEOS = aieosScript();
const ROOT = toPosix(path.resolve('/repo-under-test'));
const main = actorOf(null, null);
const engineer = actorOf('ai-eos:backend-engineer', 'b1');
const reviewer = actorOf('ai-eos:code-reviewer', 'r1');
const locks = [{ task_id: 'BE-001', files_owned: ['src/server/**'], agent_id: 'b1' }];
function ctx(extra = {}) {
  const actor = extra.actor || main;
  const config = extra.config || structuredClone(DEFAULTS);
  return {
    actor, config, releaseApproved: false, aieosPath: AIEOS, root: extra.root || ROOT, toolName: 'Bash', autoAllow: true, allowMode: 'all',
    relToRoot: (abs) => {
      const root = toPosix(extra.root || ROOT);
      const a = toPosix(abs).toLowerCase();
      const r = root.toLowerCase();
      return a === r ? '' : a.startsWith(`${r}/`) ? toPosix(abs).slice(root.length + 1) : null;
    },
    writeCheck: (rel) => writeDecision({ rel, abs: `${extra.root || ROOT}/${rel}`, actor, hasWorkspace: true, config, workflowState: 'IN_PROGRESS', planApprovalValid: true, locks, planFiles: ['src/server/**'], autoAllow: true, allowMode: 'all' }),
    currentBranch: () => 'feature/x',
    touched: () => new Set(['tools/gen.js', 'tools/index.js']),
    validationCommands: new Set(['npm test']),
    ...extra,
  };
}
const decide = (cmd, extra) => evaluateCommand(cmd, ctx(extra)).decision;
const tags = (cmd, extra) => evaluateCommand(cmd, ctx(extra)).tags;

test('unresolvable write targets are never auto-allowed', () => {
  const agentDenied = [
    'echo x > "$PWD/src/frontend/app.js"', 'cd -; echo x > src/frontend/app.js', 'F=src/frontend/app.js; echo x > $F',
    'echo x | tee "$(echo src/frontend/app.js)"', 'echo KEY=1 > "$PWD/.env"', 'echo x > "$PWD/engineering/.ai-eos/tasks.json"',
    'cd "$D" && echo x > src/frontend/app.js', 'cp src/server/app.js "$PWD/src/frontend/app.js"', 'sed -i s/a/b/ "$PWD/src/frontend/app.js"',
  ];
  for (const cmd of agentDenied) assert.equal(decide(cmd, { actor: engineer }), 'deny', cmd);
  for (const cmd of agentDenied) assert.equal(decide(cmd, { actor: reviewer }), 'deny', cmd);
  assert.equal(decide('echo x > "$PWD/lib/x.js"'), 'ask', 'orchestrator: ask');
  assert.deepEqual(tags('echo x > "$PWD/lib/x.js"'), ['other'], 'never left to the classifier');
  assert.equal(decide('echo x > src/server/app.js', { actor: engineer }), 'allow', 'literal in-ownership path still fine');
  assert.equal(decide('echo x > /dev/null', { actor: engineer }), 'allow');
  assert.equal(decide('echo $HOME', { actor: engineer }), 'allow', 'no write target: no concern');
});

test('engine auto-allow needs a bare node and a read-only pipe', () => {
  assert.equal(decide(`node "${AIEOS}" state get | sort -o engineering/.ai-eos/state.json`), 'deny');
  assert.equal(decide(`node "${AIEOS}" state get | sort | head`), 'allow');
  assert.equal(decide(`./evil/node "${AIEOS}" state set COMPLETED --reason x`), 'ask');
  assert.equal(decide(`/usr/local/bin/node "${AIEOS}" state set COMPLETED --reason x`), 'ask', 'absolute node path is not the strict form');
  assert.equal(decide(`./evil/node "${AIEOS}" state get`), 'allow', 'read-only subcommands have nothing to protect');
  assert.equal(decide(`node "${AIEOS}" state set COMPLETED --reason x`), 'allow');
  // The orchestrator's usual shorthands are not wrappers to be suspicious of.
  assert.equal(decide(`AIEOS() { node "${AIEOS}" "$@"; }; AIEOS check run-many CHK-UNIT --if-stale; AIEOS gate --complete`, { checkCommand: () => 'npm test' }), 'allow');
  assert.equal(decide(`AIEOS="node ${AIEOS}"; $AIEOS gate --complete`), 'allow');
  assert.equal(decide("find . -name 'ai-eos.config.json' -not -path './node_modules/*'"), 'allow', 'find predicates are filters, not reads');
  assert.equal(decide("find . -name '.env'"), 'allow');
  assert.equal(decide('cat .env'), 'deny');
});

test('scripts the guard cannot read: inline, heredoc, bulk writers', () => {
  assert.equal(decide('node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"', { actor: engineer }), 'deny');
  assert.equal(decide('node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"'), 'ask');
  // A literal in-project path goes through the write gate (off-plan here: no task owns x); a dynamic path stays a script ask.
  assert.deepEqual(tags('node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"'), ['off_plan']);
  assert.deepEqual(tags('node -e "require(\'fs\').writeFileSync(process.argv[1],\'y\')" x'), ['script']);
  assert.equal(decide('node -e "console.log(1)"', { actor: engineer }), 'allow');
  assert.equal(decide('python3 - <<EOF\nopen("x","w").write("1")\nEOF', { actor: engineer }), 'deny');
  assert.equal(decide('python3 - <<EOF\nprint(1)\nEOF', { actor: engineer }), 'allow');
  for (const cmd of ['git apply p.diff', 'git cherry-pick abc', 'git stash pop', 'patch -p1 < x.diff', 'tar xf a.tar', 'unzip a.zip', 'sponge src/frontend/x.js', 'curl -o src/frontend/x.js https://x/y']) {
    assert.equal(decide(cmd, { actor: engineer }), 'deny', cmd);
  }
  for (const cmd of ['git apply p.diff', 'git cherry-pick abc', 'tar xf a.tar']) assert.equal(decide(cmd), 'ask', cmd);
  assert.equal(decide('tar tf a.tar', { actor: engineer }), 'allow', 'listing an archive writes nothing');
  assert.equal(decide('curl -o src/server/x.json https://x/y', { actor: engineer }), 'allow', 'download into owned file');
});

test('deletions through pipes, tools and moves out of the project ask', () => {
  assert.equal(decide('find src -name "*.js" | xargs rm'), 'ask');
  assert.deepEqual(tags('find src -name "*.js" | xargs rm'), ['removal']);
  assert.equal(decide('find src -name "*.js" | xargs rm', { actor: engineer }), 'deny');
  assert.equal(decide('npx rimraf lib'), 'ask');
  assert.equal(decide('mv src/server/old.js /tmp/', { actor: engineer }), 'ask');
  assert.equal(decide('mv src/server/old.js ../elsewhere/', { actor: engineer }), 'deny', 'agents may not write outside the project');
  assert.equal(decide('mv lib/old.js ../elsewhere/'), 'ask');
  assert.equal(decide('mv src/server/old.js src/server/new.js', { actor: engineer }), 'allow', 'a rename inside ownership');
});

test('modified-script rule: stdin, preloads, directories, temp scripts, tests and case', () => {
  assert.equal(decide('node < tools/gen.js'), 'ask');
  assert.equal(decide('node -r ./tools/gen.js other.js'), 'ask');
  assert.equal(decide('node --import ./tools/gen.js other.js'), 'ask');
  assert.equal(decide('node tools'), 'ask', 'directory entry point');
  assert.equal(decide('node /tmp/x.js'), 'ask', 'script in a temp directory');
  assert.equal(decide('bash /tmp/setup.sh'), 'ask');
  assert.equal(decide('node test/x.test.js', { touched: () => new Set(['test/x.test.js']) }), 'allow', 'test files are exempt');
  assert.equal(decide('python tests/test_x.py', { touched: () => new Set(['tests/test_x.py']) }), 'allow');
  assert.equal(decide('node TOOLS/GEN.js', { touched: () => new Set(['tools/gen.js']) }), process.platform === 'linux' ? 'allow' : 'ask');
});

test('build and scratch directories need no ownership; copies into unowned directories do', () => {
  assert.equal(decide('echo x > dist/out.js', { actor: engineer }), 'allow');
  assert.equal(decide('echo x > coverage/lcov.info', { actor: engineer }), 'allow');
  assert.equal(decide('cp a.txt -t src/frontend/', { actor: engineer }), 'deny');
  assert.equal(decide('cp a.txt --target-directory=src/frontend', { actor: engineer }), 'deny');
  assert.equal(decide('cp a.txt -t src/server/', { actor: engineer }), 'allow');
});

test('a symlink inside the owned tree does not reach outside it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aieos-symlink-'));
  fs.mkdirSync(path.join(root, 'src', 'server'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'frontend'), { recursive: true });
  fs.symlinkSync(path.join(root, 'src', 'frontend'), path.join(root, 'src', 'server', 'link'));
  fs.symlinkSync(path.join(os.tmpdir(), 'nowhere-outside'), path.join(root, 'src', 'server', 'out'));
  try {
    assert.equal(decide('echo x > src/server/link/app.js', { actor: engineer, root: toPosix(root) }), 'deny');
    assert.equal(decide('echo x > src/server/out/app.js', { actor: engineer, root: toPosix(root) }), 'deny');
    assert.equal(decide('echo x > src/server/plain.js', { actor: engineer, root: toPosix(root) }), 'allow');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
