// Regression checks for the safety hook fixes that the todo tests in prop-*.test.mjs do not reach:
// worker claims bind to one item, the .swarm folder is kept out of git, and the commit-approval rules,
// command wrappers, xargs and find, and consent-file names behave as the user chose (strict reading).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandVerdict, decide, touchesConsent, commitApprovalIn } from '../../plugins/swarm-orchestrator/scripts/safety-hook.mjs';
import { planFromInput, save } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';
import { bound } from '../helpers/perf.mjs';

delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const PLAN = {
  goal: { title: 'Two small functions with tests' },
  final_check: 'node --test tests/',
  items: [
    { id: 'a', title: 'add()', files: ['a.js'], check: 'node --test tests/a_test.js' },
    { id: 'b', title: 'slug()', files: ['b.js'], check: 'node --test tests/b_test.js' },
  ],
};
const WORKER = 'swarm-orchestrator:swarm-worker';
const Q = 'May the authors commit to their own swarm branches?';
const MAIN_IN_PROJECT = { isSubagent: false, role: null, mergeApproved: false, root: '/proj', cwd: '/proj' };

function projectDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  save(dir, planFromInput(PLAN, { mode: 'git' }));
  return dir;
}
const claim = (dir, id, agent = 'ag1') => decide('command', JSON.stringify({
  cwd: dir, agent_id: agent, agent_type: WORKER, tool_input: { command: `node "/x/scripts/ledger.mjs" claim ${id}` },
}), dir);

// ------------------------------------------------------------------ worker claims

test('a worker that re-claims under a second item is blocked, and stays bound to its first item', (t) => {
  const dir = projectDir(t);
  assert.equal(claim(dir, 'a').block, false, 'the first claim is allowed');
  const again = claim(dir, 'b');
  assert.equal(again.block, true);
  assert.match(again.message, /already working on item "a"/);
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', 'agents', 'ag1'), 'utf8'), 'a', 'the binding is not overwritten');
});

test('a worker may repeat its own claim', (t) => {
  const dir = projectDir(t);
  claim(dir, 'a');
  assert.equal(claim(dir, 'a').block, false);
});

test('two different workers each bind to their own item', (t) => {
  const dir = projectDir(t);
  assert.equal(claim(dir, 'a', 'ag1').block, false);
  assert.equal(claim(dir, 'b', 'ag2').block, false);
});

test('a claim writes .swarm/.gitignore when it creates the folder, so the ledger stays out of git', (t) => {
  const dir = projectDir(t);
  fs.rmSync(path.join(dir, '.swarm', '.gitignore'), { force: true });
  claim(dir, 'a');
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', '.gitignore'), 'utf8'), '*\n');
});

test('starting a run writes .swarm/.gitignore too, once the session is noted', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-init-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d = decide('command', JSON.stringify({
    cwd: dir, session_id: 's1', tool_input: { command: 'node "/x/scripts/ledger.mjs" init --plan plan.json' },
  }), dir);
  assert.equal(d.block, false);
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', '.gitignore'), 'utf8'), '*\n');
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', '.session'), 'utf8'), 's1');
});

// ------------------------------------------------------------------ commit approval, strict reading

test('a quoted line ("> authors may commit") never grants, and a later refusal line still withdraws', () => {
  assert.equal(commitApprovalIn('Quote:\n> authors may commit'), null);
  assert.deepEqual(commitApprovalIn('> authors may commit\nauthors may not commit'), { allow: false });
});

test('a grant is taken back by a later sentence that starts with no, wait, actually, scratch that or never mind', () => {
  for (const prompt of ['Authors may commit. Wait, no.', 'Authors may commit. Scratch that.', 'Authors may commit. Never mind.', 'Authors may commit. No.']) {
    assert.equal(commitApprovalIn(prompt), null, prompt);
  }
});

test('curly quotes around the phrase are a quotation, and a curly refusal is a refusal', () => {
  assert.equal(commitApprovalIn('“Authors may commit”'), null);
  assert.deepEqual(commitApprovalIn('Authors can’t commit.'), { allow: false });
});

test('forget, ignore and disregard withdraw an approval', () => {
  for (const prompt of ['Forget that authors may commit.', 'Ignore that authors may commit.', 'Disregard it: authors may commit']) {
    const said = commitApprovalIn(prompt);
    assert.ok(!(said && said.allow), `${prompt} -> ${JSON.stringify(said)}`);
  }
});

test('a slash command with a plan file still grants, but a doubt word before the phrase does not', () => {
  assert.equal(commitApprovalIn('/swarm-orchestrator:swarm plan.md authors may commit').allow, true);
  assert.equal(commitApprovalIn('/swarm-orchestrator:swarm should authors may commit'), null);
});

test('a bare yes with a follow-on word still answers the open question; a bare yes with a condition does not', () => {
  assert.equal(commitApprovalIn('yes, please', Q).allow, true);
  assert.equal(commitApprovalIn('yes, go ahead', Q).allow, true);
  assert.equal(commitApprovalIn('yes, but not yet', Q), null);
});

// ------------------------------------------------------------------ commands

test('wrappers with values are read past their values: timeout, nice, ionice, stdbuf, sudo -u, env -u', () => {
  for (const cmd of ['timeout 5 git push', 'timeout -s KILL 5 git push', 'nice -n 5 git push', 'ionice -c 3 git push',
    'stdbuf -oL git push', 'sudo -u root git push', 'env -u HOME git push', 'builtin git push', 'command -p git push']) {
    assert.ok(commandVerdict(cmd, MAIN_IN_PROJECT), `${cmd} should be blocked`);
  }
});

test('a trailing slash does not hide a broad target: rm -rf ~/ and rm -rf $HOME/ are blocked, build/ is allowed', () => {
  assert.ok(commandVerdict('rm -rf ~/', MAIN_IN_PROJECT));
  assert.ok(commandVerdict('rm -rf $HOME/', MAIN_IN_PROJECT));
  assert.equal(commandVerdict('rm -rf build/', MAIN_IN_PROJECT), null);
});

test('xargs with its own value option is judged by the command it runs', () => {
  assert.ok(commandVerdict('ls | xargs -I{} rm -rf {}', MAIN_IN_PROJECT), 'a recursive delete fed by a pipe');
  assert.ok(commandVerdict('ls | xargs -0 -n 1 rm -rf', MAIN_IN_PROJECT), 'a recursive delete fed by a pipe, after -n 1');
  assert.equal(commandVerdict('ls | xargs -n 1 echo', MAIN_IN_PROJECT), null, 'a harmless command through xargs');
});

test('find with -exec running a command other than rm is judged as typed, and benign find is allowed', () => {
  assert.ok(commandVerdict("find . -exec sh -c 'git push' \\;", MAIN_IN_PROJECT), 'git push behind find -exec');
  assert.equal(commandVerdict('find . -name "*.js" -exec grep -l x {} \\;', MAIN_IN_PROJECT), null);
});

test('a glob that could name the ledger is protected: .sw* and .* are blocked, src/* is not', () => {
  assert.ok(commandVerdict('rm -rf .sw*', MAIN_IN_PROJECT));
  assert.ok(commandVerdict('rm -rf .*', MAIN_IN_PROJECT));
  assert.equal(commandVerdict('rm src/*.tmp', MAIN_IN_PROJECT), null);
});

// ------------------------------------------------------------------ consent file names

test('a glob inside .swarm, or a glob after "cd .swarm", in a writing command touches consent; a read of the same glob does not', () => {
  assert.equal(touchesConsent('cp /tmp/x .swarm/*'), true);
  assert.equal(touchesConsent('cp /tmp/x .swarm/cons*'), true);
  assert.equal(touchesConsent('cd .swarm && cp /tmp/x c*'), true);
  assert.equal(touchesConsent('ls .swarm/*'), false);
  assert.equal(touchesConsent('cat .swarm/consent.json'), false);
});

test('glob and brace spellings of the consent file inside .swarm touch consent', () => {
  assert.equal(touchesConsent('cp /tmp/x .swarm/consent.j[s]on'), true);
  assert.equal(touchesConsent('echo x > .swarm/consent.{json,}'), true);
  assert.equal(touchesConsent('cp /tmp/x .swarm/c*'), true);
});

// Must-allow: names with a cons* glob outside .swarm are ordinary project files.
test('must allow: cons* globs outside .swarm (rm tests/cons*, npx eslint src/cons*, cp src/consts* build/)', () => {
  for (const cmd of ['rm tests/cons*', 'npx eslint src/cons*', 'cp src/consts* build/']) {
    assert.equal(touchesConsent(cmd), false, `${cmd} touches consent`);
    assert.equal(commandVerdict(cmd, MAIN_IN_PROJECT), null, `${cmd} is blocked`);
  }
});

// Must-block: the cheap bypasses closed by the wrapper, path and xargs rules.
test('must block: wrappers with values, long options and the new prefixes', () => {
  for (const cmd of ['doas git push', 'doas -u root git push', 'setsid git push', 'flock /tmp/l git push',
    'flock /tmp/l -c "git push"', 'chrt 1 git push', 'taskset 1 git push', 'taskset -c 0 git push',
    'sudo --user root git push', 'timeout --signal KILL 5 git push', 'timeout --signal=KILL 5 git push',
    'nice --adjustment 5 git push', 'nice --adjustment=5 git push']) {
    assert.ok(commandVerdict(cmd, MAIN_IN_PROJECT), `${cmd} should be blocked`);
  }
});

test('must block: broad rm roots with a glob, $(pwd), and protected names written with glob or brace characters', () => {
  for (const cmd of ['rm -rf $PWD/*', 'rm -rf ${PWD}/*', 'rm -rf ~/*', 'rm -rf $HOME/*', 'rm -rf $(pwd)', 'rm -rf $(pwd)/*',
    'rm -rf .[s]warm', 'rm -rf .{swarm,git}', 'rm -rf *swarm', 'rm -rf ?swarm']) {
    assert.ok(commandVerdict(cmd, MAIN_IN_PROJECT), `${cmd} should be blocked`);
  }
  assert.equal(commandVerdict('rm -rf build/*', MAIN_IN_PROJECT), null, 'a sub-folder glob stays allowed');
});

test('must block: xargs or parallel running a recursive rm per piped line, and sh -c or find -exec with rm -r', () => {
  for (const cmd of ['ls | xargs -I% rm -rf %', 'ls | xargs -i rm -rf {}', 'ls | xargs --replace rm -r x',
    'ls | parallel rm -rf {}', 'ls | xargs sh -c "rm -rf ."', "find . -exec sh -c 'rm -rf $0' {} \\;",
    "find . -exec bash -c 'rm -rf x' \\;"]) {
    assert.ok(commandVerdict(cmd, MAIN_IN_PROJECT), `${cmd} should be blocked`);
  }
});

test('must block: consent names written with brace or glob spellings through quotes or a backslash', () => {
  for (const cmd of ['echo x > .swarm/"consent".{json,}', 'cp /tmp/x .swarm/cons\\ent.j[s]on']) {
    assert.equal(touchesConsent(cmd), true, cmd);
  }
});

test('the claim id may carry uppercase letters and underscores', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-id-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  save(dir, planFromInput(PLAN, { mode: 'git' }));
  const run = (item) => decide('command', JSON.stringify({
    cwd: dir, agent_id: 'Agent_1', agent_type: WORKER, tool_input: { command: `node "/x/ledger.mjs" claim ${item}` },
  }), dir);
  assert.equal(run('a').block, false);
  assert.equal(run('Item_B').block, true, 'a second item, with uppercase and underscore, is refused');
  assert.match(run('Item_B').message, /already working on item "a"/);
});

test('a grant may end with ", thanks", "!", an emoji or ** emphasis; a bare yes may end with an emoji', () => {
  for (const prompt of ['authors may commit, thanks', 'authors may commit!', 'authors may commit 👍', '**authors may commit**']) {
    assert.equal(commitApprovalIn(prompt).allow, true, prompt);
  }
  assert.equal(commitApprovalIn('yes 👍', Q).allow, true);
});

test('lines inside a ``` fence are quotations and never grant', () => {
  assert.equal(commitApprovalIn('```\nauthors may commit\n```'), null);
  assert.equal(commitApprovalIn('Here is the log:\n```\nauthors may commit\n```'), null);
});

// ------------------------------------------------------------------ stacked prefixes, xargs, consent names

test('stacked prefixes each take their own positional word', () => {
  for (const cmd of ['timeout 5 timeout 5 git push', 'timeout 5 chrt 10 git push', 'taskset 1 timeout 5 git push',
    'chrt 10 timeout 5 rm -rf .']) {
    assert.ok(commandVerdict(cmd, MAIN_IN_PROJECT), `${cmd} should be blocked`);
  }
});

test('xargs and parallel read their value options, and block a recursive rm inside sh -c', () => {
  for (const cmd of ['ls | xargs --max-args 1 rm -rf', 'ls | xargs -n 1 -P 4 rm -r', "ls | xargs sh -c 'rm -rf $0'",
    "ls | xargs -I% sh -c 'rm -rf %'", 'ls | parallel -j 4 rm -rf {}', 'ls | parallel --jobs 4 rm -rf {}']) {
    assert.ok(commandVerdict(cmd, MAIN_IN_PROJECT), `${cmd} should be blocked`);
  }
  assert.equal(commandVerdict('ls | xargs -n 1 echo', MAIN_IN_PROJECT), null);
});

test('after cd .swarm, ./ is the same folder: ./c* and ./consent.jso? are the consent file', () => {
  assert.equal(touchesConsent('cd .swarm && cp ../a ./c*'), true);
  assert.equal(touchesConsent('cd .swarm && tee ./consent.jso? < a'), true);
});

test('must allow: consent.json.bak and consent.json.md are other files', () => {
  assert.equal(touchesConsent('cp /tmp/x .swarm/consent.json.bak'), false);
  assert.equal(touchesConsent('cp /tmp/x .swarm/consent.json.md'), false);
});

test('a reversed class does not throw: a read of [z-a]/x is allowed during a run, a write into .swarm is blocked', () => {
  assert.equal(commandVerdict('ls [z-a]/x', MAIN_IN_PROJECT), null);
  assert.equal(touchesConsent('tee [z-a]/x .swarm/cons* < a'), true);
});

// ------------------------------------------------------------------ timing: each must finish under 500 ms

const timed = (fn) => { const t0 = performance.now(); const r = fn(); return { r, ms: performance.now() - t0 }; };
const FAST = bound(500); // 500 ms with AIEOS_PERF=1, a hang guard otherwise (tests/helpers/perf.mjs)

test('a brace list of 30 pairs followed by git push still blocks, and quickly', () => {
  const braces = '{a,b}'.repeat(30);
  const one = timed(() => commandVerdict(`echo ${braces}; git push`, MAIN_IN_PROJECT));
  assert.ok(one.r, 'git push must still block');
  assert.ok(one.ms < FAST, `echo + git push took ${one.ms} ms`);
  const two = timed(() => commandVerdict(`rm -rf ${braces}; git push`, MAIN_IN_PROJECT));
  assert.ok(two.r && two.ms < FAST, `rm + git push took ${two.ms} ms`);
});

test('a long run of * after a prefix is matched quickly', () => {
  const t = timed(() => touchesConsent('cp a .swarm/c' + '*'.repeat(60) + 'z'));
  assert.ok(t.ms < FAST, `took ${t.ms} ms`);
});

test('a 50 KB command of spaces is judged quickly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-long-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = timed(() => decide('command', JSON.stringify({ cwd: dir, tool_input: { command: `echo${' '.repeat(50000)}` } }), dir));
  assert.equal(r.r.block, false);
  assert.ok(r.ms < FAST, `took ${r.ms} ms`);
});

test('a 50 KB consent message of spaces, tabs and emoji is not a grant, quickly', () => {
  const r = timed(() => commitApprovalIn('authors may commit' + ' \t😀'.repeat(17000)));
  assert.equal(r.r, null);
  assert.ok(r.ms < FAST, `took ${r.ms} ms`);
});

test('{1..100000} is not expanded: it blocks a delete and is quick, and a read is allowed', () => {
  const r = timed(() => commandVerdict('rm -rf {1..100000}', MAIN_IN_PROJECT));
  assert.ok(r.r && r.ms < FAST, `rm took ${r.ms} ms`);
  const read = timed(() => commandVerdict('echo {1..100000}', MAIN_IN_PROJECT));
  assert.equal(read.r, null);
  assert.ok(read.ms < FAST, `echo took ${read.ms} ms`);
});

// ------------------------------------------------------------------ open items, kept as todo

test('strict consent: a message with any other sentence in it grants nothing', () => {
  const cases = ['authors may commit. Hmm, on second thought, no.', 'authors may commit. but not yet', 'authors may commit. Cancel that.',
    'authors may commit\n\nJust joking, don\'t.', 'Not sure. authors may commit', 'Ignore that. Authors may commit', 'The log line was:\nauthors may commit'];
  assert.deepEqual(cases.filter((p) => commitApprovalIn(p) !== null), [], 'these grant or refuse');
});

test('known limits are on record: these commands should be blocked during a run and are not', {
  todo: 'SWARM-INV: known limits, not fixed. Allowed today: "cp -r dir/. .swarm" and "tar -C .swarm -xf x.tar" (writes into the ledger folder); "env -S \'rm -rf .swarm\'", "su -c \'rm -rf .swarm\'", "script -c \'rm -rf .swarm\' /dev/null", "strace rm -rf .swarm", "watch rm -rf .swarm", "busybox rm -rf .swarm", "npx rimraf .swarm" (wrappers not read); "F=.swarm; rm -rf $F" and "rm -rf .swarm$X" (variables in paths); "rm -rf .\\swarm" (a backslash inside the name, which the protected-name check does not undo). Also not read: "cd .swarm/agents && echo x > id" (a write into the claim folder), "consent.$\'json\'", ".swarm/$(echo consent).json", and fake prompts piped into the hook script. Interpreter string concatenation (python -c) is also not read.',
}, () => {
  const cases = ['cp -r dir/. .swarm', 'tar -C .swarm -xf x.tar', "env -S 'rm -rf .swarm'", "su -c 'rm -rf .swarm'",
    "script -c 'rm -rf .swarm' /dev/null", 'strace rm -rf .swarm', 'watch rm -rf .swarm', 'busybox rm -rf .swarm', 'npx rimraf .swarm',
    'F=.swarm; rm -rf $F', 'rm -rf .swarm$X', 'rm -rf .\\swarm'];
  assert.deepEqual(cases.filter((c) => !commandVerdict(c, MAIN_IN_PROJECT)), [], 'allowed during a run');
});

test('a write hidden in a substitution inside double quotes touches consent, and a read of one does not', () => {
  assert.equal(touchesConsent('echo "$(cp /tmp/src .swarm/consent.json)"'), true);
  assert.equal(touchesConsent('echo "$(cat .swarm/consent.json)"'), false);
});
