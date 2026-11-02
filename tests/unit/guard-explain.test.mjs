// `aieos guard explain` shows the autopilot step the guard hooks apply to an ask (applyAutopilot), as a dry
// run: allow inside the envelope, the never-list, a one-shot or feature grant, or the item it would park.
// Explaining must never open an inbox item, use up a one-shot grant or count a feature-grant use.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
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

const decide = (dir, args) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args });
const bash = (dir, command) => hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command } });
const INBOX = 'engineering/.ai-eos/inbox.json';
const inboxRaw = (dir) => (fs.existsSync(path.join(dir, INBOX)) ? read(dir, INBOX) : null);
const parkedId = (r) => /parked as (D-\d+)/.exec(r.json?.hookSpecificOutput?.permissionDecisionReason || '')?.[1] || null;

/** A node-web project with a running plan and, unless `approve` is false, an approved autopilot envelope. */
function project({ approve = true } = {}) {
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
  if (approve) assert.match(decide(dir, 'approve autopilot').json?.systemMessage || '', /autopilot policy approved/);
  return dir;
}

/** Explain a command (or `--write path`) and return the parsed JSON plus the human text. */
function explain(dir, target, { write: isWrite = false } = {}) {
  const rest = isWrite ? ['--write', target] : ['--', ...target.split(' ')];
  const args = ['guard', 'explain', ...rest];
  const json = aieos(dir, ['guard', 'explain', '--json', ...rest]);
  assert.equal(json.code, 0, json.stderr);
  const text = aieos(dir, args);
  return { ...json.json, text: text.stdout };
}

describe('guard explain: autopilot step', () => {
  test('without a workspace or an approved policy the step is no_policy', () => {
    const bare = tempProject('node-web', { init: false });
    dirs.push(bare);
    const a = explain(bare, 'npm install left-pad');
    assert.equal(a.autopilot.step, 'no_policy');
    assert.equal(a.autopilot.valid, false);
    assert.match(a.text, /autopilot: off \(no AI-EOS workspace\)/);

    const unapproved = project({ approve: false });
    const b = explain(unapproved, 'npm install left-pad');
    assert.equal(b.decision, 'ask');
    assert.equal(b.autopilot.step, 'no_policy');
    assert.match(b.autopilot.reason, /not approved/);
    assert.equal(b.autopilot.decision, 'ask');
  });

  let dir;
  test('a call the guard does not ask about is not routed', () => {
    dir = project();
    const a = explain(dir, 'git status');
    assert.notEqual(a.decision, 'ask');
    assert.equal(a.autopilot.valid, true);
    assert.equal(a.autopilot.step, null);
    assert.match(a.text, /autopilot: not applied/);
  });

  test('never-list: the ask stays, matching the hook', () => {
    const a = explain(dir, 'git push origin main');
    assert.equal(a.decision, 'ask');
    assert.equal(a.autopilot.step, 'never_list');
    assert.equal(a.autopilot.category, 'git_push');
    assert.match(a.text, /autopilot: ASK stays: never-list category git_push/);
    assert.equal(decisionOf(bash(dir, 'git push origin main')), 'ask');
  });

  test('inside the envelope: allow (an allowlisted dependency and an off-plan write in allowed_paths)', () => {
    const a = explain(dir, 'npm install lodash.merge');
    assert.equal(a.decision, 'ask');
    assert.equal(a.autopilot.step, 'allow_envelope');
    assert.equal(a.autopilot.category, 'p2:dependency_add');
    assert.equal(a.autopilot.decision, 'allow');
    assert.equal(decisionOf(bash(dir, 'npm install lodash.merge')), 'allow');
    const w = explain(dir, 'src/client/extra.js', { write: true });
    assert.equal(w.decision, 'ask', w.text);
    assert.equal(w.autopilot.step, 'allow_envelope');
    assert.equal(w.autopilot.category, 'off_plan');
  });

  let parked;
  test('would park: names the item and options, and opens nothing', () => {
    assert.equal(inboxRaw(dir), null, 'no item opened so far');
    const a = explain(dir, 'npm install left-pad');
    assert.equal(a.autopilot.step, 'would_park');
    assert.equal(a.autopilot.decision, 'deny');
    assert.deepEqual(a.autopilot.would_park.options, ['allow', 'allow-similar', 'deny']);
    assert.equal(a.autopilot.would_park.kind, 'permission');
    assert.match(a.autopilot.would_park.summary, /^Bash `npm install left-pad`: /);
    assert.deepEqual(a.autopilot.would_park.similar, { category: 'p2:dependency_add', scope: { ecosystem: 'npm' } });
    assert.equal(a.autopilot.would_park.reuses, null);
    assert.match(a.text, /autopilot: would PARK \(p2:dependency_add\) as a new permission item: .* options allow \| allow-similar \| deny/);
    assert.equal(inboxRaw(dir), null, 'explain opened no inbox item');

    const forbidden = explain(dir, 'src/generated/api.js', { write: true });
    assert.equal(forbidden.autopilot.step, 'would_park');
    assert.deepEqual(forbidden.autopilot.would_park.options, ['allow', 'deny'], 'no allow-similar inside forbidden_paths');
    assert.equal(inboxRaw(dir), null);

    // The hook parks it; explaining again names the open item it would reuse.
    const r = bash(dir, 'npm install left-pad');
    assert.equal(decisionOf(r), 'deny');
    parked = parkedId(r);
    assert.ok(parked);
    const again = explain(dir, 'npm install left-pad');
    assert.equal(again.autopilot.would_park.reuses, parked);
    assert.match(again.text, new RegExp(`on the open item ${parked}`));
  });

  test('one-shot grant: shown, but not used up by explaining', () => {
    decide(dir, `${parked} allow`);
    const before = inboxRaw(dir);
    for (let i = 0; i < 2; i++) {
      const a = explain(dir, 'npm install left-pad');
      assert.equal(a.autopilot.step, 'grant_once');
      assert.equal(a.autopilot.grant, parked);
      assert.equal(a.autopilot.decision, 'allow');
    }
    assert.equal(inboxRaw(dir), before, 'inbox.json unchanged by explain');
    assert.equal(decisionOf(bash(dir, 'npm install left-pad')), 'allow', 'the hook uses it');
    assert.equal(explain(dir, 'npm install left-pad').autopilot.step, 'would_park', 'used up');
  });

  test('feature grant (allow-similar): names G-NNN, and explaining counts no use', () => {
    const r = bash(dir, 'npm install zod');
    const id = parkedId(r);
    assert.ok(id);
    decide(dir, `${id} allow-similar`);
    // The exact call still holds the one-shot grant from the same answer, which comes first.
    assert.equal(explain(dir, 'npm install zod').autopilot.step, 'grant_once');
    const before = inboxRaw(dir);
    const a = explain(dir, 'npm install chalk');
    assert.equal(a.autopilot.step, 'grant_feature');
    assert.equal(a.autopilot.grant, 'G-001');
    assert.equal(a.autopilot.category, 'p2:dependency_add');
    assert.match(a.text, /autopilot: ALLOW: feature grant G-001/);
    assert.equal(inboxRaw(dir), before, 'no use counted');
    assert.equal(readJson(dir, INBOX).grants[0].uses, 0);
    assert.equal(decisionOf(bash(dir, 'npm install chalk')), 'allow', 'the hook agrees');
    assert.equal(readJson(dir, INBOX).grants[0].uses, 1);
    assert.equal(explain(dir, 'pip install requests').autopilot.step, 'would_park', 'other ecosystem');
  });
});
