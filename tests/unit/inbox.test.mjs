// Decision inbox and guard asks under the autopilot policy (1.8.0): AP-4 (asks inside the envelope are
// allowed, never-list asks unchanged, others park and deny), AP-5 (/ai-eos:decide D-NNN releases parked work;
// the scheduler keeps unblocked tasks running), the /ai-eos:decide grammar and the retired 1.7.0 verbs (H-2),
// inbox.json as an engine record, and exactly 1.7.0 behaviour without a policy.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { answerItem, consumeGrant, openItem, openItems, parkedTasks } from '../../plugins/ai-eos/scripts/lib/inbox.mjs';
import { evaluatePlan } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { selectDispatchable } from '../../plugins/ai-eos/scripts/lib/schedule.mjs';
import { evaluateCommand } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { AIEOS, aieos, cleanup, decisionOf, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const REQS = '\n## REQ-001 — Health endpoint\n\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const CHECK = { check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' };
const task = (id, agent, extra) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.', agent, priority: 'high',
  depends_on: [], acceptance_criteria: ['It works as specified'], validation: [CHECK], expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...extra,
});
const BE = { agent_type: 'ai-eos:backend-engineer', agent_id: 'be-1' };
const ENVELOPE = {
  enabled: true,
  allowed_paths: ['src/**', 'test/**'],
  forbidden_paths: ['**/generated/**', '.github/**'],
  p2: { allow: ['dependency_add'], ecosystems: ['npm'], dependency_allowlist: ['lodash*'] },
  max_tasks: 12, max_estimate_minutes: 180,
};

/** A node-web project with a running two-task plan (no approval requirement), optionally with an envelope. */
function project({ envelope = ENVELOPE } = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', read(dir, 'engineering/requirements.md') + REQS);
  const config = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...config, require_plan_approval: false, ...(envelope ? { autopilot: envelope } : {}) });
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [
    task('BE-001', 'backend-engineer', { files_owned: ['src/server/**', 'test/api*.test.js'] }),
    task('FE-001', 'frontend-engineer', { files_owned: ['src/frontend/**', 'test/render*.test.js'] }),
  ] });
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
  const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return dir;
}

const typed = (dir, command, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: command, command_args: args });
const decide = (dir, args) => typed(dir, 'ai-eos:decide', args);
const message = (r) => r.json?.systemMessage || '';
const bash = (dir, command, actor = {}) => hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command }, ...actor });
const writeGuard = (dir, rel, actor = {}) => hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, rel), content: '' }, ...actor });
const reason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';
const items = (dir) => (fs.existsSync(path.join(dir, 'engineering/.ai-eos/inbox.json')) ? readJson(dir, 'engineering/.ai-eos/inbox.json').items : []);

describe('AP-4: guard asks under a valid autopilot policy', () => {
  const dir = project();

  test('the envelope is approved only by the typed /ai-eos:decide approve autopilot', () => {
    const r = decide(dir, 'approve autopilot');
    assert.match(message(r), /✅ AI-EOS autopilot policy approved/);
    assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').state, 'READY');
  });

  test('asks inside the envelope are allowed', () => {
    assert.equal(decisionOf(writeGuard(dir, 'src/shared/util.js')), 'allow', 'off-plan inside allowed_paths');
    assert.equal(decisionOf(bash(dir, 'rm src/server/store.js')), 'allow', 'removal of a file a task owns');
    assert.equal(decisionOf(bash(dir, 'npm install lodash.merge')), 'allow', 'dependency on the allowlist');
    assert.deepEqual(items(dir), [], 'nothing parked');
  });

  test('never-list asks keep their 1.7.0 behaviour', () => {
    assert.equal(decisionOf(bash(dir, 'git push origin feature')), 'ask');
    assert.equal(decisionOf(bash(dir, 'git rebase main')), 'ask');
    assert.equal(decisionOf(writeGuard(dir, 'engineering/ai-eos.config.json')), 'ask', 'governance');
    assert.deepEqual(items(dir), []);
  });

  test('other asks park: denied with "parked as D-NNN", one inbox item per exact command', () => {
    const r = bash(dir, 'npm install left-pad');
    assert.equal(decisionOf(r), 'deny');
    assert.match(reason(r), /parked as D-001: P2 dependency change/);
    assert.equal(decisionOf(bash(dir, 'npm install left-pad')), 'deny');
    assert.equal(items(dir).length, 1, 'the same command reuses its item');
    const w = writeGuard(dir, 'src/generated/api.js');
    assert.equal(decisionOf(w), 'deny', 'off-plan into forbidden_paths');
    assert.match(reason(w), /parked as D-002/);
    const it = items(dir)[0];
    assert.equal(it.kind, 'permission');
    assert.deepEqual(it.options, ['allow', 'allow-similar', 'deny'], 'a dependency ask offers allow-similar');
    assert.deepEqual(it.similar, { category: 'p2:dependency_add', scope: { ecosystem: 'npm' } });
    assert.deepEqual(items(dir)[1].options, ['allow', 'deny'], 'a path in forbidden_paths: no allow-similar');
    assert.equal(it.status, 'open');
    assert.ok(it.created_at && Array.isArray(it.blocks));
  });

  test('a subagent parks too, and its item blocks its task', () => {
    assert.equal(aieos(dir, ['lock', 'acquire', 'BE-001']).code, 0);
    assert.equal(decisionOf(bash(dir, `node "${AIEOS}" claim BE-001`, BE)), 'allow');
    const r = bash(dir, 'pkill -f node-dev-server', BE);
    assert.equal(decisionOf(r), 'deny');
    assert.match(reason(r), /parked as D-003: .*report `blocked` with D-003/);
    assert.deepEqual(items(dir).find((i) => i.id === 'D-003').blocks, ['BE-001']);
    assert.equal(aieos(dir, ['lock', 'release', 'BE-001']).code, 0);
  });

  test('asks and parks are logged to prompts.jsonl with their category', () => {
    const lines = read(dir, 'engineering/.ai-eos/prompts.jsonl').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.source === 'guard');
    assert.ok(lines.some((e) => e.decision === 'park' && e.tag === 'p2:dependency_add' && e.command === 'npm install left-pad'));
    assert.ok(lines.some((e) => e.decision === 'ask' && e.tag === 'git_push'));
  });

  test('AP-5: /ai-eos:decide D-NNN allow grants the exact command once', () => {
    const r = decide(dir, 'D-001 allow D-002 deny');
    assert.match(message(r), /D-001 answered "allow"/);
    assert.match(message(r), /D-002 answered "deny"/);
    assert.equal(decisionOf(bash(dir, 'npm install left-pad')), 'allow', 'one-shot grant');
    const again = bash(dir, 'npm install left-pad');
    assert.equal(decisionOf(again), 'deny', 'the grant is used up');
    assert.match(reason(again), /parked as D-004/);
    assert.equal(decisionOf(writeGuard(dir, 'src/generated/api.js')), 'deny', 'a denied item grants nothing');
    assert.match(message(decide(dir, 'D-001 allow')), /already answered/);
    assert.match(message(decide(dir, 'D-999 allow')), /no such inbox item/);
    assert.match(message(decide(dir, 'D-004 maybe')), /options are allow \| allow-similar \| deny/);
  });

  test('AP-5: the scheduler skips tasks blocked by open items and keeps the others running', () => {
    const before = aieos(dir, ['tasks', 'ready', '--json']).json;
    assert.deepEqual(before.parked, [{ task_id: 'BE-001', items: ['D-003'] }]);
    assert.ok(before.dispatchable.includes('FE-001') && !before.dispatchable.includes('BE-001'));
    decide(dir, 'D-003 allow');
    const after2 = aieos(dir, ['tasks', 'ready', '--json']).json;
    assert.deepEqual(after2.parked, []);
    assert.ok(after2.dispatchable.includes('BE-001'));
  });

  test('aieos inbox lists; there is no CLI path to answer', () => {
    const r = aieos(dir, ['inbox', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.json.items.every((i) => i.status === 'open'));
    assert.ok(r.json.items.some((i) => i.id === 'D-004'));
    assert.match(aieos(dir, ['inbox']).stdout, /D-004 \[permission\]/);
    assert.equal(aieos(dir, ['inbox', 'answer', 'D-004', 'allow']).code, 2);
  });

  test('inbox.json is an engine record: no tool may write it', () => {
    assert.equal(decisionOf(writeGuard(dir, 'engineering/.ai-eos/inbox.json')), 'deny');
    assert.equal(decisionOf(bash(dir, 'echo {} > engineering/.ai-eos/inbox.json')), 'deny');
    assert.equal(decisionOf(bash(dir, 'node -e "require(\'fs\').writeFileSync(\'engineering/.ai-eos/inbox.json\',\'{}\')"')), 'deny');
    assert.equal(decisionOf(writeGuard(dir, 'engineering/.ai-eos/inbox.json', BE)), 'deny');
  });

  test('editing the envelope voids the policy: asks are back to 1.7.0', () => {
    const config = readJson(dir, 'engineering/ai-eos.config.json');
    config.autopilot.allowed_paths = ['src/**', 'test/**', 'lib/**'];
    write(dir, 'engineering/ai-eos.config.json', config);
    const count = items(dir).length;
    assert.equal(decisionOf(bash(dir, 'npm install express-x')), 'ask');
    assert.equal(decisionOf(writeGuard(dir, 'src/shared/other.js')), 'ask');
    assert.equal(items(dir).length, count);
  });
});

describe('without an autopilot policy (1.7.0 behaviour)', () => {
  for (const [name, envelope] of [['absent', null], ['disabled', { ...ENVELOPE, enabled: false }], ['not approved', ENVELOPE]]) {
    test(`envelope ${name}: asks stay asks and nothing is parked`, () => {
      const dir = project({ envelope });
      assert.equal(decisionOf(writeGuard(dir, 'src/shared/util.js')), 'ask');
      assert.equal(decisionOf(bash(dir, 'rm src/server/store.js')), 'ask');
      assert.equal(decisionOf(bash(dir, 'npm install lodash.merge')), 'ask');
      assert.equal(decisionOf(bash(dir, 'npm install left-pad')), 'ask');
      assert.equal(decisionOf(bash(dir, 'git push origin x')), 'ask');
      assert.deepEqual(items(dir), []);
    });
  }
});

describe('/ai-eos:decide answers and verbs', () => {
  test('plan item: approve records the plan approval like approve plan', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    write(dir, 'engineering/requirements.md', read(dir, 'engineering/requirements.md') + REQS);
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [task('BE-001', 'backend-engineer', { files_owned: ['src/server/**'] })] });
    aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'x']);
    assert.equal(aieos(dir, ['plan', 'check', '--submit', '--json']).code, 0);
    const state = readJson(dir, 'engineering/.ai-eos/state.json').state;
    assert.equal(state, 'AWAITING_APPROVAL');
    const existing = openItems(dir).find((i) => i.kind === 'plan');
    const item = existing || openItem(dir, { kind: 'plan', summary: 'Plan PLAN-001 is outside the envelope', blocks: ['BE-001'] });
    const r = decide(dir, `${item.id} approve`);
    assert.match(message(r), new RegExp(`${item.id} answered "approve".*plan approved: APR-`));
    assert.equal(readJson(dir, 'engineering/.ai-eos/state.json').state, 'READY');
    assert.equal(readJson(dir, 'engineering/.ai-eos/approvals.json').approvals.at(-1).source, 'UserPromptExpansion');
  });

  test('question item: the free-text answer is recorded in requirements.md', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    const q = openItem(dir, { kind: 'question', summary: 'Which port should the health endpoint use?', detail: { question: 'Which port should the health endpoint use?' } });
    const r = decide(dir, `${q.id} use port 8080 everywhere`);
    assert.match(message(r), /answered "use port 8080 everywhere".*requirements\.md/);
    const text = read(dir, 'engineering/requirements.md');
    assert.match(text, /## Decisions/);
    assert.match(text, /Which port should the health endpoint use\?.*\*\*use port 8080 everywhere\*\*/);
    assert.equal(items(dir)[0].answer.option, 'use port 8080 everywhere');
  });

  test('decide verbs reuse the existing actions; the retired typed verbs record nothing and print the replacement (H-2)', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    assert.match(message(decide(dir, 'unblock PLANNING not blocked yet')), /refused: the workflow is/);
    assert.match(message(decide(dir, 'accept F-001 no such finding exists')), /refused|Unknown/i);
    assert.match(message(decide(dir, 'reopen REC-1')), /Usage: \/ai-eos:decide reopen/);
    assert.match(message(decide(dir, 'approve plan')), /plan approval refused/);
    const before = fs.readFileSync(path.join(dir, 'engineering/.ai-eos/state.json'), 'utf8');
    const retired = [
      ['ai-eos:plan', 'approve', '/ai-eos:decide approve plan'],
      ['ai-eos:release', 'approve', '/ai-eos:decide approve release'],
      ['ai-eos:verify', 'reopen REC-001 flaky runner, retry', '/ai-eos:decide reopen REC-001 flaky runner, retry'],
      ['ai-eos:verify', 'unblock RECOVERING looked at it', '/ai-eos:decide unblock RECOVERING looked at it'],
      ['ai-eos:review', 'accept F-001 known and accepted', '/ai-eos:decide accept F-001 known and accepted'],
    ];
    for (const [command, args, replacement] of retired) {
      const text = message(typed(dir, command, args));
      assert.match(text, /retired in AI-EOS 1\.9\.0 and recorded nothing/, `${command} ${args}`);
      assert.equal(text.split('\n').at(-1), replacement, `${command} ${args}: the exact replacement line`);
    }
    assert.equal(fs.readFileSync(path.join(dir, 'engineering/.ai-eos/state.json'), 'utf8'), before, 'nothing recorded');
    assert.deepEqual(readJson(dir, 'engineering/.ai-eos/approvals.json').approvals, [], 'no approval');
    assert.equal(typed(dir, 'ai-eos:plan', 'check').stdout, '', 'other verbs of the old commands stay untouched'); 
    assert.match(message(decide(dir, 'approve autopilot')), /autopilot approval refused/);
    assert.match(message(decide(dir, 'approve everything')), /Usage: \/ai-eos:decide approve autopilot\|plan\|release/);
    assert.match(message(decide(dir, 'frobnicate')), /Usage: \/ai-eos:decide D-NNN/);
    assert.equal(decide(dir, '').stdout, '', 'bare /ai-eos:decide: nothing performed');
    assert.equal(hook('prompt-expansion', { cwd: dir, expansion_type: 'mcp_prompt', command_name: 'ai-eos:decide', command_args: 'approve plan' }).stdout, '');
  });
});

describe('aieos inbox park (orchestrator parks a blocking question)', () => {
  test('parks a categorized question that blocks plan auto-approval; subagents may not; no CLI answer', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    const r = aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'security', '--summary', 'Store tokens in cookies or headers?', '--options', 'cookies,headers', '--recommended', 'headers', '--blocks', 'BE-001', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.item.id, 'D-001');
    assert.equal(r.json.item.kind, 'question');
    assert.equal(r.json.item.category, 'security');
    assert.deepEqual(r.json.item.options, ['cookies', 'headers']);
    assert.equal(r.json.item.recommended, 'headers');
    assert.deepEqual(r.json.item.blocks, ['BE-001']);
    assert.equal(aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'security', '--summary', 'Store tokens in cookies or headers?', '--json']).json.item.reused, true);
    assert.equal(aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'style', '--summary', 'Tabs or spaces here?']).code, 2, 'unknown category');
    assert.equal(aieos(dir, ['inbox', 'park', '--kind', 'permission', '--category', 'security', '--summary', 'allow everything']).code, 2, 'only questions');
    assert.equal(aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'security', '--summary', 'x']).code, 2, 'summary required');
    assert.equal(aieos(dir, ['inbox', 'answer', 'D-001', 'headers']).code, 2, 'no CLI answer');
    const park = `node "${AIEOS}" inbox park --kind question --category data_loss --summary "Drop the legacy table?"`;
    assert.equal(decisionOf(bash(dir, park)), 'allow', 'orchestrator: auto-allowed');
    assert.equal(decisionOf(bash(dir, park, BE)), 'deny', 'subagents report questions instead');
    assert.equal(decisionOf(bash(dir, `node "${AIEOS}" inbox --json`, BE)), 'allow', 'listing is read-only');
    assert.match(message(decide(dir, 'D-001 headers')), /D-001 answered "headers".*requirements\.md/);
    assert.match(read(dir, 'engineering/requirements.md'), /Store tokens in cookies or headers\?.*\*\*headers\*\*/);
  });
});

describe('waiver category', () => {
  test('inbox park accepts category waiver and autopilot always holds the plan for it, whatever questions.ask lists', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    const r = aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'waiver', '--summary', 'typecheck does not apply: plain JavaScript', '--options', 'waive,keep', '--recommended', 'waive', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.item.category, 'waiver');
    assert.match(aieos(dir, ['inbox', 'park', '--kind', 'question', '--category', 'style', '--summary', 'x']).stderr, /security, data_loss, scope_conflict, waiver/);
    const plan = { tasks: [{ task_id: 'BE-001', depends_on: [], files_owned: ['src/**'], files_deleted: [] }] };
    const policy = { questions: { ask: [] }, allowed_paths: ['src/**'], forbidden_paths: [], max_tasks: 20, max_estimate_minutes: 240 };
    const v = evaluatePlan(plan, policy, null, { root: dir });
    assert.ok(v.reasons.some((x) => /open blocking question D-001 \(waiver\)/.test(x)), v.reasons.join('\n'));
  });
});

describe('inbox library', () => {
  test('dedupe by key, one-shot grants, parked tasks and the scheduler', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    const a = openItem(dir, { kind: 'permission', summary: 'Bash `x`', key: 'command:x', blocks: ['T-1'] });
    const b = openItem(dir, { kind: 'permission', summary: 'Bash `x`', key: 'command:x', blocks: ['T-2'] });
    assert.equal(a.id, 'D-001');
    assert.equal(b.id, 'D-001');
    assert.equal(b.reused, true);
    assert.deepEqual(parkedTasks(dir), { 'T-1': ['D-001'], 'T-2': ['D-001'] });
    assert.equal(consumeGrant(dir, 'command:x'), null, 'no grant before an answer');
    assert.throws(() => answerItem(dir, 'D-001', 'perhaps'), /options are allow \| deny/);
    answerItem(dir, 'D-001', 'allow', { by: 'dev' });
    assert.deepEqual(parkedTasks(dir), {});
    assert.equal(consumeGrant(dir, 'command:x'), 'D-001');
    assert.equal(consumeGrant(dir, 'command:x'), null);
    const plan = { tasks: [{ task_id: 'A', depends_on: [], files_owned: ['a/**'] }, { task_id: 'B', depends_on: [], files_owned: ['b/**'] }] };
    const sel = selectDispatchable({ plan, state: { tasks: {} }, locks: { locks: [] }, config: { max_parallel_agents: 4 }, parked: { A: ['D-009'] } });
    assert.deepEqual(sel.dispatchable, ['B']);
    assert.deepEqual(sel.parked, [{ task_id: 'A', items: ['D-009'] }]);
    assert.deepEqual(selectDispatchable({ plan, state: { tasks: {} }, locks: { locks: [] }, config: { max_parallel_agents: 4 } }).parked, []);
  });

  test('every ask carries a category; tags keep the 1.7.0 coarse classes', () => {
    const ctx = { actor: { kind: 'main' }, config: {}, autoAllow: true };
    const r = (cmd) => evaluateCommand(cmd, ctx);
    assert.deepEqual(r('git push origin x').categories, ['git_push']);
    assert.deepEqual(r('git push origin x').tags, ['other']);
    assert.deepEqual(r('git rebase main').categories, ['git_history']);
    assert.deepEqual(r('npm install zod@3').concerns[0].packages, ['zod']);
    assert.deepEqual(r('npm install zod@3').categories, ['p2:dependency_add']);
    assert.deepEqual(r('npm uninstall zod').categories, ['p2:dependency_remove']);
    assert.deepEqual(r('rm lib/a.js').concerns[0].paths, ['lib/a.js']);
    assert.deepEqual(r('echo x > "$X/y"').categories, ['unresolvable']);
    assert.deepEqual(r('chmod -R 777 src').categories, ['permissions']);
  });
});
