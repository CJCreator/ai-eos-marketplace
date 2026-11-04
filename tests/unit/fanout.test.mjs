// Analysis and planning fan-out (P11/P12): shards, fragment merge, plan merge, fragment/draft write policy.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { matchAny } from '../../plugins/ai-eos/scripts/lib/glob.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand, writeDecision } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { computeShards, defaultShardCount, FILES_PER_SHARD, MAX_SHARDS, replaceRegion, shardCap, sourceFiles } from '../../plugins/ai-eos/scripts/lib/shards.mjs';
import { agentModels } from '../../plugins/ai-eos/scripts/lib/models.mjs';
import { validateReport } from '../../plugins/ai-eos/scripts/lib/reports.mjs';
import { aieos, cleanup, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const ANCHORED = { anchored: true };

function project(opts) {
  const dir = tempProject('node-web', opts);
  dirs.push(dir);
  return dir;
}

/** Every file matches exactly one shard's globs, and that shard lists it. */
function assertPartition(files, shards) {
  const seen = new Map();
  for (const s of shards) {
    for (const f of s.members ?? files.filter((x) => matchAny(x, s.globs, ANCHORED))) {
      assert.ok(!seen.has(f), `${f} is in ${seen.get(f)} and ${s.id}`);
      seen.set(f, s.id);
    }
  }
  for (const f of files) {
    const owners = shards.filter((s) => matchAny(f, s.globs, ANCHORED)).map((s) => s.id);
    assert.deepEqual(owners, [seen.get(f)], `${f} must match exactly the globs of its own shard`);
  }
  assert.equal(seen.size, files.length, 'every file is in a shard');
}

// ---------------------------------------------------------------- PAR-14 shards

test('PAR-14: shards are balanced, cover every file once and respect N; a dominant directory is split', () => {
  const files = [];
  for (const [dir, n] of [['src/api', 400], ['src/web', 350], ['src/core', 300], ['test', 200], ['docs', 60], ['scripts', 20]]) {
    for (let i = 0; i < n; i++) files.push(`${dir}/f${i}.js`);
  }
  files.push('src/index.js', 'README.md', 'package.json');
  for (const n of [1, 2, 3, 4, 5, 8]) {
    const { files: count, shards } = computeShards(files, n);
    assert.equal(count, files.length);
    assert.ok(shards.length <= n && shards.length >= 1, `≤ ${n} shards (got ${shards.length})`);
    assertPartition(files, shards);
    assert.deepEqual(shards.map((s) => s.id), shards.map((_, i) => `S${i + 1}`));
    assert.equal(shards.reduce((a, s) => a + s.files, 0), files.length);
  }
  const four = computeShards(files, 4).shards;
  assert.equal(four.length, 4);
  const sizes = four.map((s) => s.files);
  assert.ok(Math.max(...sizes) <= 1.5 * Math.min(...sizes), `balanced: ${sizes.join(', ')}`);
  const globs = four.flatMap((s) => s.globs);
  assert.ok(globs.includes('src/api/**') && globs.includes('src/*'), 'src (dominant) is split one level deeper');
  assert.ok(!globs.includes('src/**'));
  assert.deepEqual(computeShards(files, 1).shards[0].globs.sort(), ['*', 'docs/**', 'scripts/**', 'src/**', 'test/**']);
  assert.deepEqual(computeShards([], 3), { files: 0, shards: [] });
  // Default N = max(1, min(16, ceil(files / 150))): max_parallel_agents no longer bounds it (analysts queue for admission).
  assert.equal(FILES_PER_SHARD, 150);
  assert.equal(defaultShardCount(10, 7), 1);
  assert.equal(defaultShardCount(150, 7), 1);
  assert.equal(defaultShardCount(151, 7), 2);
  assert.equal(defaultShardCount(1333, 7), 9);
  assert.equal(defaultShardCount(1333, 50), 9);
  assert.equal(defaultShardCount(1333, 2), 9, 'a small max_parallel_agents does not shrink the split');
  assert.equal(defaultShardCount(2400, 50), 16, 'exactly the cap');
  assert.equal(defaultShardCount(3000, 6), 16, 'bounded by the default maximum of 16');
  assert.equal(defaultShardCount(100000, 100), MAX_SHARDS);
  assert.equal(defaultShardCount(3000, 6, { cap: 4 }), 4, 'an explicit cap wins over the default maximum');
  assert.equal(defaultShardCount(0, 7), 1);
  assert.equal(defaultShardCount(NaN, undefined), 1);
  // The maximum is configurable through AIEOS_MAX_SHARDS; anything that is not a positive integer is ignored.
  assert.equal(shardCap({}), 16);
  assert.equal(shardCap({ AIEOS_MAX_SHARDS: '6' }), 6);
  for (const bad of ['0', '-3', 'many', '2.5', '']) assert.equal(shardCap({ AIEOS_MAX_SHARDS: bad }), 16, `AIEOS_MAX_SHARDS=${bad}`);
});

test('PAR-14: analyze shards lists source files (engineering/ and artifact dirs excluded) from git and from a walk', () => {
  for (const git of [true, false]) {
    const dir = project({ git });
    for (let i = 0; i < 12; i++) write(dir, `src/mod${i % 3}/f${i}.js`, `export const x${i} = ${i};\n`);
    write(dir, 'node_modules/dep/index.js', 'x');
    write(dir, 'dist/bundle.js', 'x');
    write(dir, 'src/mod0/node_modules/inner.js', 'x');
    if (git) write(dir, '.gitignore', 'ignored.log\n');
    write(dir, 'ignored.log', 'x');
    const files = sourceFiles(dir);
    assert.ok(files.length > 12, `${git ? 'git' : 'walk'}: ${files.length}`);
    assert.ok(files.every((f) => !f.startsWith('engineering/') && !f.includes('node_modules/') && !f.startsWith('dist/')), files.join(','));
    assert.ok(files.includes('src/mod1/f1.js') && files.includes('package.json'));
    if (git) assert.ok(!files.includes('ignored.log'), 'git ignore rules apply');
    const r = aieos(dir, ['analyze', 'shards', '--max', '3', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.files, files.length);
    assert.ok(r.json.shards.length >= 1 && r.json.shards.length <= 3);
    assert.ok(r.json.shards.every((s) => /^S\d+$/.test(s.id) && Array.isArray(s.globs) && typeof s.files === 'number' && !('members' in s)));
    assertPartition(files, r.json.shards);
    const one = aieos(dir, ['analyze', 'shards', '--json']);
    assert.equal(one.json.shards.length, 1, 'small repo: default N is 1');
    assert.equal(aieos(dir, ['analyze', 'shards', '--max', '0']).code, 2, '--max must be positive');
  }
});

// ---------------------------------------------------------------- PAR-15 merge

test('PAR-15: analyze merge places fragments in task-number order between the markers, idempotently', () => {
  const dir = project();
  const file = 'engineering/repo-analysis.md';
  const before = read(dir, file);
  assert.equal(aieos(dir, ['analyze', 'merge']).code, 1, 'no fragments: refused');
  write(dir, 'engineering/.ai-eos/analysis/REPO-010.md', '## Shard S3: test/**\n\nTests.\n');
  write(dir, 'engineering/.ai-eos/analysis/REPO-002.md', '## Shard S2: src/web/**\n\nWeb.\n');
  write(dir, 'engineering/.ai-eos/analysis/REPO-001.md', '## Shard S1: src/api/**\n\nApi.\n');
  write(dir, 'engineering/.ai-eos/analysis/REQAN-001.md', '## REQ-100 — Not a survey\n');
  const r = aieos(dir, ['analyze', 'merge', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.fragments, ['REPO-001', 'REPO-002', 'REPO-010']);
  assert.equal(r.json.changed, true);
  const merged = read(dir, file);
  assert.ok(merged.startsWith(before.replace(/\s*$/, '')), 'content outside the markers is untouched (markers appended)');
  const region = merged.slice(merged.indexOf('<!-- ai-eos:survey:start -->'), merged.indexOf('<!-- ai-eos:survey:end -->'));
  assert.ok(region.indexOf('Shard S1') < region.indexOf('Shard S2') && region.indexOf('Shard S2') < region.indexOf('Shard S3'));
  assert.ok(!region.includes('Not a survey'), 'requirements fragments are a different kind');
  const again = aieos(dir, ['analyze', 'merge', '--json']);
  assert.equal(again.json.changed, false);
  assert.equal(read(dir, file), merged, 'idempotent');
  // A corrected fragment replaces the region; text written after the markers stays.
  write(dir, file, `${merged}\n## Summary\n\nHand-written.\n`);
  write(dir, 'engineering/.ai-eos/analysis/REPO-002.md', '## Shard S2: src/web/**\n\nWeb, corrected.\n');
  assert.equal(aieos(dir, ['analyze', 'merge']).code, 0);
  const text = read(dir, file);
  assert.match(text, /Web, corrected\./);
  assert.ok(!/Web\.\n/.test(text));
  assert.match(text, /## Summary\n\nHand-written\.\n$/);
  assert.equal(text.split('<!-- ai-eos:survey:start -->').length, 2, 'one marker pair');

  const req = aieos(dir, ['analyze', 'merge', '--kind', 'requirements', '--json']);
  assert.equal(req.code, 0, req.stderr);
  assert.deepEqual(req.json.fragments, ['REQAN-001']);
  assert.match(read(dir, 'engineering/requirements.md'), /<!-- ai-eos:requirements:start -->\n<!-- REQAN-001 -->\n## REQ-100 — Not a survey\n<!-- ai-eos:requirements:end -->/);
  assert.equal(aieos(dir, ['analyze', 'merge', '--kind', 'nope']).code, 2);
});

test('PAR-15: replaceRegion keeps surrounding text and refuses malformed markers', () => {
  const s = '<!-- ai-eos:survey:start -->';
  const e = '<!-- ai-eos:survey:end -->';
  assert.equal(replaceRegion('', 'survey', 'X'), `${s}\nX\n${e}\n`);
  assert.equal(replaceRegion(`a\n${s}\nold\n${e}\nb\n`, 'survey', 'new'), `a\n${s}\nnew\n${e}\nb\n`);
  assert.equal(replaceRegion(`a\r\n${s}\r\nold\r\n${e}\r\n`, 'survey', 'x\ny'), `a\r\n${s}\r\nx\r\ny\r\n${e}\r\n`);
  assert.throws(() => replaceRegion(`${e}\n${s}\n`, 'survey', 'x'));
  assert.throws(() => replaceRegion(`${s}\n`, 'survey', 'x'));
});

// ---------------------------------------------------------------- PAR-16 plan merge

const REQS = `# Requirements\n\n## REQ-001 — Health endpoint\n| Field | Value |\n|---|---|\n| Status | approved |\n\n## REQ-002 — Status badge\n| Field | Value |\n|---|---|\n| Status | approved |\n`;
function task(id, agent, overrides = {}) {
  return {
    task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
    agent, priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`], acceptance_criteria: ['It works as specified'],
    validation: [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' }],
    expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...overrides,
  };
}
function planning() {
  const dir = project();
  write(dir, 'engineering/requirements.md', REQS);
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
  return dir;
}
const draft = (dir, id, tasks) => write(dir, `engineering/.ai-eos/drafts/${id}.json`, { tasks });

test('PAR-16: plan merge assembles drafts into tasks.json, runs plan check, and is idempotent', () => {
  const dir = planning();
  assert.equal(aieos(dir, ['plan', 'merge']).code, 1, 'no drafts: refused');
  draft(dir, 'PLANDR-002', [task('FE-200', 'frontend-engineer', { requirement_ids: ['REQ-002'], depends_on: ['BE-100'] })]);
  draft(dir, 'PLANDR-001', [task('BE-100', 'backend-engineer'), task('QA-100', 'qa-engineer', { depends_on: ['BE-100'], files_owned: ['test/api/**'] })]);
  const r = aieos(dir, ['plan', 'merge', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.merged, true);
  assert.deepEqual(r.json.drafts, ['PLANDR-001', 'PLANDR-002']);
  assert.deepEqual(r.json.added, ['BE-100', 'QA-100', 'FE-200']);
  assert.equal(r.json.ok, true, r.json.errors?.join('\n'));
  assert.ok(r.json.parallelism && Array.isArray(r.json.waves), 'plan check result is included');
  const plan = readJson(dir, 'engineering/.ai-eos/tasks.json');
  assert.equal(plan.schema_version, 1);
  assert.match(plan.plan_id, /^PLAN-\d{3,}$/);
  assert.deepEqual(plan.tasks.map((t) => t.task_id), ['BE-100', 'QA-100', 'FE-200']);
  assert.match(read(dir, 'engineering/plan.md'), /BE-100/, 'plan.md rendered');

  const again = aieos(dir, ['plan', 'merge', '--json']);
  assert.equal(again.code, 0, again.stdout);
  assert.deepEqual(again.json.added, []);
  assert.deepEqual(again.json.unchanged.sort(), ['BE-100', 'FE-200', 'QA-100']);
  assert.deepEqual(readJson(dir, 'engineering/.ai-eos/tasks.json'), plan, 'idempotent');

  // A task already in tasks.json (written by the orchestrator) is kept; a later draft adds to it.
  draft(dir, 'PLANDR-003', [task('BE-300', 'backend-engineer', { requirement_ids: ['REQ-002'], depends_on: ['FE-200'] })]);
  const third = aieos(dir, ['plan', 'merge', '--json']);
  assert.equal(third.code, 0, third.stdout);
  assert.deepEqual(third.json.added, ['BE-300']);
  assert.equal(readJson(dir, 'engineering/.ai-eos/tasks.json').tasks.length, 4);
});

test('PAR-16: plan merge refuses duplicate IDs, unresolved dependencies, invalid drafts and a non-PLANNING workflow', () => {
  const dir = planning();
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-007', tasks: [task('BE-001', 'backend-engineer')] });
  const before = read(dir, 'engineering/.ai-eos/tasks.json');
  draft(dir, 'PLANDR-001', [task('BE-100', 'backend-engineer'), task('BE-001', 'backend-engineer', { title: 'Clash with tasks.json' })]);
  draft(dir, 'PLANDR-002', [task('BE-100', 'backend-engineer', { title: 'Clash between drafts' }), task('FE-200', 'frontend-engineer', { depends_on: ['XX-999', 'BE-100'] })]);
  const r = aieos(dir, ['plan', 'merge', '--json']);
  assert.equal(r.code, 1);
  assert.equal(r.json.ok, false);
  const details = r.json.details.join('\n');
  assert.match(details, /duplicate task ID BE-001 \(in tasks\.json, PLANDR-001\)/);
  assert.match(details, /duplicate task ID BE-100 \(in PLANDR-001, PLANDR-002\)/);
  assert.match(details, /FE-200 depends on XX-999/);
  assert.ok(!/depends on .*BE-100/.test(details), 'a dependency on a duplicated task still resolves');
  assert.equal(read(dir, 'engineering/.ai-eos/tasks.json'), before, 'nothing written on refusal');

  fs.rmSync(path.join(dir, 'engineering/.ai-eos/drafts'), { recursive: true });
  draft(dir, 'PLANDR-001', [{ task_id: 'BE-100', title: 'missing fields' }]);
  const bad = aieos(dir, ['plan', 'merge', '--json']);
  assert.equal(bad.code, 1);
  assert.match(bad.json.details.join('\n'), /PLANDR-001: invalid draft .*missing required property/);
  write(dir, 'engineering/.ai-eos/drafts/PLANDR-002.json', '{ not json');
  assert.match(aieos(dir, ['plan', 'merge', '--json']).json.details.join('\n'), /PLANDR-002: invalid draft: not valid JSON/);
  assert.equal(read(dir, 'engineering/.ai-eos/tasks.json'), before);

  fs.rmSync(path.join(dir, 'engineering/.ai-eos/drafts'), { recursive: true });
  draft(dir, 'PLANDR-001', [task('BE-100', 'backend-engineer')]);
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
  const wrongState = aieos(dir, ['plan', 'merge', '--json']);
  assert.equal(wrongState.code, 1);
  assert.match(wrongState.json.error, /only in PLANNING/);
  assert.equal(read(dir, 'engineering/.ai-eos/tasks.json'), before);
});

// ---------------------------------------------------------------- PAR-18 policy

const ROOT = '/repo';
const repoAnalyst = actorOf('ai-eos:repository-analyst', 'a-repo');
const reqAnalyst = actorOf('ai-eos:requirement-analyst', 'a-req');
const archAnalyst = actorOf('ai-eos:architecture-analyst', 'a-arch');
const planner = actorOf('ai-eos:task-planner', 'a-plan');
const engineer = actorOf('ai-eos:backend-engineer', 'a-be');
const main = actorOf(null, null);
// Q3: each fragment writer is bound to its reserved ID (adhoc.json) by `aieos claim <ID>`.
const bound = (id, actor) => ({ id, agent: actor.agent, agent_type: actor.agentType, agent_id: actor.agentId });
const RESERVATIONS = [bound('REPO-004', repoAnalyst), bound('REQAN-001', reqAnalyst), bound('ARCHAN-001', archAnalyst), bound('PLANDR-002', planner)];

function decide(rel, actor, extra = {}) {
  return writeDecision({
    rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config: structuredClone(DEFAULTS), workflowState: 'PLANNING',
    planApprovalValid: false, locks: [], reservations: RESERVATIONS, ...extra,
  }).decision;
}

test('PAR-18: an analyst writes only the fragment of the ID bound to it, a planner only its own draft', () => {
  assert.equal(planner.kind, 'aieos-readonly', 'task-planner is a read-only agent');
  assert.equal(decide('engineering/.ai-eos/analysis/REPO-004.md', repoAnalyst), null);
  assert.equal(decide('engineering/.ai-eos/analysis/REPO-004.md', repoAnalyst, { autoAllow: true }), 'allow');
  assert.equal(decide('engineering/.ai-eos/analysis/REQAN-001.md', reqAnalyst), null);
  assert.equal(decide('engineering/.ai-eos/analysis/ARCHAN-001.md', archAnalyst), null);
  assert.equal(decide('engineering/.ai-eos/drafts/PLANDR-002.json', planner), null);
  assert.equal(decide('engineering/.ai-eos/drafts/PLANDR-002.json', planner, { autoAllow: true }), 'allow');
  for (const [rel, actor] of [
    ['engineering/.ai-eos/analysis/REQAN-001.md', repoAnalyst], // another agent's kind of fragment
    ['engineering/.ai-eos/analysis/REPO-004.md', reqAnalyst],
    ['engineering/.ai-eos/analysis/REPO-004.md', planner],
    ['engineering/.ai-eos/drafts/PLANDR-002.json', repoAnalyst],
    ['engineering/.ai-eos/drafts/PLANDR-002.md', planner], // wrong extension
    ['engineering/.ai-eos/drafts/BE-100.json', planner],
    ['engineering/.ai-eos/drafts/sub/PLANDR-002.json', planner],
    ['engineering/.ai-eos/analysis/REPO-004.md.bak', repoAnalyst],
    ['engineering/.ai-eos/tasks.json', planner],
    ['engineering/.ai-eos/state.json', repoAnalyst],
    ['engineering/plan.md', planner],
    ['engineering/repo-analysis.md', planner],
    ['src/app.js', planner],
    ['engineering/.ai-eos/analysis/REPO-004.md', engineer],
    ['engineering/.ai-eos/drafts/PLANDR-002.json', engineer],
    ['engineering/.ai-eos/analysis/REPO-005.md', repoAnalyst], // right kind, but not the ID bound to it
    ['engineering/.ai-eos/drafts/PLANDR-003.json', planner],
  ]) {
    assert.equal(decide(rel, actor), 'deny', `${actor.agent} must not write ${rel}`);
  }
  // Unbound (never claimed): denied with the claim instruction.
  assert.equal(decide('engineering/.ai-eos/analysis/REPO-004.md', repoAnalyst, { reservations: [] }), 'deny');
  assert.equal(decide('engineering/.ai-eos/drafts/PLANDR-002.json', actorOf('ai-eos:task-planner', 'other'), { autoAllow: true }), 'deny');
  assert.equal(decide('engineering/repo-analysis.md', repoAnalyst), null, 'the unsharded artifact stays writable');
  assert.equal(decide('engineering/notes/plan-group-1.md', planner), null, 'notes are writable by every agent');
});

test('PAR-18: shell redirects into fragments follow the same rule; subagents may shard but not merge', () => {
  const AIEOS = aieosScript();
  const ctx = (actor) => ({
    actor, config: structuredClone(DEFAULTS), aieosPath: AIEOS, root: ROOT, toolName: 'Bash', autoAllow: true,
    relToRoot: (abs) => (toPosix(abs).startsWith(`${ROOT}/`) ? toPosix(abs).slice(ROOT.length + 1) : null),
    writeCheck: (rel) => writeDecision({ rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config: structuredClone(DEFAULTS), workflowState: 'PLANNING', planApprovalValid: false, locks: [], reservations: [bound('PLANDR-001', planner)] }),
    currentBranch: () => 'feature/x',
  });
  const run = (cmd, actor) => evaluateCommand(cmd, ctx(actor)).decision;
  assert.equal(run('echo x > engineering/.ai-eos/drafts/PLANDR-001.json', repoAnalyst), 'deny');
  assert.notEqual(run('echo x > engineering/.ai-eos/drafts/PLANDR-001.json', planner), 'deny');
  assert.equal(run('echo x > engineering/.ai-eos/drafts/PLANDR-002.json', planner), 'deny', 'not the bound ID');
  for (const actor of [repoAnalyst, planner]) {
    assert.equal(run(`node "${AIEOS}" analyze shards --json`, actor), 'allow', `${actor.agent}: shards is read-only`);
    assert.equal(run(`node "${AIEOS}" analyze merge`, actor), 'deny', `${actor.agent}: merge is orchestrator-only`);
    assert.equal(run(`node "${AIEOS}" plan merge`, actor), 'deny', `${actor.agent}: plan merge is orchestrator-only`);
  }
  for (const cmd of ['analyze shards --max 3', 'analyze merge', 'analyze merge --kind requirements', 'plan merge --json']) {
    assert.equal(run(`node "${AIEOS}" ${cmd}`, main), 'allow', `orchestrator auto-runs ${cmd}`);
  }
});

test('task-planner: routed like architecture-analyst and its reports validate', () => {
  const models = agentModels(structuredClone(DEFAULTS));
  assert.equal(models['task-planner'].model, models['architecture-analyst'].model);
  const report = {
    task_id: 'PLANDR-001', agent: 'task-planner', status: 'completed', requirements_addressed: ['REQ-001'],
    files_inspected: ['engineering/repo-analysis.md'], files_created: ['engineering/.ai-eos/drafts/PLANDR-001.json'], files_modified: [],
    implementation_summary: 'Drafted 3 tasks for the API group.', tests_executed: [], evidence: [], blockers: [], risks: [], handoff: 'none',
  };
  assert.deepEqual(validateReport(report, 'ai-eos:task-planner'), []);
});
