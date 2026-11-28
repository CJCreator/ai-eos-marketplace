// Tests for the cost features: recording what each agent used, showing it, and previewing a plan before it runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  planFromInput, save, load, runCli, parseTokens, fmtTokens, usageSummary, pastAverages, estimateFor,
} from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';

// The scripts look at these; make sure the developer's shell does not leak in.
delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const PLAN = {
  goal: { title: 'Finish the invoice library', line: 'Four functions and their docs.' },
  final_check: 'node --test',
  items: [
    { id: 'format', title: 'formatINR', files: ['src/money.js'], check: 'node --test tests/format_test.js' },
    { id: 'parse', title: 'parseINR', files: ['src/money.js'], check: 'node --test tests/parse_test.js' },
    { id: 'gst', title: 'splitGst', files: ['src/gst.js'], check: 'node --test tests/gst_test.js', difficulty: 'hard' },
    { id: 'docs', title: 'Usage docs', files: ['README.md'], check: 'node tests/readme_check.js', difficulty: 'lookup', needs: ['format', 'parse', 'gst'], derived: ['check'] },
  ],
};

function folder(t, { git = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (git) fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}
const cli = (dir, ...argv) => runCli(argv, dir);
const ok = (r) => { assert.equal(r.code, 0, r.out); return r.out; };
const refused = (r, pattern) => { assert.equal(r.code, 1, r.out); assert.match(r.out, pattern); };
function writePlan(dir, plan = PLAN, name = 'preview-input.json') {
  fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
  const file = path.join(dir, '.swarm', name);
  fs.writeFileSync(file, JSON.stringify(plan));
  return file;
}
// A finished run saved in the project's history, with the given tokens per agent.
function pastRun(dir, id, usage) {
  const L = planFromInput(PLAN, { mode: 'git' });
  L.run.id = id;
  L.run.status = 'done';
  L.items.forEach((i) => { i.state = 'verified'; i.author = `author-${i.id}`; i.verifier_agent = 'verifier-1'; i.verifier_model = 'sonnet'; L.run.agents[i.author] = 'author'; });
  L.run.agents['verifier-1'] = 'verifier';
  L.run.usage = Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, { tokens: v, reports: 1 }]));
  const hist = path.join(dir, '.swarm', 'history');
  fs.mkdirSync(hist, { recursive: true });
  fs.writeFileSync(path.join(hist, `${id}.json`), JSON.stringify(L));
}

// ------------------------------------------------------------------ reading and showing token figures

test('token figures are read in the forms a report might use', () => {
  assert.equal(parseTokens('85400'), 85400);
  assert.equal(parseTokens('85,400'), 85400);
  assert.equal(parseTokens('85k'), 85000);
  assert.equal(parseTokens('85.4K'), 85400);
  assert.equal(parseTokens('1.2M'), 1200000);
  assert.equal(parseTokens(' 120 000 '), 120000);
  assert.equal(parseTokens('85400 tokens'), 85400);
  assert.equal(parseTokens('85.4k tokens.'), 85400);
  assert.equal(parseTokens('1 token'), 1);
  for (const bad of ['', 'lots', '-5', 'about 12', 'k', 'tokens', undefined, null, true]) assert.equal(parseTokens(bad), null, String(bad));
});

test('token figures are shown short', () => {
  assert.equal(fmtTokens(950), '950');
  assert.equal(fmtTokens(85400), '85k');
  assert.equal(fmtTokens(1234567), '1.23M');
});

// ------------------------------------------------------------------ recording what each agent used

function running(t) {
  const dir = folder(t);
  const L = planFromInput(PLAN, { mode: 'git' });
  save(dir, L);
  ok(cli(dir, 'start', 'format', '--agent', 'author-format'));
  ok(cli(dir, 'start', 'gst', '--agent', 'author-gst'));
  return dir;
}

test('usage is recorded per agent, and only for agents that are part of the run', (t) => {
  const dir = running(t);
  assert.match(ok(cli(dir, 'usage', 'author-format', '--tokens', '85400')), /author-format has used 85k tokens/);
  const u = load(dir).run.usage['author-format'];
  assert.deepEqual([u.tokens, u.reports], [85400, 1]);
  refused(cli(dir, 'usage', 'someone-else', '--tokens', '100'), /No agent called "someone-else"/);
  refused(cli(dir, 'usage', '--tokens', '100'), /No agent called/);
  refused(cli(dir, 'usage', 'author-format'), /Give the token figure/);
  refused(cli(dir, 'usage', 'author-format', '--tokens', 'plenty'), /Give the token figure/);
});

test('for one launched agent the highest figure stands: it is a running total, never added up', (t) => {
  const dir = running(t);
  ok(cli(dir, 'handle', 'author-gst', 'agent-111'));
  ok(cli(dir, 'usage', 'author-gst', '--tokens', '90000'));
  ok(cli(dir, 'usage', 'author-gst', '--tokens', '140000'));
  let u = load(dir).run.usage['author-gst'];
  assert.deepEqual([u.tokens, u.reports], [140000, 2]);
  ok(cli(dir, 'usage', 'author-gst', '--tokens', '100000')); // an older figure arriving late changes nothing
  u = load(dir).run.usage['author-gst'];
  assert.equal(u.tokens, 140000);
  assert.deepEqual(Object.keys(u.launches), ['agent-111']);
});

test('a replacement agent under the same name is a new launch, and its figure is added', (t) => {
  const dir = running(t);
  ok(cli(dir, 'handle', 'author-format', 'agent-aaa'));
  ok(cli(dir, 'usage', 'author-format', '--tokens', '80000'));
  ok(cli(dir, 'requeue', 'format', '--why', 'agent lost'));
  ok(cli(dir, 'start', 'format', '--agent', 'author-format'));
  ok(cli(dir, 'handle', 'author-format', 'agent-bbb')); // the fresh agent's id
  assert.match(ok(cli(dir, 'usage', 'author-format', '--tokens', '30000')), /has used 110k tokens/);
  const u = load(dir).run.usage['author-format'];
  assert.equal(u.tokens, 110000);
  assert.deepEqual(Object.fromEntries(Object.entries(u.launches).map(([k, v]) => [k, v.tokens])), { 'agent-aaa': 80000, 'agent-bbb': 30000 });
  assert.equal(Object.keys(load(dir).run.agents).length, 2, 'the replacement did not use up another agent slot');
  // the id can also be given directly
  ok(cli(dir, 'usage', 'author-format', '--tokens', '5000', '--id', 'agent-ccc'));
  assert.equal(load(dir).run.usage['author-format'].tokens, 115000);
});

test('tokens stay with the model the agent was on when they were recorded', (t) => {
  const dir = running(t);
  ok(cli(dir, 'handle', 'author-gst', 'agent-opus'));
  ok(cli(dir, 'usage', 'author-gst', '--tokens', '100000')); // on opus
  ok(cli(dir, 'fallback', 'gst', '--why', 'opus is out of quota')); // steps down to sonnet
  ok(cli(dir, 'start', 'gst', '--agent', 'author-gst'));
  ok(cli(dir, 'handle', 'author-gst', 'agent-sonnet'));
  ok(cli(dir, 'usage', 'author-gst', '--tokens', '40000')); // the fresh agent, on sonnet
  const s = usageSummary(load(dir));
  assert.deepEqual(s.byModel, { opus: 100000, sonnet: 40000 });
  assert.equal(s.total, 140000);
  assert.match(ok(cli(dir, 'status')), /Total recorded: 140k tokens \(opus 100k, sonnet 40k\)/);
});

test('usage is not accepted once the run is over', (t) => {
  const dir = running(t);
  ok(cli(dir, 'abort', '--why', 'stop'));
  refused(cli(dir, 'usage', 'author-format', '--tokens', '1000'), /The run is aborted/);
});

test('status shows each author\'s tokens, a total by model, and says when some are missing', (t) => {
  const dir = running(t);
  ok(cli(dir, 'usage', 'author-format', '--tokens', '85400'));
  let out = ok(cli(dir, 'status'));
  assert.match(out, /author: author-format.*, 85k tokens/);
  assert.match(out, /Agent usage, as Claude Code reported it \(the coordinator's own usage is not included\):/);
  assert.match(out, /author-format \(author, sonnet\): 85k tokens/);
  assert.match(out, /author-gst \(author, opus\): not recorded/);
  assert.match(out, /Total recorded: 85k tokens \(sonnet 85k\)\. Not recorded for 1 agent, so the true total is higher\./);

  ok(cli(dir, 'usage', 'author-gst', '--tokens', '140000'));
  out = ok(cli(dir, 'status'));
  assert.match(out, /Total recorded: 225k tokens \(sonnet 85k, opus 140k\)$/m);
  assert.doesNotMatch(out, /true total is higher/);
});

test('a verifier\'s usage is counted against the model it checked on', (t) => {
  const dir = running(t);
  ok(cli(dir, 'built', 'format', '--report', '[done]', '--branch', 'wt-format'));
  ok(cli(dir, 'review', 'format', '--agent', 'verifier-1'));
  ok(cli(dir, 'usage', 'verifier-1', '--tokens', '40k'));
  const s = usageSummary(load(dir));
  assert.deepEqual(s.rows.find((r) => r.name === 'verifier-1'), { name: 'verifier-1', role: 'verifier', model: 'sonnet', tokens: 40000 });
  assert.deepEqual(s.byModel, { sonnet: 40000 });
  assert.deepEqual(s.missing.sort(), ['author-format', 'author-gst']);
});

test('a run with no agents yet shows no usage section', (t) => {
  const dir = folder(t);
  save(dir, planFromInput(PLAN, { mode: 'git' }));
  assert.doesNotMatch(ok(cli(dir, 'status')), /Agent usage/);
});

// ------------------------------------------------------------------ estimating from the project's own past

test('with no earlier runs there is no estimate, and the preview says so', (t) => {
  const dir = folder(t);
  assert.deepEqual(pastAverages(dir), { agents: 0, runs: 0, author: {}, anyAuthor: null, verifier: null });
  assert.equal(estimateFor(planFromInput(PLAN, { mode: 'git' }), pastAverages(dir)), null);
  assert.match(ok(cli(dir, 'preview', '--plan', writePlan(dir))), /Estimate: none yet\. This project has no earlier runs with recorded usage/);
});

test('the estimate uses this project\'s own averages, by model, with a fallback for models not seen before', (t) => {
  const dir = folder(t);
  // one earlier run: two sonnet authors (60k, 100k), one opus author (200k), one haiku author unrecorded, one verifier (50k)
  pastRun(dir, 'run-1', { 'author-format': 60000, 'author-parse': 100000, 'author-gst': 200000, 'verifier-1': 50000 });
  const avgs = pastAverages(dir);
  assert.equal(avgs.runs, 1);
  assert.equal(avgs.agents, 4);
  assert.deepEqual(avgs.author, { sonnet: 80000, opus: 200000 });
  assert.equal(avgs.anyAuthor, 120000);
  assert.equal(avgs.verifier, 50000);

  // this plan: 2 sonnet authors, 1 opus, 1 haiku (never seen: falls back to the all-author average), about 2 verifiers
  const e = estimateFor(planFromInput(PLAN, { mode: 'git' }), avgs);
  assert.equal(e.tokens, 80000 + 80000 + 200000 + 120000 + 2 * 50000);
  assert.match(ok(cli(dir, 'preview', '--plan', writePlan(dir))), /Estimate: roughly 580k tokens for the agents, going by 4 agents in 1 earlier run here\./);
});

test('runs still in progress and runs with nothing recorded do not feed the estimate', (t) => {
  const dir = folder(t);
  pastRun(dir, 'run-empty', {});
  const L = planFromInput(PLAN, { mode: 'git' });
  L.run.agents['author-format'] = 'author';
  L.items[0].author = 'author-format';
  L.run.usage = { 'author-format': { tokens: 999999, reports: 1 } };
  save(dir, L); // active, so not history yet
  assert.equal(pastAverages(dir).agents, 0);
  assert.equal(pastAverages(dir).runs, 0);
  // an abandoned run is kept in the history for cleanup, but its half-finished agents do not feed the averages
  assert.equal(runCli(['abort', '--why', 'stop'], dir).code, 0);
  assert.ok(fs.readdirSync(path.join(dir, '.swarm', 'history')).length >= 2);
  assert.equal(pastAverages(dir).agents, 0);
});

test('starting a run prints the same estimate line for the coordinator to pass on', (t) => {
  const dir = folder(t);
  pastRun(dir, 'run-1', { 'author-format': 60000, 'verifier-1': 50000 });
  const out = ok(cli(dir, 'init', '--plan', writePlan(dir, PLAN, 'plan-input.json')));
  assert.match(out, /^Estimate: roughly \d+k tokens for the agents, going by 2 agents in 1 earlier run here\./m);
});

// ------------------------------------------------------------------ the preview

test('the preview shows the rounds, the model for each item and what it waits for', (t) => {
  const dir = folder(t);
  const out = ok(cli(dir, 'preview', '--plan', writePlan(dir)));
  assert.match(out, /^Preview only\. Nothing has been started and nothing was recorded\./);
  assert.match(out, /Mode: git\. Up to 4 authors at once/);
  assert.match(out, /Round 1 \(these run together\):\n {2}- format: formatINR\n {6}model sonnet \(routine work, so sonnet by policy\)/);
  assert.match(out, /- gst: splitGst\n {6}model opus \(hard work, so opus by policy\)/);
  assert.match(out, /Round 2:\n {2}- parse: parseINR[\s\S]*?waits for format/);
  assert.match(out, /Round 3:\n {2}- docs: Usage docs\n {6}model haiku[\s\S]*?waits for format, parse, gst\n {6}inferred, not in your plan: check/);
  assert.match(out, /owns src\/gst\.js; done when: node --test tests\/gst_test\.js/);
  assert.match(out, /Agents: 4 authors \(2 on sonnet, 1 on opus, 1 on haiku\) plus about 2 verifiers on sonnet: 6 in all, against a limit of 8\./);
  assert.doesNotMatch(out, /OVER THE LIMIT/);
  assert.match(out, /Whole-plan check at the end: node --test/);
});

test('the preview starts nothing and records nothing', (t) => {
  const dir = folder(t);
  const file = writePlan(dir);
  ok(cli(dir, 'preview', '--plan', file));
  assert.deepEqual(fs.readdirSync(path.join(dir, '.swarm')).sort(), ['.gitignore', 'preview-input.json'],
    'only the file the caller wrote, plus the note that keeps the folder out of git');
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', '.gitignore'), 'utf8'), '*\n', 'so the repository still looks unchanged to the next run');
  assert.equal(load(dir), null);
  assert.match(cli(dir, 'status').out, /No swarm run in this folder/);
});

test('a plan over the agent limit is previewed with a clear warning instead of being refused', (t) => {
  const dir = folder(t);
  const items = Array.from({ length: 9 }, (_, n) => ({ id: `item-${n + 1}`, title: `Item ${n + 1}`, files: [`src/f${n + 1}.js`], check: 'npm test' }));
  const big = { ...PLAN, items };
  const out = ok(cli(dir, 'preview', '--plan', writePlan(dir, big)));
  assert.match(out, /9 authors \(9 on sonnet\) plus about 3 verifiers on sonnet: 12 in all, against a limit of 8\./);
  assert.match(out, /OVER THE LIMIT\. Starting this plan will ask you to raise it to 12, or you can say "use up to 12 agents" in the command\./);
  assert.doesNotMatch(ok(cli(dir, 'preview', '--plan', writePlan(dir, big), '--max-agents', '12')), /OVER THE LIMIT/);
  refused(cli(dir, 'init', '--plan', writePlan(dir, big, 'plan-input.json')), /cap is 8/); // a real start still refuses
});

test('in a folder that is not a git repository the preview shows one agent at a time', (t) => {
  const dir = folder(t, { git: false });
  const out = ok(cli(dir, 'preview', '--plan', writePlan(dir)));
  assert.match(out, /Mode: shared folder\. One agent at a time/);
  assert.doesNotMatch(out, /these run together/);
  assert.match(ok(cli(folder(t), 'preview', '--plan', writePlan(dir), '--mode', 'shared')), /Mode: shared folder/);
  refused(cli(dir, 'preview', '--plan', writePlan(dir), '--mode', 'git'), /not a git repository/); // as a real start would refuse
});

test('the preview checks the plan the same way a real start does', (t) => {
  const dir = folder(t);
  const bad = { goal: { title: 'x' }, items: [{ id: 'a', title: 'A', files: ['*.md'] }] };
  const r = cli(dir, 'preview', '--plan', writePlan(dir, bad));
  refused(r, /The plan is not ready/);
  assert.match(r.out, /needs "check"/);
  assert.match(r.out, /wildcard pattern/);
  refused(cli(dir, 'preview'), /Give the plan file/);
  refused(cli(dir, 'preview', '--plan', path.join(dir, 'missing.json')), /Could not read the plan file/);
});

test('a preview during a run leaves the run untouched', (t) => {
  const dir = running(t);
  const before = fs.readFileSync(path.join(dir, '.swarm', 'ledger.json'), 'utf8');
  ok(cli(dir, 'preview', '--plan', writePlan(dir)));
  assert.equal(fs.readFileSync(path.join(dir, '.swarm', 'ledger.json'), 'utf8'), before);
});
