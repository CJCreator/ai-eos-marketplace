// allow-similar (feature-scoped grants): a parked guard ask with a `similar` descriptor offers allow-similar;
// the typed /ai-eos:decide D-NNN allow-similar records a grant in inbox.json grants[] that allows later asks of
// the same category and scope (ecosystem, directory, command head) while the workflow_id is unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { answerItem, commandHead, grantMatches, NO_SIMILAR, openItem, similarOf, useFeatureGrants } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { aieos, cleanup, decisionOf, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const REQS = '\n## REQ-001 — Health endpoint\n\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const CHECK = { check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' };
const task = (id, agent, extra) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.', agent, priority: 'high',
  depends_on: [], acceptance_criteria: ['It works as specified'], validation: [CHECK], expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...extra,
});
const ENVELOPE = {
  enabled: true,
  allowed_paths: ['src/**', 'test/**'],
  forbidden_paths: ['**/generated/**', '.github/**'],
  p2: { allow: ['dependency_add'], ecosystems: ['npm'], dependency_allowlist: ['lodash*'] },
  max_tasks: 12, max_estimate_minutes: 180,
};

/** A node-web project with a running plan and an approved autopilot envelope. */
function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', read(dir, 'engineering/requirements.md') + REQS);
  const config = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...config, require_plan_approval: false, autopilot: ENVELOPE });
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
    task('BE-001', 'backend-engineer', { files_owned: ['src/server/**', 'test/api*.test.js'] }),
  ] });
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
  assert.equal(aieos(dir, ['plan', 'check', '--submit', '--json']).code, 0);
  assert.match(message(decide(dir, 'approve autopilot')), /✅ AI-EOS autopilot policy approved/);
  return dir;
}

const decide = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });
const message = (r) => r.json?.systemMessage || '';
const bash = (dir, command) => hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command } });
const writeGuard = (dir, rel) => hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, rel), content: '' } });
const reason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';
const inbox = (dir) => readJson(dir, 'engineering/.ai-eos/inbox.json');
const parkedId = (r) => /parked as (D-\d+)/.exec(reason(r))?.[1] || null;
const item = (dir, id) => inbox(dir).items.find((i) => i.id === id);
const workflowId = (dir) => readJson(dir, 'engineering/.ai-eos/state.json').workflow_id;
const events = (dir) => read(dir, 'engineering/.ai-eos/events.jsonl').trim().split('\n').map((l) => JSON.parse(l));

describe('similar descriptors', () => {
  test('dependency → ecosystem, writes → parent directory, commands → first two words', () => {
    assert.deepEqual(similarOf({ category: 'p2:dependency_add', ecosystem: 'npm', packages: ['left-pad'] }), { category: 'p2:dependency_add', scope: { ecosystem: 'npm' } });
    assert.equal(similarOf({ category: 'p2:dependency_add', ecosystem: null }), null, 'unknown ecosystem');
    assert.deepEqual(similarOf({ category: 'off_plan', paths: ['src/server/a.js'] }), { category: 'off_plan', scope: { dir: 'src/server/**' } });
    assert.deepEqual(similarOf({ category: 'removal', paths: ['lib/a/x.js', 'lib/b/y.js'] }), { category: 'removal', scope: { dir: 'lib/**' } });
    assert.equal(similarOf({ category: 'off_plan', paths: ['README.md'] }), null, 'the project root is too broad');
    assert.equal(similarOf({ category: 'off_plan', paths: ['../x/a.js'] }), null);
    assert.equal(similarOf({ category: 'removal', paths: null }), null);
    assert.deepEqual(similarOf({ category: 'process_kill' }, { command: 'pkill -f node-dev-server' }), { category: 'process_kill', scope: { head: 'pkill -f' } });
    assert.equal(similarOf({ category: 'modified_script' }), null, 'no command, no head');
    for (const c of NO_SIMILAR) assert.equal(similarOf({ category: c, paths: ['src/a/b.js'] }, { command: 'x y z' }), null, c);
    assert.equal(similarOf({ category: 'p2:migration' }, { command: 'npx prisma migrate' }), null);
    assert.equal(similarOf({ category: 'git_push' }, { command: 'git push origin x', never: new Set(['git_push']) }), null);
    assert.equal(commandHead('FOO=1 cd web && npm run build'), 'npm run');
    assert.equal(commandHead('cd web; node scripts/gen.js --x'), 'node scripts/gen.js');
    assert.equal(commandHead('ls'), 'ls');
  });

  test('a grant matches the same category and scope in the same workflow only', () => {
    const dep = { category: 'p2:dependency_add', scope: { ecosystem: 'npm' }, workflow_id: 'WF-1' };
    assert.ok(grantMatches(dep, { category: 'p2:dependency_add', ecosystem: 'npm' }, { workflowId: 'WF-1' }));
    assert.ok(!grantMatches(dep, { category: 'p2:dependency_add', ecosystem: 'pypi' }, { workflowId: 'WF-1' }), 'other ecosystem');
    assert.ok(!grantMatches(dep, { category: 'p2:dependency_remove', ecosystem: 'npm' }, { workflowId: 'WF-1' }), 'other category');
    assert.ok(!grantMatches(dep, { category: 'p2:dependency_add', ecosystem: 'npm' }, { workflowId: 'WF-2' }), 'other workflow');
    const dir = { category: 'off_plan', scope: { dir: 'lib/util/**' }, workflow_id: 'WF-1' };
    assert.ok(grantMatches(dir, { category: 'off_plan', paths: ['lib/util/deep/b.js'] }, { workflowId: 'WF-1' }));
    assert.ok(!grantMatches(dir, { category: 'off_plan', paths: ['lib/utility.js'] }, { workflowId: 'WF-1' }), 'prefix is not a directory');
    assert.ok(!grantMatches(dir, { category: 'off_plan', paths: ['lib/util/a.js', 'lib/x.js'] }, { workflowId: 'WF-1' }), 'every path');
    const head = { category: 'process_kill', scope: { head: 'pkill -f' }, workflow_id: 'WF-1' };
    assert.ok(grantMatches(head, { category: 'process_kill' }, { command: 'pkill -f vite', workflowId: 'WF-1' }));
    assert.ok(!grantMatches(head, { category: 'process_kill' }, { command: 'pkill node', workflowId: 'WF-1' }), 'other head');
  });
});

describe('allow-similar end to end (guard → inbox → typed decide → guard)', () => {
  const dir = project();
  let dep;

  test('a dependency ask parks with a similar descriptor and the allow-similar option', () => {
    const r = bash(dir, 'npm install left-pad');
    assert.equal(decisionOf(r), 'deny');
    dep = parkedId(r);
    assert.ok(dep);
    assert.match(reason(r), /allow\|allow-similar\|deny/);
    const it = item(dir, dep);
    assert.deepEqual(it.options, ['allow', 'allow-similar', 'deny']);
    assert.deepEqual(it.similar, { category: 'p2:dependency_add', scope: { ecosystem: 'npm' } });
    assert.equal(it.workflow_id, workflowId(dir));
  });

  test('there is no CLI path to allow-similar', () => {
    assert.equal(aieos(dir, ['inbox', 'answer', dep, 'allow-similar']).code, 2);
    assert.equal(aieos(dir, ['inbox', 'grant', dep]).code, 2);
    assert.equal(decisionOf(bash(dir, 'echo {} > engineering/.ai-eos/inbox.json')), 'deny');
    assert.equal(item(dir, dep).status, 'open');
    assert.deepEqual(inbox(dir).grants || [], []);
  });

  test('the typed answer records a feature grant; any npm package is then allowed, and each use is logged', () => {
    const m = message(decide(dir, `${dep} allow-similar`));
    assert.match(m, new RegExp(`${dep} answered "allow-similar".*G-001.*any npm package`));
    const [g] = inbox(dir).grants;
    assert.deepEqual({ ...g, created_at: null }, {
      id: 'G-001', from_item: dep, category: 'p2:dependency_add', scope: { ecosystem: 'npm' }, workflow_id: workflowId(dir),
      created_at: null, uses: 0, last_used_at: null,
    });
    assert.equal(decisionOf(bash(dir, 'npm install left-pad')), 'allow', 'the exact retry (one-shot)');
    assert.equal(decisionOf(bash(dir, 'npm install express-x')), 'allow', 'another npm package, not on the allowlist');
    assert.equal(decisionOf(bash(dir, 'npm install zod@3 chalk')), 'allow');
    assert.equal(inbox(dir).grants[0].uses, 2);
    const used = events(dir).filter((e) => e.type === 'grant_used');
    assert.equal(used.length, 2);
    assert.equal(used[0].grant_id, 'G-001');
    assert.equal(used[0].from_item, dep);
  });

  test('a different ecosystem or category parks again', () => {
    const pip = bash(dir, 'pip install requests');
    assert.equal(decisionOf(pip), 'deny', 'other ecosystem');
    assert.deepEqual(item(dir, parkedId(pip)).similar, { category: 'p2:dependency_add', scope: { ecosystem: 'pypi' } });
    assert.equal(decisionOf(bash(dir, 'npm uninstall left-pad')), 'deny', 'other category (dependency_remove)');
  });

  test('a write grant covers its directory only', () => {
    const w = writeGuard(dir, 'lib/util/a.js');
    assert.equal(decisionOf(w), 'deny');
    const id = parkedId(w);
    assert.deepEqual(item(dir, id).similar, { category: 'off_plan', scope: { dir: 'lib/util/**' } });
    assert.match(message(decide(dir, `${id} allow-similar`)), /writes inside lib\/util\/\*\*/);
    assert.equal(decisionOf(writeGuard(dir, 'lib/util/b.js')), 'allow');
    assert.equal(decisionOf(writeGuard(dir, 'lib/util/deep/c.js')), 'allow');
    assert.equal(decisionOf(writeGuard(dir, 'lib/other/c.js')), 'deny', 'other directory');
  });

  test('a command grant covers the same head only', () => {
    const k = bash(dir, 'pkill -f node-dev-server');
    assert.equal(decisionOf(k), 'deny');
    const id = parkedId(k);
    assert.deepEqual(item(dir, id).similar, { category: 'process_kill', scope: { head: 'pkill -f' } });
    decide(dir, `${id} allow-similar`);
    assert.equal(decisionOf(bash(dir, 'pkill -f vite')), 'allow');
    assert.equal(decisionOf(bash(dir, 'pkill -9 node')), 'deny', 'other head');
  });

  test('never offered without a descriptor; allow-similar is then refused', () => {
    const w = writeGuard(dir, 'src/generated/api.js');
    assert.equal(decisionOf(w), 'deny', 'forbidden path parks');
    const id = parkedId(w);
    assert.deepEqual(item(dir, id).options, ['allow', 'deny']);
    assert.equal(item(dir, id).similar, undefined);
    assert.match(message(decide(dir, `${id} allow-similar`)), /options are allow \| deny/);
    const bare = openItem(dir, { kind: 'permission', summary: 'Bash `x y`', key: 'command:x y', options: ['allow', 'allow-similar', 'deny'] });
    assert.throws(() => answerItem(dir, bare.id, 'allow-similar', { workflowId: workflowId(dir) }), /no similar-kind descriptor/);
  });

  test('grants expire with a new workflow_id', () => {
    const state = readJson(dir, 'engineering/.ai-eos/state.json');
    write(dir, 'engineering/.ai-eos/state.json', { ...state, workflow_id: 'WF-next' });
    const r = bash(dir, 'npm install another-pkg');
    assert.equal(decisionOf(r), 'deny', 'the npm grant belonged to the previous workflow');
    assert.equal(item(dir, parkedId(r)).workflow_id, 'WF-next');
    assert.equal(decisionOf(writeGuard(dir, 'lib/util/z.js')), 'deny');
    assert.deepEqual(useFeatureGrants(dir, [{ category: 'p2:dependency_add', ecosystem: 'npm' }], { workflowId: state.workflow_id }), ['G-001'], 'still valid for its own workflow');
    // An item parked in the old workflow cannot be turned into a grant for the new one.
    const old = inbox(dir).items.find((i) => i.status === 'open' && i.similar && i.workflow_id === state.workflow_id);
    assert.ok(old);
    assert.match(message(decide(dir, `${old.id} allow-similar`)), /was parked in workflow/);
  });

  test('without a valid policy, grants change nothing (1.7.0 behaviour)', () => {
    const config = readJson(dir, 'engineering/ai-eos.config.json');
    config.autopilot.max_tasks = 13;
    write(dir, 'engineering/ai-eos.config.json', config);
    const count = inbox(dir).items.length;
    assert.equal(decisionOf(bash(dir, 'pkill -f vite')), 'ask');
    assert.equal(inbox(dir).items.length, count);
    assert.ok(fs.existsSync(path.join(dir, 'engineering/.ai-eos/inbox.json')));
  });
});
