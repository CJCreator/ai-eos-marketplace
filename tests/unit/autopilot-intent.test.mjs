// Approving the autopilot envelope in the same turn as setup (1.9.1): a typed `/ai-eos:setup --approve-envelope`
// records an INTENT (protected engine file, no CLI path); `aieos autopilot propose` then approves the envelope
// it wrote when that is safe (first setup: exactly the derived defaults; re-run: not wider than the last approval).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { isWidening, maybeApproveByIntent, recordApprovalIntent, validIntent } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { aieos, cleanup, decisionOf, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const INTENT = 'engineering/.ai-eos/autopilot-intent.json';
const typedSetup = (dir, args, extra = {}) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:setup', command_args: args, session_id: 'sess-9', ...extra });
const intentOf = (dir) => (fs.existsSync(path.join(dir, INTENT)) ? readJson(dir, INTENT) : null);
const propose = (dir) => aieos(dir, ['autopilot', 'propose', '--json']);
const approvals = (dir) => readJson(dir, 'engineering/.ai-eos/approvals.json');

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}

describe('intent recording (the hook)', () => {
  test('only the typed --approve-envelope records an intent; plain /ai-eos:setup does nothing', () => {
    const dir = project();
    const plain = typedSetup(dir, '');
    assert.equal(plain.code, 0);
    assert.equal(plain.stdout.trim(), '');
    assert.equal(intentOf(dir), null);
    assert.equal(typedSetup(dir, 'some other words').stdout.trim(), '');
    assert.equal(intentOf(dir), null);
    const r = typedSetup(dir, '--approve-envelope');
    assert.equal(r.code, 0);
    assert.match(r.json.systemMessage, /envelope approval requested/);
    const i = intentOf(dir);
    assert.equal(i.session_id, 'sess-9');
    assert.equal(i.source, 'UserPromptExpansion');
    assert.equal(i.consumed_at, null);
    assert.equal(Date.parse(i.expires_at) - Date.parse(i.requested_at), 30 * 60 * 1000);
  });

  test('go, status, run and ship never match; no CLI command creates an intent', () => {
    const dir = project();
    for (const c of ['ai-eos:go', 'ai-eos:status', 'ai-eos:run', 'ai-eos:ship']) {
      hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: c, command_args: '--approve-envelope' });
    }
    assert.equal(intentOf(dir), null);
    assert.notEqual(aieos(dir, ['autopilot', 'intent']).code, 0);
    assert.notEqual(aieos(dir, ['autopilot', 'propose', '--approve-envelope']).json?.approved_by_intent, true);
    assert.equal(intentOf(dir), null);
  });

  test('the model cannot write the intent file', () => {
    const dir = project();
    const abs = path.join(dir, INTENT);
    const g = (tool, input) => hook(tool === 'Bash' ? 'guard-bash' : 'guard-write', { cwd: dir, tool_name: tool, tool_input: input });
    assert.equal(decisionOf(g('Write', { file_path: abs, content: '{}' })), 'deny');
    assert.equal(decisionOf(g('Edit', { file_path: abs, old_string: 'a', new_string: 'b' })), 'deny');
    assert.equal(decisionOf(g('Bash', { command: `echo {} > ${INTENT}` })), 'deny');
    assert.equal(decisionOf(g('Bash', { command: `node -e "require('fs').writeFileSync('${INTENT}','{}')"` })), 'deny');
    assert.equal(decisionOf(g('Bash', { command: `cp /tmp/x ${INTENT}` })), 'deny');
  });
});

describe('first setup', () => {
  test('auto-approves the derived envelope; status is valid and the record is a typed one with a snapshot', () => {
    const dir = project();
    typedSetup(dir, '--approve-envelope');
    const r = propose(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.approved_by_intent, true);
    assert.equal(r.json.approval.source, 'UserPromptExpansion');
    assert.equal(r.json.approval.session_id, 'sess-9');
    assert.equal(r.json.next, null);
    assert.equal(r.json.status.valid, true);
    const status = aieos(dir, ['autopilot', 'status', '--json']).json;
    assert.equal(status.valid, true);
    const rec = approvals(dir).approvals.at(-1);
    assert.equal(rec.type, 'autopilot');
    assert.equal(rec.source, 'UserPromptExpansion');
    assert.ok(rec.snapshot && Array.isArray(rec.snapshot.allowed_paths));
    assert.ok(intentOf(dir).consumed_at, 'the intent is consumed');
  });

  test('the text output says it was approved by the typed flag', () => {
    const dir = project();
    typedSetup(dir, '--approve-envelope');
    const r = aieos(dir, ['autopilot', 'propose']);
    assert.match(r.stdout, /Approved by your typed --approve-envelope: APR-001/);
    assert.doesNotMatch(r.stdout, /To approve it, type/);
  });

  test('one typed flag covers exactly one propose', () => {
    const dir = project();
    typedSetup(dir, '--approve-envelope');
    assert.equal(propose(dir).json.approved_by_intent, true);
    const again = propose(dir);
    assert.equal(again.json.approved_by_intent, undefined);
    assert.equal(validIntent(dir), null);
  });

  test('refused when the dependency allowlist is not empty (and the intent is consumed)', () => {
    const dir = project();
    assert.equal(propose(dir).code, 0);
    const cfg = readJson(dir, 'engineering/ai-eos.config.json');
    cfg.autopilot.p2.dependency_allowlist = ['lodash*'];
    write(dir, 'engineering/ai-eos.config.json', cfg);
    typedSetup(dir, '--approve-envelope');
    const r = propose(dir);
    assert.equal(r.json.approved_by_intent, false);
    assert.match(r.json.intent_refused, /dependency_allowlist/);
    assert.equal(r.json.next, '/ai-eos:decide approve autopilot');
    assert.equal(r.json.status.valid, false);
    assert.ok(intentOf(dir).consumed_at);
    assert.equal(approvals(dir).approvals.length, 0);
  });

  test('without an intent nothing changes: no approval, no approved_by_intent field', () => {
    const dir = project();
    const r = propose(dir);
    assert.equal(r.json.approved_by_intent, undefined);
    assert.equal(r.json.next, '/ai-eos:decide approve autopilot');
    assert.equal(r.json.status.valid, false);
  });

  test('expired and consumed intents are ignored', () => {
    const dir = project();
    typedSetup(dir, '--approve-envelope');
    const i = intentOf(dir);
    write(dir, INTENT, { ...i, expires_at: new Date(Date.now() - 1000).toISOString() });
    assert.equal(validIntent(dir), null);
    assert.equal(propose(dir).json.approved_by_intent, undefined);
    write(dir, INTENT, { ...i, consumed_at: new Date().toISOString() });
    assert.equal(propose(dir).json.approved_by_intent, undefined);
    assert.equal(approvals(dir).approvals.length, 0);
    assert.equal(maybeApproveByIntent(dir, { block: {} }), null);
  });
});

describe('re-run after an approval', () => {
  /** Approve once, then rewrite the approved snapshot so the next derive is narrower or wider than it. */
  function approvedThen(mutate) {
    const dir = project();
    typedSetup(dir, '--approve-envelope');
    assert.equal(propose(dir).json.approved_by_intent, true);
    const file = path.join(dir, 'engineering/.ai-eos/approvals.json');
    const data = readJson(dir, 'engineering/.ai-eos/approvals.json');
    mutate(data.approvals.at(-1).snapshot);
    data.approvals.at(-1).artifact_sha256 = 'f'.repeat(64); // the approved block is no longer the current one
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    // The block on disk changes so propose has something to write: drift it from the derived defaults.
    const cfg = readJson(dir, 'engineering/ai-eos.config.json');
    cfg.autopilot.max_tasks = 1;
    write(dir, 'engineering/ai-eos.config.json', cfg);
    return dir;
  }

  test('a narrowing (or equal) result is approved again', () => {
    const dir = approvedThen((snap) => { snap.max_tasks = 99; snap.max_estimate_minutes = 9999; snap.allowed_paths.push('extra/**'); });
    typedSetup(dir, '--approve-envelope');
    const r = propose(dir);
    assert.equal(r.json.approved_by_intent, true, JSON.stringify([r.json.intent_refused, r.json.written, r.stderr]));
    assert.equal(aieos(dir, ['autopilot', 'status', '--json']).json.valid, true);
    assert.equal(approvals(dir).approvals.length, 2);
  });

  test('a widening result is refused and needs the typed approval', () => {
    const dir = approvedThen((snap) => { snap.max_tasks = 3; });
    typedSetup(dir, '--approve-envelope');
    const r = propose(dir);
    assert.equal(r.json.approved_by_intent, false);
    assert.match(r.json.intent_refused, /wider.*max_tasks/);
    assert.equal(r.json.next, '/ai-eos:decide approve autopilot');
    assert.equal(r.json.status.valid, false);
  });
});

describe('isWidening', () => {
  const base = () => ({
    enabled: true, allowed_paths: ['src/**', 'test/**'], forbidden_paths: ['.github/**', 'vendor/**'],
    p2: { allow: ['dependency_add'], ecosystems: ['npm'], dependency_allowlist: ['lodash*'] },
    max_tasks: 12, max_estimate_minutes: 180, recovery: { auto_reopen: 1, auto_replan: 1 }, commit: false,
    questions: { ask: ['security', 'data_loss', 'scope_conflict'] },
  });
  const wider = (mutate) => { const n = base(); mutate(n); return isWidening(base(), n); };

  test('equal is not widening', () => assert.equal(isWidening(base(), base()), false));
  test('allowed_paths gains an entry', () => assert.equal(wider((n) => n.allowed_paths.push('lib/**')), true));
  test('forbidden_paths loses an entry', () => assert.equal(wider((n) => n.forbidden_paths.pop()), true));
  test('p2.allow gains an entry', () => assert.equal(wider((n) => n.p2.allow.push('other')), true));
  test('p2.ecosystems gains an entry', () => assert.equal(wider((n) => n.p2.ecosystems.push('pypi')), true));
  test('dependency_allowlist gains an entry', () => assert.equal(wider((n) => n.p2.dependency_allowlist.push('react*')), true));
  test('max_tasks increases', () => assert.equal(wider((n) => { n.max_tasks = 13; }), true));
  test('max_estimate_minutes increases', () => assert.equal(wider((n) => { n.max_estimate_minutes = 181; }), true));
  test('recovery budgets increase', () => {
    assert.equal(wider((n) => { n.recovery.auto_reopen = 2; }), true);
    assert.equal(wider((n) => { n.recovery.auto_replan = 2; }), true);
  });
  test('commit false to true', () => assert.equal(wider((n) => { n.commit = true; }), true));
  test('questions.ask loses an entry', () => assert.equal(wider((n) => n.questions.ask.pop()), true));
  test('enabled false to true is not widening', () => {
    const prev = { ...base(), enabled: false };
    assert.equal(isWidening(prev, base()), false);
  });
  test('narrowing is fine', () => {
    const n = base();
    n.allowed_paths.pop();
    n.forbidden_paths.push('dist/**');
    n.p2.ecosystems = [];
    n.p2.dependency_allowlist = [];
    n.max_tasks = 5;
    n.max_estimate_minutes = 60;
    n.recovery = { auto_reopen: 0, auto_replan: 0 };
    n.questions.ask.push('other');
    n.commit = false;
    assert.equal(isWidening(base(), n), false);
    assert.equal(isWidening(base(), { ...base(), commit: false }), false);
  });
  test('recordApprovalIntent writes a valid 30 minute intent', () => {
    const dir = project();
    const i = recordApprovalIntent(dir, { sessionId: 's' });
    assert.equal(validIntent(dir)?.session_id, i.session_id);
  });
});
