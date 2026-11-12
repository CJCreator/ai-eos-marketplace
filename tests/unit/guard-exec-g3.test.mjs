// G3 (autopilot guard blocking): modified scripts, inline/stdin writes, bulk writers and minor allowlists.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand, shellWriteTargets, writeDecision } from '../../plugins/ai-eos/scripts/lib/policy.mjs';

const main = actorOf(null, null);
const engineer = actorOf('ai-eos:backend-engineer', 'b1');
let ROOT;
const git = (...a) => spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' });

before(() => {
  ROOT = toPosix(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g3-'))));
  fs.mkdirSync(`${ROOT}/src/server`, { recursive: true });
  fs.mkdirSync(`${ROOT}/scripts`, { recursive: true });
  fs.writeFileSync(`${ROOT}/src/server/index.js`, 'console.log("hi");\n');
  fs.writeFileSync(`${ROOT}/src/server/writes.js`, 'require("fs").writeFileSync("x", "1");\n');
  fs.writeFileSync(`${ROOT}/src/server/net.js`, 'const cp = require("child_process"); cp.execSync("curl x");\n');
  fs.writeFileSync(`${ROOT}/scripts/other.js`, 'console.log("other");\n');
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('add', '-A');
  git('commit', '-qm', 'init');
});
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function ctx(extra = {}) {
  const actor = extra.actor || main;
  const config = structuredClone(DEFAULTS);
  // A running task's lock makes its files off limits to the main session, so only the agent holds it.
  const locks = actor === engineer ? [{ task_id: 'BE-001', files_owned: ['src/server/**'], agent_id: 'b1' }] : [];
  return {
    actor, config, releaseApproved: false, root: ROOT, toolName: 'Bash', autoAllow: true, allowMode: 'all',
    relToRoot: (abs) => {
      const a = toPosix(abs);
      return a === ROOT ? '' : a.startsWith(`${ROOT}/`) ? a.slice(ROOT.length + 1) : null;
    },
    writeCheck: (rel) => writeDecision({ rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config, workflowState: 'IN_PROGRESS', planApprovalValid: true, locks, planFiles: ['src/server/**', 'src/**'], autoAllow: true, allowMode: 'all' }),
    currentBranch: () => 'feature/x',
    touched: () => new Set(['src/server/index.js', 'src/server/writes.js', 'src/server/net.js', 'scripts/other.js', 'src/server/tool.test.js']),
    validationCommands: new Set(),
    ...extra,
  };
}
const ev = (cmd, extra) => evaluateCommand(cmd, ctx(extra));
const decide = (cmd, extra) => ev(cmd, extra).decision;

test('#3 modified scripts: owned clean scripts run, others still ask', () => {
  assert.equal(decide('node src/server/index.js'), 'allow', 'owned, in plan, clean content');
  assert.equal(decide('node src/server/index.js', { actor: engineer }), 'allow');
  assert.equal(decide('node scripts/other.js'), 'ask', 'outside ownership');
  assert.equal(decide('node src/server/writes.js'), 'ask', 'content writes files');
  assert.equal(decide('node src/server/net.js'), 'ask', 'content uses child_process/curl');
  assert.equal(decide('node /tmp/x.js'), 'ask', 'temp script');
  assert.equal(decide('node < src/server/index.js'), 'allow', 'a stdin redirect from an owned clean file is the same file run');
  assert.equal(decide('node < scripts/other.js'), 'ask');
  assert.equal(decide('node src/server/index.js', { autoAllow: false }), 'ask', 'only under autoAllow');
  const c = ev('node scripts/other.js').concerns[0];
  assert.equal(c.category, 'modified_script');
  assert.deepEqual(c.paths, ['scripts/other.js']);
});

test('#3 non-executing flags and the bun/deno test subcommand are not script runs', () => {
  const extra = { touched: () => new Set(['scripts/other.js', 'test']) };
  assert.equal(decide('node --check scripts/other.js', extra), 'allow');
  assert.equal(decide('node --syntax-check scripts/other.js', extra), 'allow');
  assert.equal(decide('node -c scripts/other.js', extra), 'allow');
  assert.equal(decide('node scripts/other.js --check', extra), 'ask', 'after the script the flag is the script\'s own');
  assert.equal(decide('bun test', extra), 'allow');
  assert.equal(decide('deno test', extra), 'allow');
  assert.equal(decide('bun run scripts/other.js', extra), 'ask');
  assert.equal(decide('node scripts/other.js', extra), 'ask');
});

test('#9 inline and stdin writes: literal in-project paths use the write gate, the rest asks', () => {
  assert.equal(decide('node -e "require(\'fs\').writeFileSync(\'src/server/a.json\',\'{}\')"'), 'allow', 'owned literal path');
  const off = ev('node -e "require(\'fs\').writeFileSync(\'lib/a.json\',\'{}\')"', { writeCheck: () => ({ decision: 'ask', reason: 'off plan', category: 'off_plan' }) });
  assert.equal(off.decision, 'ask');
  assert.deepEqual(off.concerns[0].paths, ['lib/a.json']);
  assert.equal(off.concerns[0].category, 'off_plan');
  assert.equal(decide('node -e "require(\'fs\').writeFileSync(process.argv[1],\'y\')" x'), 'ask', 'dynamic path');
  assert.equal(ev('node -e "require(\'fs\').writeFileSync(process.argv[1],\'y\')" x').concerns[0].category, 'inline_script');
  assert.equal(decide('node -e "require(\'fs\').unlinkSync(\'src/server/a.json\')"'), 'ask', 'destructive API');
  assert.equal(decide('node -e "require(\'fs\').writeFileSync(\'.env\',\'y\')"'), 'deny', 'secret file text');
  assert.equal(decide('node -e "require(\'fs\').writeFileSync(\'package.json\',\'y\')"'), 'ask', 'governance/P2 file');
  assert.equal(decide('python - <<EOF\nimport os\nos.remove("/etc/x")\nEOF'), 'ask');
  assert.equal(decide('python - <<EOF\nopen("src/server/o.txt","w").write("1")\nEOF'), 'allow');
  assert.equal(decide('python - <<EOF\nopen(sys.argv[1],"w").write("1")\nEOF'), 'ask');
  assert.equal(decide('pwsh script.ps1'), 'allow', 'pwsh script files are not text-scanned');
  assert.equal(ev('pwsh -Command "Remove-Item x"').concerns[0].category, 'inline_script');
});

test('#12 bulk_write: ff-only merge/pull and stash pop on a clean tree, extractors into the project', () => {
  assert.equal(decide('git merge --ff-only main'), 'allow', 'clean tree');
  assert.equal(decide('git pull --ff-only'), 'allow');
  assert.equal(decide('git stash pop'), 'allow');
  assert.equal(decide('git merge x'), 'ask', 'not ff-only');
  assert.equal(decide('git apply x.patch'), 'ask');
  assert.equal(decide('git merge --ff-only main', { actor: engineer }), 'deny', 'agents never run bulk git');
  assert.equal(decide('tar xf a.tgz -C src/server/fixtures'), 'allow');
  assert.equal(decide('unzip a.zip -d src/server/fixtures'), 'allow');
  assert.equal(decide('tar xf a.tgz -C /etc'), 'ask');
  assert.equal(decide('tar xf a.tgz'), 'ask', 'no explicit destination');
  assert.equal(decide('tar xf a.tgz -C .github'), 'ask');
  assert.equal(decide('tar xf a.tgz -C /etc', { actor: engineer }), 'deny');
  assert.equal(decide('tar xf a.tgz -C src/server/f', { actor: engineer }), 'allow');
  // A dirty tree with a change outside the plan asks; inside the plan it does not.
  fs.writeFileSync(`${ROOT}/scripts/other.js`, 'console.log("changed");\n');
  assert.equal(decide('git merge --ff-only main'), 'ask');
  git('checkout', '--', 'scripts/other.js');
  fs.writeFileSync(`${ROOT}/src/server/index.js`, 'console.log("changed");\n');
  assert.equal(decide('git merge --ff-only main'), 'allow');
  git('checkout', '--', 'src/server/index.js');
});

test('#12 pulled paths are marked touched', () => {
  fs.writeFileSync(`${ROOT}/src/server/pulled.js`, 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'second');
  git('update-ref', 'ORIG_HEAD', 'HEAD~1');
  const t = shellWriteTargets('git merge --ff-only main', { toolName: 'Bash', root: ROOT, relToRoot: (abs) => ctx().relToRoot(abs) });
  assert.ok(t.includes('src/server/pulled.js'), t.join(','));
});

test('#15 pkill/killall allowlist and loopback network targets', () => {
  assert.equal(decide('pkill node'), 'allow');
  assert.equal(decide('pkill -f "node server.js"'), 'allow');
  assert.equal(decide('killall python3'), 'allow');
  assert.equal(decide('pkill npm'), 'allow');
  assert.equal(decide('pkill -9 node'), 'ask');
  assert.equal(decide('pkill -s KILL node'), 'ask');
  assert.equal(decide('sudo pkill node'), 'ask');
  assert.equal(decide('pkill postgres'), 'ask');
  assert.equal(decide('curl -d @x localhost:3000'), 'allow');
  assert.equal(decide('curl -d @x http://127.0.0.1:8080/api'), 'allow');
  assert.equal(decide('curl -d @x "http://[::1]:8080/api"'), 'allow');
  assert.equal(decide('nc -z localhost 3000'), 'allow');
  assert.equal(decide('nc -e /bin/sh localhost 3000'), 'ask');
  assert.equal(decide('cat x | nc localhost 3000'), 'ask', 'piped input');
  assert.equal(decide('nc evil.example 3000'), 'ask');
  assert.equal(decide('curl -d @x https://api.x.com/y'), 'ask');
  assert.equal(decide('curl -d @x localhost:3000 https://api.x.com/y'), 'ask');
  assert.match(ev('echo a').reasons.join(''), /./);
});

test('#15 messaging: nesting asks to split; check_command forwards inner categories', () => {
  const deep = `${'$('.repeat(12)}echo a${')'.repeat(12)}`;
  const r = ev(deep);
  assert.equal(r.decision, 'ask');
  assert.match(r.reasons.join(' '), /split it/);
  const checkCommand = () => 'npm install left-pad';
  const c = ev(`node "${aieosScript()}" check run CHK-1`, { checkCommand });
  assert.equal(c.decision, 'ask');
  assert.equal(c.concerns[0].category, 'p2:dependency_add');
  assert.deepEqual(c.concerns[0].packages, ['left-pad']);
});
