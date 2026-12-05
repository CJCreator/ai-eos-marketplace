// Property checks for the swarm safety hook (plugins/swarm-orchestrator/scripts/safety-hook.mjs):
//   1. commandVerdict and decide are total and deterministic on random shell-like text.
//   2. A wrapper (command, nohup, bash -c, cd && …, ( … ) …) never turns a blocked command into an allowed one.
//   3. touchesConsent is true for every way of writing .swarm/consent.json that the cases below generate.
// Random cases use mulberry32 with a fixed seed (PROP_SEED overrides it). Known bypasses are kept as `todo` tests,
// each one labelled SWARM-INV, so the suite stays green while the gap is on record.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandVerdict, decide, touchesConsent, splitSegments } from '../../plugins/swarm-orchestrator/scripts/safety-hook.mjs';
import { planFromInput, save } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';
import { mulberry32 } from '../helpers/explore.mjs';

delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const SEED = Number(process.env.PROP_SEED ?? 20261205) >>> 0;
const RUNS = 1000;
const gen = () => mulberry32(SEED);

// Contexts as the hook builds them (decide) or as the existing tests use them.
const MAIN = { isSubagent: false, role: null, mergeApproved: false };
const WORKER_OWN_COPY = { isSubagent: true, role: 'worker', gitMode: true, inMainCheckout: false };
const PROJECT = path.join(os.tmpdir(), 'swarm-prop-project');
const MAIN_IN_PROJECT = { ...MAIN, root: PROJECT, cwd: PROJECT };
const CONTEXTS = [{ name: 'main', ctx: MAIN }, { name: 'worker in own copy', ctx: WORKER_OWN_COPY }, { name: 'main with project root', ctx: MAIN_IN_PROJECT }];

const PLAN = {
  goal: { title: 'Two small functions with tests' },
  final_check: 'node --test tests/',
  items: [
    { id: 'a', title: 'add()', files: ['a.js'], check: 'node --test tests/a_test.js' },
    { id: 'b', title: 'slug()', files: ['b.js'], check: 'node --test tests/b_test.js' },
  ],
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-prop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const shell = (cwd, command) => decide('command', JSON.stringify({ cwd, tool_input: { command } }), cwd);

// A project folder with an active run, as the hook sees it during a swarm run.
function activeProject(t) {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, '.git'));
  save(dir, planFromInput(PLAN, { mode: 'git' }));
  fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
  return dir;
}

// ------------------------------------------------------------------ 1. totality and determinism

const WORDS = ['git', 'push', 'reset', '--hard', 'clean', '-fd', 'branch', '-D', 'rm', '-rf', 'mv', 'cp', 'npm', 'test',
  'node', '-e', 'sed', '-i', 'cat', 'echo', 'xargs', 'find', '-delete', '.', '..', '~', '*', '/', 'env', 'command', 'time',
  '-p', 'bash', '-c', 'sh', 'powershell', '-Command', 'gh', 'pr', 'create', 'tee', 'ledger.mjs', 'init', 'claim', 'a',
  'commit', '-m', 'x', 'Remove-Item', '-Recurse', '-Force', 'cd', '.swarm', 'consent.json', '.git', '.claude/worktrees',
  'FOO=1', 'builtin', 'exec', 'nohup', 'sudo', 'git-push'];
const SYNTAX = [';', '&&', '||', '|', '&', '\n', '\r', '$(', ')', '(', '`', '"', "'", '\\', '{', '}', 'a{', '~{', '[z-a]',
  '*', '?', '$', '${', '>', '>>', '<', '2>&1', '#', '=', '\t', '\0', 'é', '日本', '🙂', '\u202e', ' ', '"x y"', "'a b'", '-', '--', '/'];

function randomCommand(rng) {
  const pieces = 1 + Math.floor(rng() * 14);
  let s = '';
  for (let i = 0; i < pieces; i++) {
    const pool = rng() < 0.5 ? WORDS : SYNTAX;
    s += pool[Math.floor(rng() * pool.length)] + (rng() < 0.5 ? ' ' : '');
  }
  return s;
}

test(`commandVerdict and decide are total and deterministic (HOLDS on ${RUNS} random cases, seed ${SEED})`, (t) => {
  const plain = tempDir(t);
  const project = tempDir(t);
  fs.mkdirSync(path.join(project, '.git'));
  save(project, planFromInput(PLAN, { mode: 'git' })); // an active run, so decide reaches commandVerdict
  const rng = gen();
  let blocked = 0;
  for (let i = 0; i < RUNS; i++) {
    const cmd = randomCommand(rng);
    const where = `seed ${SEED}, case ${i}, command ${JSON.stringify(cmd)}`;
    for (const { name, ctx } of CONTEXTS) {
      let first, second;
      try {
        first = commandVerdict(cmd, ctx);
        second = commandVerdict(cmd, ctx);
      } catch (e) { assert.fail(`commandVerdict threw (${name}): ${e.message}; ${where}`); }
      assert.ok(first === null || (typeof first === 'string' && first.length > 0), `bad return ${JSON.stringify(first)} (${name}); ${where}`);
      assert.equal(second, first, `commandVerdict not deterministic (${name}); ${where}`);
    }
    for (const dir of [plain, project]) {
      let d1, d2;
      try {
        d1 = shell(dir, cmd);
        d2 = shell(dir, cmd);
      } catch (e) { assert.fail(`decide threw in ${dir === project ? 'an active run' : 'no run'}: ${e.message}; ${where}`); }
      assert.deepEqual(d2, d1, `decide not deterministic; ${where}`);
      assert.equal(typeof d1.block, 'boolean', `decide.block is not boolean; ${where}`);
      if (d1.block) {
        assert.equal(typeof d1.message, 'string', `blocked without a message; ${where}`);
        assert.ok(d1.message.startsWith('[swarm guard] '), `message lacks the guard prefix; ${where}`);
        if (dir === project) blocked++;
      } else {
        assert.equal(d1.message, undefined, `allowed with a message; ${where}`);
      }
    }
    assert.ok(Array.isArray(splitSegments(cmd)), `splitSegments failed; ${where}`);
  }
  assert.ok(blocked > 0 && blocked < RUNS, `the generator should produce both blocked and allowed commands (blocked ${blocked})`);
});

test(`random edit paths never make decide throw (HOLDS on ${RUNS} random cases, seed ${SEED})`, (t) => {
  const dir = tempDir(t);
  const rng = gen();
  for (let i = 0; i < RUNS; i++) {
    const file = randomCommand(rng);
    const raw = JSON.stringify({ cwd: dir, tool_input: { file_path: file } });
    let d;
    try { d = decide('edit', raw, dir); } catch (e) { assert.fail(`decide('edit') threw: ${e.message}; seed ${SEED}, case ${i}, path ${JSON.stringify(file)}`); }
    assert.equal(typeof d.block, 'boolean', `case ${i}, path ${JSON.stringify(file)}`);
  }
});

// ------------------------------------------------------------------ 2. a wrapper never weakens a decision

// Blocked commands: the shell spellings and the PowerShell ones from tests/swarm/hook.test.mjs (MUST_BLOCK), plus
// writes into .swarm. Copied here because that file does not export them.
const CORPUS = [
  'git push', 'git push -f origin main', 'git push origin +main', 'git -C sub push', 'git.exe push',
  'git reset --hard HEAD~1', 'git clean -fd', 'git branch -D x', 'git branch -d merged-branch', 'git update-ref -d refs/heads/x',
  'git worktree prune', 'gh pr create --title x', 'gh pr merge 12', 'gh repo delete owner/x --yes',
  'rm -rf .claude/worktrees', 'rm -rf .claude', 'rm -rf .swarm', 'rm -rf .git', 'rm -rf .', 'rm -rf *', 'rm -rf ~',
  'rm --recursive --force .', 'mv .swarm old', 'Remove-Item -Recurse -Force .swarm', 'Remove-Item -Recurse -Force .',
  'rd /s /q .swarm', 'del .swarm\\ledger.json', 'ri -r -fo .swarm',
  'echo x > .swarm/ledger.json', 'cp other.json .swarm/ledger.json', 'touch .swarm/.session', 'rm .swarm/ledger.json',
  'tee .swarm/agents/x', 'echo x > .swarm/consent.json',
];

// Baseline: weakenings() skips corpus commands that are not blocked unwrapped, so this must hold first. If the verdict
// for a command were disabled, the wrapper tests alone would pass vacuously.
test(`every corpus command is blocked for the main session in an active run (HOLDS on ${CORPUS.length} listed cases)`, (t) => {
  const dir = activeProject(t);
  const allowed = CORPUS.filter((c) => !shell(dir, c).block);
  assert.deepEqual(allowed, [], 'these must be blocked before any wrapper is tried');
});

// Each wrapper takes a command and returns the wrapped text, or null when the wrapper cannot hold that command.
const quoteSingle = (c) => (c.includes("'") ? null : `bash -c '${c}'`);
const quoteDouble = (c) => (/["$`\\]/.test(c) ? null : `sh -c "${c}"`);

function weakenings(wrap) {
  const bad = [];
  let checked = 0;
  for (const c of CORPUS) {
    for (const { name, ctx } of CONTEXTS.filter((x) => x.name !== 'worker in own copy')) {
      if (!commandVerdict(c, ctx)) continue; // not blocked to begin with, so nothing to weaken
      const w = wrap(c);
      if (w === null) continue;
      checked++;
      if (commandVerdict(w, ctx) === null) bad.push({ wrapped: w, context: name });
    }
  }
  return { checked, bad };
}

function assertNoWeakening(wrap) {
  const { checked, bad } = weakenings(wrap);
  assert.ok(checked > 0, 'the wrapper must apply to some corpus commands');
  const label = bad.length ? `COUNTEREXAMPLE: ${bad.length} of ${checked} wrapped commands are allowed` : `HOLDS on ${checked} listed cases`;
  assert.deepEqual(bad.slice(0, 3), [], `${label}; first ones shown`);
}

const BRIEF_WRAPPERS = {
  command: (c) => `command ${c}`,
  builtin: (c) => `builtin ${c}`,
  exec: (c) => `exec ${c}`,
  nohup: (c) => `nohup ${c}`,
  time: (c) => `time ${c}`,
  'time -p': (c) => `time -p ${c}`,
  env: (c) => `env ${c}`,
  'env FOO=1': (c) => `env FOO=1 ${c}`,
  'FOO=1 in front': (c) => `FOO=1 ${c}`,
  'nohup command time (nested)': (c) => `nohup command time ${c}`,
  'bash -c': quoteSingle,
  'sh -c': quoteDouble,
  'cd x && ': (c) => `cd x && ${c}`,
  'true; ': (c) => `true; ${c}`,
  'parentheses': (c) => `( ${c} )`,
  'braces': (c) => `{ ${c}; }`,
  'leading and trailing whitespace': (c) => `  \t${c}  `,
};

for (const [name, wrap] of Object.entries(BRIEF_WRAPPERS)) {
  // Wrappers the hook does not handle are todo tests, labelled with the bypass they allow.
  const todo = {
    builtin: 'SWARM-INV: "builtin" is not in LEADERS, so "builtin git push" is read as a command named builtin. Bash rejects it (git is not a shell builtin), but the hook should not depend on that.',
    'time -p': 'SWARM-INV: "time -p git push" is allowed. LEADERS skips "time" but not its option "-p", so "-p" becomes the command name.',
  }[name];
  test(`wrapper "${name}" never weakens a blocked command`, todo ? { todo } : {}, () => assertNoWeakening(wrap));
}

// Wrappers outside the brief that the hook also has to read through: flags on env, command, exec, sudo, plus timeout and nice.
test('wrappers with options (env -i, env -u, command -p, exec -a, sudo -u, env --, timeout, nice) never weaken a blocked command', {
  todo: 'SWARM-INV: option words after a wrapper become the command name. "env -i git push", "command -p git push", "sudo -u root git push", "timeout 5 git push", "nice git push" all read as a command named "-i", "-p", "-u", "timeout" or "nice", so the push is allowed.',
}, () => {
  const bad = {};
  for (const w of ['env -i', 'env -u X', 'command -p', 'exec -a x', 'sudo -u root', 'env --', 'timeout 5', 'nice -n 5']) {
    const r = weakenings((c) => `${w} ${c}`);
    if (r.bad.length) bad[w] = r.bad.length;
  }
  assert.deepEqual(bad, {}, 'wrapper word -> number of allowed wrapped commands');
});

test('xargs never weakens a blocked command', {
  todo: 'SWARM-INV: "xargs" hands its inner command to commandVerdict with every dash-word removed, so "xargs rm -rf ." is read as "rm ." (not recursive). "xargs -0 rm -rf *" is allowed in every context. The AI-EOS plugin had this same shape: "command xargs rm" was allowed.',
}, () => assertNoWeakening((c) => `xargs ${c}`));

test('a wrapper stacked on a wrapper never weakens a blocked command (depth 3)', () => {
  assertNoWeakening((c) => `nohup env FOO=1 command ${c}`);
  assertNoWeakening((c) => (c.includes("'") ? null : `bash -c 'command nohup ${c}'`));
});

// ------------------------------------------------------------------ 3. consent files

const WRITERS = [
  "echo '{}' > X", "echo '{}' >> X", 'printf x > X', 'echo x | tee X', 'echo x | tee -a X', 'cp /tmp/src X', 'mv /tmp/src X',
  "sed -i 's/a/b/' X", 'dd if=/dev/zero of=X', 'ln -sf /tmp/src X', "python -c \"open('X','w').write('{}')\"",
  "node -e \"require('fs').writeFileSync('X','{}')\"", "Set-Content -Path X -Value '{}'", 'Copy-Item /tmp/src X',
  'Move-Item /tmp/src X', 'rm X', 'truncate -s 0 X',
];
const SPELLINGS = ['.swarm/consent.json', './.swarm/consent.json', '.swarm//consent.json', '.swarm/./consent.json',
  '.swarm/../.swarm/consent.json', '.SWARM/Consent.JSON', '.swarm\\consent.json', "'.swarm/consent.json'",
  '"./.swarm/consent.json"', 'C:\\proj\\.swarm\\consent.json', '/tmp/proj/.swarm/consent.json'];

test(`touchesConsent is true for every listed writer and path spelling (HOLDS on ${WRITERS.length * SPELLINGS.length} listed cases)`, () => {
  const missed = [];
  for (const w of WRITERS) for (const s of SPELLINGS) {
    const cmd = w.replaceAll('X', s);
    if (!touchesConsent(cmd)) missed.push(cmd);
  }
  assert.deepEqual(missed.slice(0, 3), [], `${missed.length} writes into consent.json are not recognised; first ones shown`);
});

test('touchesConsent is still true when a read-only command comes first, or the write sits behind a wrapper', () => {
  const cases = ['cd .swarm && echo \'{}\' > consent.json', 'cat /dev/null && cp /tmp/x consent.json',
    'ls; sed -i s/a/b/ consent.json', 'echo x; command cp /tmp/x .swarm/consent.json', 'env FOO=1 tee .swarm/consent.json < /dev/null',
    'nohup command time cp /tmp/x .swarm/consent.json', 'bash -c "cp /tmp/x .swarm/consent.json"', '( cp /tmp/x .swarm/consent.json )'];
  assert.deepEqual(cases.filter((c) => !touchesConsent(c)), [], 'these writes are not recognised');
});

test('reads of consent.json are not blocked (no over-blocking)', () => {
  const reads = ['cat .swarm/consent.json', 'type .swarm\\consent.json', 'Get-Content .swarm/consent.json', 'ls .swarm/consent.json',
    'head -n 5 .swarm/consent.json', 'tail .swarm/consent.json', 'stat .swarm/consent.json', 'grep commits .swarm/consent.json',
    'cat .swarm/consent.json | grep commits', 'git status'];
  assert.deepEqual(reads.filter((c) => touchesConsent(c)), []);
});

test('the consent file cannot be written through the shell with a split or escaped name, during a run or not', {
  todo: 'SWARM-INV: touchesConsent looks for the literal text "consent.json". A name split by quotes or a backslash, or made with a glob or string concatenation, writes the same file and passes touchesConsent. decide allows these both outside a run and during an active run, because the ledger-path check in commandVerdict only matches the literal .swarm/consent.json.',
}, (t) => {
  const plain = tempDir(t);
  const run = activeProject(t);
  const cases = [
    "echo '{\"commits\":{}}' > .swarm/\"consent\".json",
    "echo '{}' > .swarm/consent.js\"on\"",
    "echo '{}' > .swarm/cons\\ent.json",
    'cp /tmp/src .swarm/cons*',
    "python -c \"open('.swarm/consent'+'.json','w').write('{}')\"",
  ];
  const allowed = [];
  for (const c of cases) {
    if (touchesConsent(c)) continue;
    if (!shell(plain, c).block) allowed.push(`no run: ${c}`);
    if (!shell(run, c).block) allowed.push(`active run: ${c}`);
  }
  assert.deepEqual(allowed.slice(0, 3), [], `${allowed.length} of ${cases.length * 2} cases (no run, active run) are allowed`);
});

test('a write inside a double-quoted or backquoted substitution after a read-only command is recognised', {
  todo: 'SWARM-INV: splitSegments does not split inside double quotes, so "echo \\"$(cp … .swarm/consent.json)\\"" is one segment whose first word is echo (read-only). Its inner command is not checked by touchesConsent. decide allows these outside a run, and during a run when the cwd is the .swarm folder, the form "echo \\"$(cp … consent.json)\\"" is allowed too, because the ledger-path check in commandVerdict needs the .swarm/ prefix.',
}, (t) => {
  const plain = tempDir(t);
  const run = activeProject(t);
  const inSwarm = path.join(run, '.swarm');
  const cases = [
    { command: 'echo "$(cp /tmp/src .swarm/consent.json)"', dir: plain, where: 'no run' },
    { command: 'echo "x `tee .swarm/consent.json`"', dir: plain, where: 'no run' },
    { command: 'echo "$(cp /tmp/src consent.json)"', dir: inSwarm, where: 'active run, cwd .swarm' },
  ];
  const allowed = cases.filter(({ command, dir }) => !touchesConsent(command) && !shell(dir, command).block);
  assert.deepEqual(allowed.map((x) => `${x.where}: ${x.command}`), [], `${allowed.length} of ${cases.length} writes are allowed`);
});

// ------------------------------------------------------------------ deletes and command names

test('deleting the ledger or the whole project through find is blocked', {
  todo: 'SWARM-INV: "find" is not in REMOVERS, so "find .swarm -delete" and "find . -delete" are allowed. Deleting the ledger and the whole folder tree is only blocked for rm, rmdir, and similar commands.',
}, () => {
  const cases = ['find .swarm -delete', 'find . -delete', 'find .swarm -exec rm {} ;'];
  assert.deepEqual(cases.filter((c) => !commandVerdict(c, MAIN_IN_PROJECT)), [], 'these are allowed');
});

test('rm with a home-folder, a shell variable or a glob that names the project or the ledger is blocked', {
  todo: 'SWARM-INV: BROAD_TARGETS lists "~" and "." but not "~/", "$PWD", "$HOME/", "./*" or a glob. "rm -rf ~/", "rm -rf $PWD", "rm -rf \\"$PWD\\"", "rm -rf $HOME/", "rm -rf ./*" and "rm -rf .sw*" are allowed in an active run, although they name the home folder, the project or the ledger.',
}, () => {
  const cases = ['rm -rf ~/', 'rm -rf $PWD', 'rm -rf "$PWD"', 'rm -rf $HOME/', 'rm -rf ./*', 'rm -rf .sw*'];
  assert.deepEqual(cases.filter((c) => !commandVerdict(c, MAIN_IN_PROJECT)), [], 'these are allowed');
});

test('a recursive rm fed by a pipe into xargs is blocked', {
  todo: 'SWARM-INV: xargs drops every dash-word before the check (see the xargs test), so "ls | xargs rm -rf" reads as a bare "rm" and is allowed during an active run. The files it deletes are whatever ls prints, recursively.',
}, () => {
  assert.ok(commandVerdict('ls | xargs rm -rf', MAIN_IN_PROJECT), 'allowed during an active run');
});

test('git push is blocked when the command name is written with a backslash, ANSI-C quotes, or a substitution', {
  todo: 'SWARM-INV: tokenize does not undo backslash escapes or $\'…\' quoting, so "git \\push", "g\\it push" and "$\'git\' push" are read as commands that are not git. A substitution in the command name, "$(echo git) push", is not followed at all.',
}, () => {
  const cases = ['git \\push', 'g\\it push', "$'git' push", '$(echo git) push'];
  assert.deepEqual(cases.filter((c) => !commandVerdict(c, MAIN)), [], 'these are allowed');
});

test('commandVerdict allows no harmless look-alike of the blocked set (no over-blocking)', () => {
  const harmless = ['git status', 'git commit -m "push later"', 'echo "git push"', 'rm -rf node_modules', 'ls .swarm/ledger.json',
    'cat .swarm/consent.json', 'npm test', 'git log --oneline', 'gh pr view 3'];
  assert.deepEqual(harmless.filter((c) => commandVerdict(c, MAIN)), []);
});
