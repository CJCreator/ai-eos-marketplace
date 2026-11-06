// Autopilot engine (1.8.0): envelope proposal (AP-1), hash-bound approval with no CLI path (AP-2),
// plan auto-approval inside the envelope and parking outside it (AP-3), recovery budgets (AP-6), and
// unchanged 1.7.0 behaviour without a policy.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { approveAutopilot, autopilotStatus, autoReplanAllowed, evaluatePlan, LIMIT_FOR, LIMITS, NEVER_TAGS } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { autopilotHash, loadApprovals } from '../../plugins/ai-eos/scripts/lib/approvals.mjs';
import { autopilotBlockHash, canonicalJson } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { validateWith } from '../../plugins/ai-eos/scripts/lib/schema.mjs';
import { aieos, cleanup, PLUGIN, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const REQS = '# Requirements\n\n## REQ-001 — Health endpoint\n| Field | Value |\n|---|---|\n| Status | approved |\n';
const CHECK = { check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' };

function task(id, overrides = {}) {
  return {
    task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
    agent: 'backend-engineer', priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`],
    acceptance_criteria: ['It works as specified'], validation: [CHECK], expected_outputs: ['code and tests'],
    complexity: 'S', status: 'PENDING', ...overrides,
  };
}

function project({ tasks = null, config = null } = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  if (config) write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, ...config });
  write(dir, 'engineering/requirements.md', REQS);
  if (tasks) write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  return dir;
}

const cfg = (dir) => readJson(dir, 'engineering/ai-eos.config.json');
const state = (dir) => readJson(dir, 'engineering/.ai-eos/state.json');
const inboxFile = (dir) => path.join(dir, 'engineering/.ai-eos/inbox.json');
const inbox = (dir) => (fs.existsSync(inboxFile(dir)) ? readJson(dir, 'engineering/.ai-eos/inbox.json').items : []);
const editAutopilot = (dir, mutate) => {
  const c = cfg(dir);
  mutate(c.autopilot);
  write(dir, 'engineering/ai-eos.config.json', c);
};

function proposeAndApprove(dir) {
  const r = aieos(dir, ['autopilot', 'propose', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const a = approveAutopilot(dir, { source: 'UserPromptExpansion', sessionId: 'sess-1' });
  assert.equal(a.ok, true, a.reason);
  return a.record;
}

describe('AP-1: autopilot propose', () => {
  test('derives allowed/forbidden paths, limits and an evidenced summary from the fixture', () => {
    const dir = project({ config: { checks: [{ ...CHECK, mandatory: true }], max_parallel_agents: 5 } });
    const r = aieos(dir, ['autopilot', 'propose', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const ap = r.json.autopilot;
    for (const p of ['src/**', 'test/**', 'public/**']) assert.ok(ap.allowed_paths.includes(p), `allowed ${p}: ${ap.allowed_paths}`);
    assert.ok(!ap.allowed_paths.some((p) => p.startsWith('engineering') || (p.startsWith('.') && !['.gitignore', '.editorconfig'].includes(p))), ap.allowed_paths.join(','));
    for (const p of ['docs/**', '*.md']) assert.ok(ap.allowed_paths.includes(p), `allowed ${p}`);
    assert.ok(ap.forbidden_paths.includes('CLAUDE.md'));
    for (const p of ['.github/**', 'infra/**', '**/migrations/**', '**/package-lock.json', '**/vendor/**', '**/generated/**', '**/Dockerfile*']) {
      assert.ok(ap.forbidden_paths.includes(p), `forbidden ${p}`);
    }
    assert.deepEqual(ap.p2, { allow: ['dependency_add'], ecosystems: ['npm'], dependency_allowlist: [] });
    assert.equal(ap.max_tasks, 20, 'a small repository proposes 20 tasks');
    assert.equal(ap.max_estimate_minutes, 240, 'and 240 minutes');
    assert.deepEqual(ap.recovery, { auto_reopen: 1, auto_replan: 1 });
    assert.equal(ap.commit, true);
    assert.deepEqual(ap.questions.ask, ['security', 'data_loss', 'scope_conflict']);
    assert.match(ap.proposed_from, /^[0-9a-f]{64}$/);
    const summary = ap.summary.join('\n');
    assert.match(summary, /allowed_paths src\/\*\*: .*code file/);
    assert.match(summary, /p2\.dependency_add: allowed for npm \(package\.json\)/);
    assert.match(summary, /small repository \(\d+ source file/);
    assert.match(summary, /max_tasks 20, max_estimate_minutes 240 \(~4 h\)/, 'the limits are in the summary');
    assert.match(summary, /checks: 1 registered \(CHK-UNIT\)/);
    // The rest of the config is preserved and the result validates.
    const c = cfg(dir);
    assert.equal(c.max_parallel_agents, 5);
    assert.equal(c.checks[0].check_id, 'CHK-UNIT');
    assert.deepEqual(validateWith('config', c), []);
    assert.equal(r.json.status.valid, false);
    assert.equal(r.json.next, '/ai-eos:decide approve autopilot');
  });

  test('1.10 limits: small 20 tasks / 240 min, medium 30 / 360, large 45 / 480, chosen by source file count', () => {
    assert.deepEqual(LIMITS.map(({ size, max_tasks: t, max_estimate_minutes: m }) => [size, t, m]), [
      ['small', 20, 240], ['medium', 30, 360], ['large', 45, 480],
    ]);
    for (const [files, size] of [[0, 'small'], [500, 'small'], [501, 'medium'], [5000, 'medium'], [5001, 'large'], [90000, 'large']]) {
      assert.equal(LIMIT_FOR(files).size, size, `${files} files`);
    }
    // Every proposed tier validates against the config schema (max_tasks ≤ 500) and widens the old 12/18/25 and 180/270/360.
    for (const [limit, old] of [[LIMITS[0], [12, 180]], [LIMITS[1], [18, 270]], [LIMITS[2], [25, 360]]]) {
      assert.deepEqual(validateWith('config', { schema_version: 1, autopilot: { allowed_paths: ['src/**'], forbidden_paths: ['.github/**'], max_tasks: limit.max_tasks, max_estimate_minutes: limit.max_estimate_minutes } }), []);
      assert.ok(limit.max_tasks > old[0] && limit.max_estimate_minutes > old[1]);
    }
  });

  test('propose prints the limits and a task budget that fits an 8 hour plan', () => {
    const dir = project();
    const r = aieos(dir, ['autopilot', 'propose']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Limits: 20 tasks, 240 min \(small repository\); a larger plan is parked for you$/m);
    assert.match(r.stdout, /max_tasks 20, max_estimate_minutes 240 \(~4 h\): small repository/);
    const json = aieos(dir, ['autopilot', 'propose', '--json']).json;
    assert.deepEqual(json.limits, { max_tasks: 20, max_estimate_minutes: 240, size: 'small' });
  });

  test('an envelope approved with the old 12/180 limits stays valid; only a new proposal moves to the new numbers', () => {
    const dir = project();
    aieos(dir, ['autopilot', 'propose']);
    editAutopilot(dir, (ap) => { ap.max_tasks = 12; ap.max_estimate_minutes = 180; });
    approveAutopilot(dir, { source: 'UserPromptExpansion', sessionId: 's' });
    assert.equal(autopilotStatus(dir).valid, true, 'validation reads the approved block, not LIMITS');
    const v = evaluatePlan({ tasks: [task('BE-001')] }, cfg(dir), { rolling_ms: 200 * 60000 }, { root: dir });
    assert.ok(v.reasons.some((x) => /estimate 200 min exceeds max_estimate_minutes 180/.test(x)), `the approved 180 min limit still binds: ${v.reasons.join('; ')}`);
    const re = aieos(dir, ['autopilot', 'propose', '--json']).json;
    assert.equal(re.approval_voided, true, 're-proposing widens the envelope: the developer approves it again');
    assert.ok(re.changed.includes('~ max_tasks: 12 → 20') && re.changed.includes('~ max_estimate_minutes: 180 → 240'), re.changed.join('\n'));
  });

  test('is idempotent and shows a diff when the repository changes', () => {
    const dir = project();
    const first = aieos(dir, ['autopilot', 'propose', '--json']).json;
    const again = aieos(dir, ['autopilot', 'propose', '--json']).json;
    assert.equal(again.written, false);
    assert.equal(again.hash, first.hash);
    assert.deepEqual(again.changed, []);
    write(dir, 'lib/util.js', 'export const x = 1;\n');
    const third = aieos(dir, ['autopilot', 'propose']);
    assert.equal(third.code, 0);
    assert.match(third.stdout, /Changes:\n\s+\+ allowed_paths: lib\/\*\*/);
    assert.ok(cfg(dir).autopilot.allowed_paths.includes('lib/**'));
  });

  test('keeps the developer\'s dependency allowlist and enabled flag across re-proposals', () => {
    const dir = project();
    aieos(dir, ['autopilot', 'propose']);
    editAutopilot(dir, (ap) => { ap.p2.dependency_allowlist = ['lodash*']; ap.enabled = false; });
    aieos(dir, ['autopilot', 'propose']);
    assert.deepEqual(cfg(dir).autopilot.p2.dependency_allowlist, ['lodash*']);
    assert.equal(cfg(dir).autopilot.enabled, false);
  });
});

describe('AP-2: hash-bound approval of the envelope', () => {
  test('the approval binds the canonical block (without proposed_from/summary); an edit voids it', () => {
    const dir = project();
    const record = proposeAndApprove(dir);
    assert.equal(record.type, 'autopilot');
    assert.equal(record.source, 'UserPromptExpansion');
    assert.equal(record.session_id, 'sess-1');
    assert.equal(record.approver, 'AI-EOS Test');
    assert.equal(record.artifact_sha256, autopilotHash(dir));
    assert.deepEqual(validateWith('approval', loadApprovals(dir)), []);
    assert.equal(autopilotStatus(dir).valid, true);
    assert.equal(aieos(dir, ['autopilot', 'status', '--json']).json.valid, true);

    // Key order, summary and proposed_from do not matter.
    const block = cfg(dir).autopilot;
    const reordered = Object.fromEntries(Object.entries(block).reverse());
    assert.equal(autopilotBlockHash(reordered), autopilotBlockHash(block));
    editAutopilot(dir, (ap) => { ap.summary = ['edited']; ap.proposed_from = 'x'; });
    assert.equal(autopilotStatus(dir).valid, true);

    editAutopilot(dir, (ap) => { ap.max_tasks = 40; });
    const s = autopilotStatus(dir);
    assert.equal(s.valid, false);
    assert.equal(s.approved, true);
    assert.equal(s.reason, 'changed_since_approval');
    assert.match(s.message, /changed after approval APR-001/);
    const status = aieos(dir, ['autopilot', 'status']);
    assert.match(status.stdout, /autopilot ✗ \(changed\)/);

    // Re-approval of the edited block works; reverting re-validates nothing old (superseded).
    assert.equal(approveAutopilot(dir, { source: 'UserPromptExpansion' }).record.id, 'APR-002');
    assert.equal(loadApprovals(dir).approvals[0].status, 'superseded');
  });

  test('no CLI path records it, and the engine refuses self-approval', () => {
    const dir = project();
    aieos(dir, ['autopilot', 'propose']);
    for (const args of [['autopilot', 'approve'], ['approval', 'approve', 'autopilot'], ['autopilot', 'approve', '--force']]) {
      const r = aieos(dir, args);
      assert.notEqual(r.code, 0, args.join(' '));
    }
    assert.equal(loadApprovals(dir).approvals.length, 0);
    const self = approveAutopilot(dir, { source: 'autopilot' });
    assert.equal(self.ok, false);
    assert.equal(loadApprovals(dir).approvals.length, 0);
    assert.equal(loadApprovals(dir).last_attempt.type, 'autopilot');
    // Only the prompt hook may call approveAutopilot: no aieos command module references it.
    const cmdDir = path.join(PLUGIN, 'scripts', 'cmd');
    for (const f of fs.readdirSync(cmdDir)) {
      assert.ok(!fs.readFileSync(path.join(cmdDir, f), 'utf8').includes('approveAutopilot'), `${f} must not record autopilot approvals`);
    }
  });

  test('absent, disabled and invalid envelopes are reported, never valid', () => {
    const dir = project();
    assert.match(autopilotStatus(dir).reason, /No autopilot envelope/);
    assert.equal(approveAutopilot(dir, {}).ok, false);
    aieos(dir, ['autopilot', 'propose']);
    editAutopilot(dir, (ap) => { ap.enabled = false; });
    assert.equal(autopilotStatus(dir).valid, false);
    assert.equal(approveAutopilot(dir, {}).ok, false);
    editAutopilot(dir, (ap) => { ap.enabled = true; ap.max_tasks = 'many'; });
    assert.match(autopilotStatus(dir).reason, /invalid/);
  });

  test('the approval stores the approved hashed fields as its snapshot', () => {
    const dir = project();
    const record = proposeAndApprove(dir);
    const { summary, proposed_from: from, ...hashed } = cfg(dir).autopilot;
    assert.ok(summary && from);
    assert.deepEqual(record.snapshot, hashed);
    assert.deepEqual(loadApprovals(dir).approvals[0].snapshot, hashed);
    assert.equal(autopilotBlockHash(record.snapshot), record.artifact_sha256);
    assert.deepEqual(validateWith('approval', loadApprovals(dir)), []);
  });

  test('status after an edit reports changed_since_approval with a field-level diff', () => {
    const dir = project();
    proposeAndApprove(dir);
    const approvedTasks = cfg(dir).autopilot.max_tasks;
    editAutopilot(dir, (ap) => {
      ap.max_tasks = 18;
      ap.allowed_paths.push('lib/**');
      ap.forbidden_paths = ap.forbidden_paths.filter((p) => p !== 'infra/**');
      ap.p2.dependency_allowlist = ['lodash*'];
    });
    const s = autopilotStatus(dir);
    assert.equal(s.valid, false);
    assert.equal(s.reason, 'changed_since_approval');
    assert.equal(s.approval_id, 'APR-001');
    assert.match(s.approved_at, /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual([...s.changed].sort(), [
      '+ allowed_paths: lib/**',
      '+ p2.dependency_allowlist: lodash*',
      '- forbidden_paths: infra/**',
      `~ max_tasks: ${approvedTasks} → 18`,
    ].sort());
    const json = aieos(dir, ['autopilot', 'status', '--json']).json;
    assert.equal(json.reason, 'changed_since_approval');
    assert.deepEqual(json.changed, s.changed);
    assert.equal(json.approval_id, 'APR-001');
    const text = aieos(dir, ['autopilot', 'status']).stdout;
    assert.match(text, /Changed since APR-001/);
    assert.match(text, /~ max_tasks: \d+ → 18/);
    assert.match(text, /\+ allowed_paths: lib\/\*\*/);
    assert.ok(text.split('\n').some((l) => l.trim() === '→ /ai-eos:decide approve autopilot'), text);
  });

  test('an approval without a snapshot (recorded before 1.8.x) still reports the change, without a diff', () => {
    const dir = project();
    proposeAndApprove(dir);
    const file = path.join(dir, 'engineering/.ai-eos/approvals.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete data.approvals[0].snapshot;
    fs.writeFileSync(file, JSON.stringify(data));
    editAutopilot(dir, (ap) => { ap.max_tasks = 40; });
    const s = autopilotStatus(dir);
    assert.equal(s.reason, 'changed_since_approval');
    assert.deepEqual(s.changed, []);
    assert.equal(s.snapshot_missing, true);
    assert.match(aieos(dir, ['autopilot', 'status']).stdout, /predates stored snapshots/);
  });

  test('propose --dry-run shows the diff and writes nothing', () => {
    const dir = project();
    proposeAndApprove(dir);
    write(dir, 'lib/util.js', 'export const x = 1;\n');
    const before = fs.readFileSync(path.join(dir, 'engineering/ai-eos.config.json'), 'utf8');
    const approvalsBefore = fs.readFileSync(path.join(dir, 'engineering/.ai-eos/approvals.json'), 'utf8');
    const r = aieos(dir, ['autopilot', 'propose', '--dry-run', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.dry_run, true);
    assert.equal(r.json.written, false);
    assert.equal(r.json.approval_voided, true);
    assert.equal(r.json.voided_approval, 'APR-001');
    assert.ok(r.json.changed.includes('+ allowed_paths: lib/**'), r.json.changed.join('\n'));
    assert.equal(r.json.next, '/ai-eos:decide approve autopilot');
    assert.equal(fs.readFileSync(path.join(dir, 'engineering/ai-eos.config.json'), 'utf8'), before);
    assert.equal(fs.readFileSync(path.join(dir, 'engineering/.ai-eos/approvals.json'), 'utf8'), approvalsBefore);
    assert.equal(autopilotStatus(dir).valid, true);
    const text = aieos(dir, ['autopilot', 'propose', '--dry-run']).stdout;
    assert.match(text, /Writing this would void the autopilot approval APR-001/);
    assert.match(text, /nothing written/);
    assert.equal(fs.readFileSync(path.join(dir, 'engineering/ai-eos.config.json'), 'utf8'), before);
  });

  test('a propose that changes hashed fields voids the approval and says so prominently', () => {
    const dir = project();
    proposeAndApprove(dir);
    write(dir, 'lib/util.js', 'export const x = 1;\n');
    const r = aieos(dir, ['autopilot', 'propose', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.approval_voided, true);
    assert.equal(r.json.voided_approval, 'APR-001');
    assert.equal(r.json.written, true);
    assert.ok(r.json.changed.includes('+ allowed_paths: lib/**'), r.json.changed.join('\n'));
    assert.equal(r.json.status.reason, 'changed_since_approval');
    assert.deepEqual(r.json.status.changed, r.json.changed);
    assert.equal(autopilotStatus(dir).valid, false);
    // Text: the next propose no longer voids anything (already void), so check the text on a fresh one.
    const dir2 = project();
    proposeAndApprove(dir2);
    write(dir2, 'lib/util.js', 'export const x = 1;\n');
    const text = aieos(dir2, ['autopilot', 'propose']).stdout;
    assert.match(text, /This voids the autopilot approval APR-001\./);
    assert.match(text, /Changes:\n.*\+ allowed_paths: lib\/\*\*/);
    assert.match(text, /Approve again with \/ai-eos:decide approve autopilot/);
  });

  test('a propose that changes nothing hashed keeps the approval valid', () => {
    const dir = project();
    proposeAndApprove(dir);
    editAutopilot(dir, (ap) => { ap.summary = ['stale summary']; });
    const r = aieos(dir, ['autopilot', 'propose', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.written, true);
    assert.equal(r.json.hash_changed, false);
    assert.equal(r.json.approval_voided, false);
    assert.deepEqual(r.json.changed, []);
    assert.equal(r.json.status.valid, true);
    assert.equal(r.json.next, null);
    assert.equal(autopilotStatus(dir).valid, true);
    assert.doesNotMatch(aieos(dir, ['autopilot', 'propose']).stdout, /voids/);
  });

  test('exports the never-list for the guards', () => {
    for (const t of ['governance', 'git_push', 'git_history', 'deploy', 'release_approval', 'risk_acceptance', 'unblock', 'unresolvable']) {
      assert.ok(NEVER_TAGS.includes(t), t);
    }
  });
});

describe('AP-3: plan auto-approval', () => {
  test('a plan inside the envelope is approved with source autopilot and moves to READY', () => {
    const dir = project({ tasks: [task('BE-001'), task('BE-002', { files_owned: ['test/api*.test.js'] })] });
    const policy = proposeAndApprove(dir);
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'test']);
    const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.autopilot.inside, true, r.json.autopilot.reasons.join('\n'));
    assert.match(r.json.next, /^READY: auto-approved by autopilot/);
    assert.equal(state(dir).state, 'READY');
    const plan = loadApprovals(dir).approvals.find((a) => a.type === 'plan');
    assert.equal(plan.source, 'autopilot');
    assert.equal(plan.approver, 'autopilot');
    assert.equal(plan.policy_id, policy.id);
    assert.deepEqual(validateWith('approval', loadApprovals(dir)), []);
    const approval = aieos(dir, ['approval', 'status', 'plan', '--json']).json;
    assert.equal(approval.statuses[0].valid, true);
    assert.equal(inbox(dir).length, 0);
    // The auto-approval is hash-bound like a human one: editing the plan voids it.
    const tasks = readJson(dir, 'engineering/.ai-eos/tasks.json');
    tasks.tasks[0].title = 'Task BE-001 changed';
    write(dir, 'engineering/.ai-eos/tasks.json', tasks);
    assert.equal(aieos(dir, ['approval', 'status', 'plan', '--json']).json.statuses[0].valid, false);
  });

  test('a plan outside the envelope is parked as a plan item with reasons', () => {
    const dir = project({
      tasks: [
        task('BE-001', { files_owned: ['infra/deploy.js'] }),
        task('BE-002', { files_owned: ['package.json'] }),
        task('BE-003', { files_owned: ['notes/x.md'] }),
        task('BE-004', { files_owned: ['src/auth/**'] }),
      ],
    });
    proposeAndApprove(dir);
    editAutopilot(dir, (ap) => { ap.max_tasks = 3; ap.p2.ecosystems = []; });
    approveAutopilot(dir, { source: 'UserPromptExpansion' });
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'test']);
    const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const reasons = r.json.autopilot.reasons.join('\n');
    assert.equal(r.json.autopilot.inside, false);
    for (const want of ['4 tasks exceed max_tasks 3', 'infra/deploy.js, which overlaps forbidden_paths infra/**', 'ecosystem npm is not in p2.ecosystems', 'notes/x.md, outside allowed_paths', 'P2 kind "authentication']) {
      assert.ok(reasons.includes(want), `missing "${want}" in\n${reasons}`);
    }
    assert.equal(state(dir).state, 'AWAITING_APPROVAL');
    assert.ok(!loadApprovals(dir).approvals.some((a) => a.type === 'plan'));
    const items = inbox(dir);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'plan');
    assert.equal(items[0].id, r.json.autopilot.parked);
    assert.deepEqual(items[0].detail.reasons, r.json.autopilot.reasons);
    assert.match(r.json.next, /parked as D-001/);
    // Re-submitting the same plan does not open a second item.
    aieos(dir, ['plan', 'check', '--submit', '--json']);
    assert.equal(inbox(dir).length, 1);
  });

  test('evaluatePlan: estimate limit, governance files and open blocking questions', () => {
    const dir = project();
    aieos(dir, ['autopilot', 'propose']);
    const config = cfg(dir);
    const plan = { tasks: [task('BE-001', { files_deleted: ['public/app.js'] }), task('BE-002', { files_owned: ['engineering/ai-eos.config.json'] })] };
    const v = evaluatePlan(plan, config, { rolling_ms: 300 * 60000 }, { root: dir });
    assert.equal(v.inside, false);
    assert.ok(v.reasons.some((x) => /estimate 300 min exceeds max_estimate_minutes 240/.test(x)), v.reasons.join('\n'));
    assert.ok(v.reasons.some((x) => /governance/.test(x)), v.reasons.join('\n'));
    assert.ok(v.reasons.includes('BE-001 deletes public/app.js, which it does not own'), v.reasons.join('\n'));
    // 1.11.0: an open question no longer makes a plan outside the envelope (it parks its requirement's tasks instead).
    write(dir, 'engineering/.ai-eos/inbox.json', { items: [{ id: 'D-001', kind: 'question', category: 'security', summary: 'Who may delete tasks?', status: 'open', options: [], blocks: [] }] });
    const q = evaluatePlan({ tasks: [task('BE-001')] }, config, { rolling_ms: 60000 }, { root: dir });
    assert.equal(q.inside, true);
    assert.deepEqual(q.reasons, []);
    const none = evaluatePlan({ tasks: [task('BE-001')] }, config.autopilot, null);
    assert.equal(none.inside, true);
    assert.deepEqual(none.reasons, []);
    assert.deepEqual(none.plan_reasons, []);
    assert.deepEqual(none.task_reasons, {});
  });

  test('no policy ⇒ 1.7.0 behaviour exactly (absent or unapproved envelope)', () => {
    for (const withBlock of [false, true]) {
      const dir = project({ tasks: [task('BE-001')] });
      if (withBlock) aieos(dir, ['autopilot', 'propose']);
      aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'test']);
      const r = aieos(dir, ['plan', 'check', '--submit', '--json']);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.next, 'AWAITING_APPROVAL: the developer must type /ai-eos:decide approve plan');
      assert.equal(r.json.autopilot, undefined);
      assert.equal(state(dir).state, 'AWAITING_APPROVAL');
      assert.equal(loadApprovals(dir).approvals.length, 0);
      assert.equal(fs.existsSync(inboxFile(dir)), false);
    }
  });
});

describe('AP-6: recovery budgets', () => {
  const FAIL = { check_id: 'CHK-FAIL', name: 'always failing', command: 'node -e "process.exit(1)"', category: 'unit', mandatory: false };

  function failingProject({ autopilot }) {
    const dir = project({ tasks: [task('BE-001', { validation: [{ ...FAIL, mandatory: undefined }].map(({ mandatory, ...v }) => v) })], config: { max_recovery_attempts: 1, checks: [FAIL] } });
    if (autopilot) proposeAndApprove(dir);
    aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'test']);
    return dir;
  }
  let n = 0;
  const touch = (dir) => write(dir, 'src/server/store.js', `// change ${++n}\n`);
  const recovery = (dir) => readJson(dir, 'engineering/.ai-eos/recovery.json');
  const attempt = (dir, rec) => { touch(dir); return aieos(dir, ['recovery', 'attempt', rec, '--json']); };
  const failAndOpen = (dir) => {
    assert.equal(aieos(dir, ['check', 'run', 'CHK-FAIL', '--json']).json.evidence.verdict, 'FAIL');
    const o = aieos(dir, ['recovery', 'open', '--check', 'CHK-FAIL', '--category', 'test', '--json']);
    assert.equal(o.code, 0, o.stderr);
    return o.json.item.id;
  };
  const toVerifying = (dir) => {
    for (const s of ['IN_PROGRESS', 'INTEGRATING', 'VERIFYING']) assert.equal(aieos(dir, ['state', 'set', s, '--reason', 'test']).code, 0, s);
  };

  test('auto reopen, then auto re-plan, then BLOCKED and parked', () => {
    const dir = failingProject({ autopilot: true });
    assert.equal(aieos(dir, ['plan', 'check', '--submit', '--json']).json.autopilot.inside, true);
    toVerifying(dir);
    const rec1 = failAndOpen(dir);

    // Attempt limit 1 reached: autopilot reopens once (strongest model), recorded as autopilot.
    let r = attempt(dir, rec1);
    assert.equal(r.json.recovery.status, 'OPEN');
    assert.equal(r.json.recovery.auto_reopens, 1);
    assert.equal(r.json.recovery.max_attempts, 2);
    assert.equal(r.json.recovery.model_floor, 'opus');
    assert.equal(r.json.recovery.notes.at(-1).reopened_by, 'autopilot');

    // Reopen budget spent: awaiting re-plan; the workflow is not BLOCKED and nothing is parked yet.
    r = attempt(dir, rec1);
    assert.equal(r.json.recovery.status, 'BLOCKED');
    assert.deepEqual(recovery(dir).items[0].awaiting_replan, ['BE-001']);
    assert.notEqual(state(dir).state, 'BLOCKED');
    assert.equal(inbox(dir).length, 0);
    assert.deepEqual(autoReplanAllowed(dir, 'BE-001'), { allowed: true, used: 0, budget: 1, reason: 'BE-001 may be re-planned (0/1 used)' });

    // The orchestrator re-plans the task once; the plan goes back through the envelope.
    const rp = aieos(dir, ['autopilot', 'replan', 'BE-001', '--reason', 'split the failing task', '--json']);
    assert.equal(rp.code, 0, rp.stdout + rp.stderr);
    assert.equal(recovery(dir).items[0].status, 'REPLANNED');
    assert.equal(recovery(dir).replans[0].actor, 'autopilot');
    assert.equal(state(dir).state, 'AWAITING_APPROVAL');
    assert.equal(autoReplanAllowed(dir, 'BE-001').allowed, false);
    assert.match(aieos(dir, ['plan', 'check', '--submit', '--json']).json.next, /^READY: auto-approved/);

    // The next failure gets its own reopen budget, then is BLOCKED and parked: re-plan budget spent.
    toVerifying(dir);
    const rec2 = failAndOpen(dir);
    assert.notEqual(rec2, rec1);
    assert.equal(attempt(dir, rec2).json.recovery.status, 'OPEN');
    r = attempt(dir, rec2);
    assert.equal(r.json.recovery.status, 'BLOCKED');
    assert.equal(state(dir).state, 'BLOCKED');
    const items = inbox(dir);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'recovery');
    assert.deepEqual(items[0].blocks, ['BE-001']);
    assert.equal(recovery(dir).items[1].parked, items[0].id);
    const refused = aieos(dir, ['autopilot', 'replan', 'BE-001', '--reason', 'try once more', '--json']);
    assert.equal(refused.code, 1);
    assert.match(refused.json.reason, /used its auto re-plan budget \(1\/1\)/);
  });

  test('without a policy the attempt limit blocks exactly as in 1.7.0', () => {
    const dir = failingProject({ autopilot: false });
    write(dir, 'engineering/ai-eos.config.json', { ...cfg(dir), require_plan_approval: false });
    aieos(dir, ['plan', 'check', '--submit']);
    toVerifying(dir);
    const rec = failAndOpen(dir);
    const r = attempt(dir, rec);
    assert.equal(r.json.recovery.status, 'BLOCKED');
    assert.equal(r.json.recovery.auto_reopens, undefined);
    assert.equal(state(dir).state, 'BLOCKED');
    assert.equal(fs.existsSync(inboxFile(dir)), false);
    assert.equal(autoReplanAllowed(dir, 'BE-001').allowed, false);
    assert.equal(aieos(dir, ['autopilot', 'replan', 'BE-001', '--reason', 'no policy here']).code, 1);
  });

  test('canonicalJson sorts keys at every level', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});
