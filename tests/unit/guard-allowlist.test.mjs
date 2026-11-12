// 1.11 guard hardening: the positive allowlist (auto_allow modes), asks that no longer depend on auto_allow,
// the new ask categories (runner_exec, container_run, tree_wide_write, script_exec, git_history), and the
// invalid-config behaviour (loadGuardConfig, applyConfigGate, guards on a broken ai-eos.config.json).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { validateWith } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { DEFAULTS, loadGuardConfig } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { NEVER_TAGS } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { applyConfigGate, explainCommand, insideEnvelope, NEVER_CATEGORIES } from '../../plugins/ai-eos/scripts/lib/guardctx.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand, writeDecision } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { aieos, cleanup, decisionOf, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const ROOT = toPosix(path.resolve('/repo-under-test'));
const main = actorOf(null, null);
const engineer = actorOf('ai-eos:backend-engineer', 'b1');
const reviewer = actorOf('ai-eos:code-reviewer', 'r1');
const locks = [{ task_id: 'BE-001', files_owned: ['src/server/**'], agent_id: 'b1' }];
const planFiles = ['src/server/**'];

function ctx(extra = {}) {
  const actor = extra.actor || main;
  const config = extra.config || structuredClone(DEFAULTS);
  const allowMode = extra.allowMode;
  return {
    actor, config, releaseApproved: false, aieosPath: aieosScript(), root: ROOT, toolName: 'Bash', autoAllow: true, allowMode, locksHeld: true,
    relToRoot: (abs) => { const a = toPosix(abs); return a === ROOT ? '' : a.startsWith(`${ROOT}/`) ? a.slice(ROOT.length + 1) : null; },
    writeCheck: (rel) => writeDecision({ rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config, workflowState: 'IN_PROGRESS', planApprovalValid: true, locks, planFiles, autoAllow: true, allowMode }),
    currentBranch: () => 'feature/x',
    validationCommands: new Set(['npm test', 'npm run lint']),
    ...extra,
  };
}
const decide = (cmd, extra) => evaluateCommand(cmd, ctx(extra)).decision;
const category = (cmd, extra) => evaluateCommand(cmd, ctx(extra)).categories[0] ?? null;

describe('allowMode: listed (default), all, engine', () => {
  const LISTED = [
    'git status', 'git diff HEAD~1', 'git log --oneline -5', 'git branch --show-current', 'git stash list', 'ls -la', 'pwd', 'tree src',
    'wc -l src/a.js', 'head -n 5 README.md', 'find . -name "*.js"', 'git status && git diff --stat', 'ls | head -5', 'git log | grep fix',
    'npm test', 'npm run lint', 'grep -rn TODO src', 'echo hello',
  ];
  for (const cmd of LISTED) test(`listed: "${cmd}" is allowed by the hook`, () => assert.equal(decide(cmd, { allowMode: 'listed' }), 'allow'));

  const UNLISTED = [
    'npm run build', 'node tools/gen.js', 'python3 tools/x.py', 'cargo run', 'make clean', 'docker compose up -d', 'docker run alpine echo hi',
    'git commit -m x', 'git checkout -b feature/y', 'git status > dist/out.txt', 'git status && npm run build', 'git -C ../x status', 'git diff --output=x.patch',
    'sort -o dist/out.txt in.txt', 'echo $(date)', 'curl https://example.com -o /tmp/x',
  ];
  for (const cmd of UNLISTED) test(`listed: "${cmd}" gets no opinion`, () => assert.equal(decide(cmd, { allowMode: 'listed' }), null));

  test('all keeps the 1.10 behaviour: every command without a concern is allowed', () => {
    for (const cmd of ['node tools/gen.js', 'python3 tools/x.py', 'cargo run', 'npm run build']) assert.equal(decide(cmd, { allowMode: 'all' }), 'allow', cmd);
  });
  test('engine (auto_allow off) allows no ordinary command, not even a registered check', () => {
    for (const cmd of ['git status', 'ls', 'npm test']) assert.equal(decide(cmd, { allowMode: 'engine' }), null, cmd);
  });
  test('the engine own commands are allowed in every mode', () => {
    for (const allowMode of ['listed', 'all', 'engine']) assert.equal(decide(`node "${aieosScript()}" state get`, { allowMode }), 'allow', allowMode);
  });
  test('a missing allowMode follows autoAllow: with it "listed", without it nothing is allowed', () => {
    assert.equal(decide('git status', {}), 'allow');
    assert.equal(decide('git status', { autoAllow: false }), null);
  });
  test('asks and denies never depend on the mode', () => {
    for (const allowMode of ['listed', 'all', 'engine']) {
      assert.equal(decide('rm -rf /', { allowMode }), 'deny', allowMode);
      assert.equal(decide('git push origin x', { allowMode }), 'ask', allowMode);
    }
  });
  test('regression: auto_allow off no longer drops the asks that auto_allow used to switch on', () => {
    // These asked only while autoAllow was true; the hook now passes autoAllow = "workspace present" in every mode.
    for (const cmd of ['node -e "require(\'fs\').writeFileSync(\'src/b.js\',\'x\')"', 'tar xf x.tgz', 'echo hi > $UNKNOWN/x', 'rm src/server/old.js']) {
      for (const allowMode of ['engine', 'listed', 'all']) assert.notEqual(decide(cmd, { allowMode }), null, `${cmd} (${allowMode})`);
      assert.notEqual(decide(cmd, { allowMode: 'engine' }), 'allow', cmd);
    }
  });
  test('writes: listed allows only in-plan, claimed or engineering files; all allows the rest; engine none', () => {
    const w = (rel, actor, allowMode) => writeDecision({ rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config: structuredClone(DEFAULTS), workflowState: 'IN_PROGRESS', planApprovalValid: true, locks: actor === engineer ? locks : [], planFiles, autoAllow: true, allowMode });
    assert.equal(w('src/server/app.js', main, 'listed').decision, 'allow');
    assert.equal(w('src/server/app.js', engineer, 'listed').decision, 'allow');
    assert.equal(w('engineering/notes/x.md', main, 'listed').decision, 'allow');
    assert.equal(w('src/server/app.js', main, 'engine').decision, null);
    assert.equal(w('src/elsewhere.js', main, 'all').decision, 'ask', 'off-plan still asks');
    assert.equal(w('docs/readme.md', actorOf('general-purpose', 'g1'), 'listed').decision, 'ask', 'off-plan for a non-AI-EOS subagent asks');
    assert.equal(w('src/server/app.js', engineer, 'engine').decision, null);
  });
});

describe('H: new asks', () => {
  // [command, main decision, main category, engineer decision]
  const TABLE = [
    // package runners
    ['npx some-unknown-pkg', 'ask', 'runner_exec', 'ask'],
    ['npx -y cowsay hi', 'ask', 'runner_exec', 'ask'],
    ['pnpm dlx some-pkg', 'ask', 'runner_exec', 'ask'],
    ['yarn dlx some-pkg', 'ask', 'runner_exec', 'ask'],
    ['npm exec -- some-pkg', 'ask', 'runner_exec', 'ask'],
    ['bunx some-pkg', 'ask', 'runner_exec', 'ask'],
    ['uvx some-tool', 'ask', 'runner_exec', 'ask'],
    ['pipx run some-tool', 'ask', 'runner_exec', 'ask'],
    ['npx tsc --noEmit', null, null, null],
    ['npx jest src/a.test.js', null, null, null],
    ['npx vitest run', null, null, null],
    ['npx --no-install some-pkg', null, null, null],
    // containers
    ['docker run -v /:/h alpine sh', 'ask', 'container_run', 'deny'],
    ['docker run --privileged alpine sh', 'ask', 'container_run', 'deny'],
    ['podman run --privileged alpine sh', 'ask', 'container_run', 'deny'],
    ['docker run -v /var/run/docker.sock:/s alpine sh', 'ask', 'container_run', 'deny'],
    ['docker run --rm --mount type=bind,source=/etc,target=/e alpine sh', 'ask', 'container_run', 'deny'],
    ['docker run --rm -v $PWD:/w alpine rm -rf /w/src', 'ask', 'container_run', 'deny'],
    ["docker exec -it app sh -c 'rm -rf /app/data'", 'ask', 'container_run', 'deny'],
    ['docker build https://example.com/x.git', 'ask', 'container_run', 'deny'],
    ['docker run --rm -v ./data:/d alpine ls', null, null, null],
    ['docker run --rm -v cache:/c alpine ls', null, null, null],
    ['docker build -t x .', null, null, null],
    // tree-wide formatters while task locks are held
    ['npx prettier --write .', 'ask', 'tree_wide_write', 'deny'],
    ['npx eslint --fix .', 'ask', 'tree_wide_write', 'deny'],
    ['npm run lint -- --fix', 'ask', 'tree_wide_write', 'deny'],
    ['npm run format', 'ask', 'tree_wide_write', 'deny'],
    ['black .', 'ask', 'tree_wide_write', 'deny'],
    ['gofmt -w .', 'ask', 'tree_wide_write', 'deny'],
    ['cargo fmt', 'ask', 'tree_wide_write', 'deny'],
    ['dotnet format', 'ask', 'tree_wide_write', 'deny'],
    ['python3 -m black .', 'ask', 'tree_wide_write', 'deny'],
    ['ruff format .', 'ask', 'tree_wide_write', 'deny'],
    ['npx prettier --check .', null, null, null],
    ['black --check .', null, null, null],
    ['cargo fmt --check', null, null, null],
    ['npx eslint .', null, null, null],
    // formatters on explicit files go through the ownership gate
    ['npx prettier --write src/other/app.js', 'ask', 'off_plan', 'deny'],
    // git history edits
    ['git commit --amend -m x', 'ask', 'git_history', 'ask'],
    ['git commit --amend --no-edit', 'ask', 'git_history', 'ask'],
    ['git reset --soft HEAD~1', 'ask', 'git_history', 'ask'],
    ['git reset HEAD~2', 'ask', 'git_history', 'ask'],
    ['git switch -C feature/z', 'ask', 'git_history', 'ask'],
    ['git checkout -B feature/z', 'ask', 'git_history', 'ask'],
    ['git branch -f feature/z HEAD~1', 'ask', 'git_history', 'ask'],
    ['git branch -f main HEAD~1', 'deny', null, 'deny'],
    ['git checkout -B main HEAD~2', 'deny', null, 'deny'],
    ['git switch -C release/1.0', 'deny', null, 'deny'],
    ['git rm -r --cached .', 'ask', 'git_history', 'ask'],
    ["git -c alias.x='!sh -c id' x", 'ask', 'git_config', 'ask'],
    ['git -c core.fsmonitor=/tmp/x status', 'ask', 'git_config', 'ask'],
    ['git submodule update --init', 'ask', 'git_remote', 'ask'],
    ['git reset HEAD src/a.js', null, null, null],
    ['git commit -m x', null, null, null],
    // inline code, awk, find, xargs
    ['python3 -c \'import os;os.system("rm -rf src")\'', 'ask', 'inline_script', 'deny'],
    ['node -e \'require("child_process").execSync("rm -rf src")\'', 'ask', 'inline_script', 'deny'],
    ['awk \'BEGIN{system("rm -rf src")}\'', 'ask', 'inline_script', 'deny'],
    ['find src -delete', 'ask', 'bulk_delete', 'deny'],
    ['find src -name x -exec sed -i s/a/b/ {} +', 'deny', null, 'deny'],
    ['find src -name x -exec grep -l y {} +', null, null, null],
    ['xargs rm < list.txt', 'ask', 'bulk_delete', 'deny'],
    ['eval "$(cat tools/run.sh)"', 'ask', 'script_exec', 'ask'],
  ];
  for (const [cmd, mainDecision, cat, engDecision] of TABLE) {
    test(`main: ${cmd} -> ${mainDecision}`, () => {
      assert.equal(decide(cmd, { allowMode: 'listed' }), mainDecision);
      if (cat) assert.equal(category(cmd, { allowMode: 'listed' }), cat);
    });
    test(`implementation agent: ${cmd} -> ${engDecision}`, () => assert.equal(decide(cmd, { actor: engineer, allowMode: 'listed' }), engDecision));
  }

  test('a tree-wide formatter only asks the main session while task locks are held', () => {
    assert.equal(decide('npx prettier --write .', { locksHeld: false, allowMode: 'listed' }), null);
    assert.equal(decide('npx prettier --write .', { locksHeld: true, allowMode: 'listed' }), 'ask');
    assert.equal(decide('npx prettier --write .', { actor: engineer, locksHeld: false }), 'deny', 'an agent always holds a lock');
  });
  test('formatters on explicit files: the owner may, the main session may not touch a locked file', () => {
    assert.equal(decide('npx prettier --write src/server/app.js', { actor: engineer, allowMode: 'listed' }), null);
    assert.equal(decide('npx prettier --write src/server/app.js', { allowMode: 'listed' }), 'deny', 'owned by a running task');
  });
  test('read-only agents may not run formatters', () => {
    assert.equal(decide('npx prettier --write src/a.js', { actor: reviewer }), 'deny');
  });
  test('a runner of a project dependency or a local bin asks nothing', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    const manifest = readJson(dir, 'package.json');
    write(dir, 'package.json', { ...manifest, devDependencies: { ...(manifest.devDependencies || {}), 'my-dep-tool': '1.0.0' } });
    assert.equal(evaluateCommand('npx my-dep-tool run', { ...ctx(), root: dir, relToRoot: (abs) => (toPosix(abs).startsWith(`${toPosix(dir)}/`) ? toPosix(abs).slice(toPosix(dir).length + 1) : null) }).decision, null);
    assert.equal(evaluateCommand('npx other-tool run', { ...ctx(), root: dir }).decision, 'ask');
  });
  test('compose files that mount the host or run privileged ask for compose up', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    write(dir, 'docker-compose.yml', 'services:\n  a:\n    image: x\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n');
    assert.equal(evaluateCommand('docker compose up -d', { ...ctx(), root: dir }).decision, 'ask');
    write(dir, 'docker-compose.yml', 'services:\n  a:\n    image: x\n    volumes:\n      - ./data:/data\n');
    assert.equal(evaluateCommand('docker compose up -d', { ...ctx(), root: dir }).decision, null);
  });
  test('script_exec: a project script that writes, uses the network or is destructive asks, unless it is a registered check', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    write(dir, 'tools/clean.sh', '#!/bin/sh\nrm -rf build src\n');
    write(dir, 'tools/gen.py', 'import os\nos.system("make")\n');
    write(dir, 'tools/harmless.js', 'console.log("hi")\n');
    const c = (extra = {}) => ({ ...ctx(extra), root: dir, touched: () => new Set() });
    assert.equal(evaluateCommand('bash tools/clean.sh', c()).decision, 'ask');
    assert.equal(evaluateCommand('bash tools/clean.sh', c()).categories[0], 'script_exec');
    assert.equal(evaluateCommand('python3 tools/gen.py', c()).categories[0], 'script_exec');
    assert.equal(evaluateCommand('./tools/clean.sh', c()).decision, 'ask');
    assert.equal(evaluateCommand('node tools/harmless.js', c()).decision, null);
    assert.equal(evaluateCommand('bash tools/clean.sh', c({ validationCommands: new Set(['bash tools/clean.sh']) })).decision, 'allow', 'a registered validation command is trusted');
  });
});

describe('invalid config', () => {
  const project = () => { const d = tempProject('node-web'); dirs.push(d); return d; };
  const cfgPath = 'engineering/ai-eos.config.json';

  test('loadGuardConfig keeps the readable guard lists of a schema-invalid file', () => {
    const dir = project();
    write(dir, cfgPath, { schema_version: 1, bogus_key: true, guards: { extra_secret_paths: ['**/*.vault'], extra_blocked_commands: ['^danger\\b'], protected_branches: ['trunk'] }, deploy: { commands: ['ship it'] } });
    const r = loadGuardConfig(dir);
    assert.equal(r.invalid, true);
    assert.ok(r.errors.length > 0);
    assert.deepEqual(r.config.guards.extra_secret_paths, ['**/*.vault']);
    assert.deepEqual(r.config.guards.extra_blocked_commands, ['^danger\\b']);
    assert.ok(r.config.guards.protected_branches.includes('trunk') && r.config.guards.protected_branches.includes('main'));
    assert.deepEqual(r.config.deploy.commands, ['ship it']);
  });
  test('loadGuardConfig of unparseable JSON is the defaults and reports the error', () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, cfgPath), '{ not json');
    const r = loadGuardConfig(dir);
    assert.equal(r.invalid, true);
    assert.deepEqual(r.config.guards.extra_secret_paths, []);
    assert.ok(r.errors.length > 0);
  });
  test('a valid config is not flagged', () => {
    assert.equal(loadGuardConfig(project()).invalid, false);
  });
  test('applyConfigGate: allow and no opinion become an ask; deny, ask and engine commands stay', () => {
    const context = { configInvalid: true, configErrors: ['bad'] };
    const gated = applyConfigGate({ decision: 'allow', reasons: ['x'], concerns: [], tags: [], categories: [] }, context);
    assert.equal(gated.decision, 'ask');
    assert.deepEqual(gated.categories, ['config_invalid']);
    assert.equal(applyConfigGate({ decision: null, reasons: [] }, context).decision, 'ask');
    assert.equal(applyConfigGate({ decision: 'deny', reasons: ['x'] }, context).decision, 'deny');
    assert.equal(applyConfigGate({ decision: 'allow', reasons: ['engine'], aieosOnly: true }, context).decision, 'allow');
    assert.equal(applyConfigGate({ decision: 'allow', reason: 'w' }, context).category, 'config_invalid');
    assert.equal(applyConfigGate({ decision: 'allow', reasons: ['x'] }, { configInvalid: false }).decision, 'allow');
  });
  test('hooks: with an invalid config shell and write calls ask, engine commands run, and secret reads stay denied with the custom rules', () => {
    const dir = project();
    write(dir, cfgPath, { schema_version: 1, bogus_key: true, guards: { extra_secret_paths: ['**/*.vault'] } });
    write(dir, 'config/prod.vault', 'x');
    write(dir, 'src/server/note.txt', 'x');
    const bash = hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'git status' } });
    assert.equal(decisionOf(bash), 'ask');
    assert.match(bash.json.hookSpecificOutput.permissionDecisionReason, /ai-eos\.config\.json is invalid/);
    assert.equal(decisionOf(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'rm -rf /' } })), 'deny');
    assert.equal(decisionOf(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: `node "${aieosScript()}" config validate` } })), 'allow');
    assert.equal(decisionOf(hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, 'README.md') } })), 'ask');
    assert.equal(decisionOf(hook('guard-read', { cwd: dir, tool_name: 'Read', tool_input: { file_path: path.join(dir, 'config', 'prod.vault') } })), 'deny', 'the salvaged extra_secret_paths still apply');
    assert.equal(decisionOf(hook('guard-read', { cwd: dir, tool_name: 'Read', tool_input: { file_path: path.join(dir, '.env') } })), 'deny', 'default secret rules apply');
    assert.equal(hook('guard-read', { cwd: dir, tool_name: 'Read', tool_input: { file_path: path.join(dir, 'src', 'server', 'note.txt') } }).stdout, '', 'ordinary reads are not held back');
  });
  test('guard explain shows the config error', () => {
    const dir = project();
    write(dir, cfgPath, { schema_version: 1, bogus_key: true });
    const r = aieos(dir, ['guard', 'explain', '--', 'git status']);
    assert.match(r.stdout, /CONFIG INVALID/);
    assert.match(r.stdout, /ASK/);
  });
});

describe('hook decisions under each auto_allow setting', () => {
  const setMode = (dir, value) => {
    const cfg = readJson(dir, 'engineering/ai-eos.config.json');
    write(dir, 'engineering/ai-eos.config.json', { ...cfg, auto_allow: value });
  };
  const run = (dir, command) => hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command } });
  for (const [value, status, npx] of [[true, 'allow', ''], ['listed', 'allow', ''], ['all', 'allow', 'allow'], ['off', '', ''], [false, '', '']]) {
    test(`auto_allow ${JSON.stringify(value)}: git status ${status || 'no opinion'}, unlisted command ${npx || 'no opinion'}`, () => {
      const dir = tempProject('node-web');
      dirs.push(dir);
      setMode(dir, value);
      const s = run(dir, 'git status');
      assert.equal(status ? decisionOf(s) : s.stdout, status || '');
      const n = run(dir, 'node tools/anything.js');
      assert.equal(npx ? decisionOf(n) : n.stdout, npx || '');
    });
  }
  test('auto_allow off still asks for the things auto_allow used to switch on', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    setMode(dir, false);
    assert.equal(decisionOf(run(dir, 'tee src/server/new.js < /dev/null')) === 'allow', false);
    assert.equal(decisionOf(run(dir, "node -e \"require('fs').writeFileSync(process.argv[1],'y')\" x.txt")), 'ask');
  });
});

describe('engine commands that need the developer, and the read-only ones', () => {
  const project = () => { const d = tempProject('node-web'); dirs.push(d); return d; };
  const A = (rest) => `node "${aieosScript()}" ${rest}`;
  test('integrate accept and task revert: an ask (governance) for the main session, denied for subagents, never allowed', () => {
    const dir = project();
    for (const cmd of ['integrate accept src/a.js --reason x', 'task revert BE-001']) {
      const m = explainCommand(dir, A(cmd), { actor: main });
      assert.equal(m.decision, 'ask', cmd);
      assert.deepEqual(m.categories, ['governance'], cmd);
      assert.equal(m.aieosOnly, false);
      assert.equal(explainCommand(dir, A(cmd), { actor: engineer }).decision, 'deny', cmd);
    }
    assert.equal(explainCommand(dir, A('integrate check'), { actor: main }).decision, 'allow');
  });
  test('read-only engine commands any actor may run, and the orchestrator-only ones', () => {
    const dir = project();
    for (const cmd of ['events list', 'events tail', 'doctor', 'migrate --dry-run', 'version']) {
      assert.equal(explainCommand(dir, A(cmd), { actor: main }).decision, 'allow', `main ${cmd}`);
      assert.equal(explainCommand(dir, A(cmd), { actor: engineer }).decision, 'allow', `engineer ${cmd}`);
    }
    for (const cmd of ['doctor --repair', 'migrate']) assert.equal(explainCommand(dir, A(cmd), { actor: engineer }).decision, 'deny', cmd);
    assert.equal(explainCommand(dir, A('lock sweep'), { actor: main }).decision, 'allow');
    assert.equal(explainCommand(dir, A('lock sweep'), { actor: engineer }).decision, 'deny');
  });
  test('config schema: integration block, mcp_allow_tools, auto_allow modes and a newer schema_version', () => {
    assert.deepEqual(validateWith('config', { schema_version: 1, integration: { generated_globs: ['gen/**'], orchestrator_edits: 'fail' } }), []);
    assert.ok(validateWith('config', { schema_version: 1, integration: { orchestrator_edits: 'maybe' } }).length > 0);
    assert.ok(validateWith('config', { schema_version: 1, integration: { other: 1 } }).length > 0);
    assert.deepEqual(validateWith('config', { schema_version: 1, guards: { mcp_allow_tools: ['mcp__github__get_*'] } }), []);
    for (const v of [true, false, 'off', 'listed', 'all']) assert.deepEqual(validateWith('config', { schema_version: 1, auto_allow: v }), [], String(v));
    assert.ok(validateWith('config', { schema_version: 1, auto_allow: 'sometimes' }).length > 0);
  });
});

describe('autopilot placement of the new categories', () => {
  const envelope = { allowed_paths: ['src/**'], forbidden_paths: [] };
  test('runner_exec, container_run, tree_wide_write and script_exec are never inside the envelope, so an unattended run parks them', () => {
    for (const category of ['runner_exec', 'container_run', 'tree_wide_write', 'script_exec']) {
      assert.equal(insideEnvelope({ category, paths: ['src/a.js'] }, envelope), false, category);
      assert.equal(NEVER_CATEGORIES.has(category), false, `${category} is parkable, not a never-list ask`);
    }
  });
  test('git_history, git_config, git_remote, governance and config_invalid stay on the never-list', () => {
    for (const category of ['git_history', 'git_config', 'git_remote', 'governance', 'config_invalid']) assert.ok(NEVER_CATEGORIES.has(category), category);
    assert.ok(NEVER_TAGS.includes('config_invalid'));
  });
});
