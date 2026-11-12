// Approving the autopilot envelope in the same turn as setup (1.9.1): a typed `/ai-eos:setup --approve-envelope`
// records an INTENT (protected engine file, no CLI path); `aieos autopilot propose` then approves the envelope
// it wrote when that is safe (first setup: exactly the derived defaults; re-run: not wider than the last approval).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { approveAutopilot, approveShownEnvelope, isWidening, maybeApproveByIntent, recordApprovalIntent, validIntent } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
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

const typedGo = (dir, args = 'add a feature', extra = {}) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:go', command_args: args, session_id: 'sess-9', ...extra });
const typedDecide = (dir, args, extra = {}) => hook('prompt-expansion', { cwd: dir, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'ai-eos:decide', command_args: args, session_id: 'sess-9', ...extra });
/** setup --approve-envelope, then propose (prints the envelope, stores its hash). */
function proposed(dir) {
  typedSetup(dir, '--approve-envelope');
  return propose(dir);
}

describe('first setup (two phases)', () => {
  test('propose prints the envelope and records NO approval; the next typed /ai-eos:go approves exactly that envelope', () => {
    const dir = project();
    typedSetup(dir, '--approve-envelope');
    const text = aieos(dir, ['autopilot', 'propose']);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /Envelope to be approved/);
    assert.match(text.stdout, /Nothing is approved yet/);
    assert.equal(approvals(dir).approvals.length, 0, 'nothing approved in the call that wrote the envelope');
    assert.equal(aieos(dir, ['autopilot', 'status', '--json']).json.valid, false);
    const i = intentOf(dir);
    assert.equal(i.consumed_at, null);
    assert.match(i.pending.hash, /^[0-9a-f]{64}$/);
    const r = typedGo(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.json.systemMessage, /autopilot envelope approved: APR-001/);
    const rec = approvals(dir).approvals.at(-1);
    assert.equal(rec.type, 'autopilot');
    assert.equal(rec.source, 'UserPromptExpansion');
    assert.equal(rec.session_id, 'sess-9');
    assert.ok(rec.snapshot && Array.isArray(rec.snapshot.allowed_paths));
    assert.equal(aieos(dir, ['autopilot', 'status', '--json']).json.valid, true);
    assert.ok(intentOf(dir).consumed_at, 'the intent is consumed');
  });

  test('the json result says the approval is awaiting a typed confirmation', () => {
    const dir = project();
    const r = proposed(dir);
    assert.equal(r.json.approved_by_intent, false);
    assert.equal(r.json.awaiting_typed_confirmation, true);
    assert.match(r.json.next, /\/ai-eos:go/);
    assert.equal(r.json.status.valid, false);
  });

  test('one typed /ai-eos:go covers exactly one envelope', () => {
    const dir = project();
    proposed(dir);
    assert.match(typedGo(dir).json.systemMessage, /autopilot envelope approved/);
    assert.equal(approvals(dir).approvals.length, 1);
    assert.equal(typedGo(dir).stdout.trim(), '', 'nothing pending any more');
    assert.equal(approvals(dir).approvals.length, 1);
  });

  test('other typed /ai-eos:decide verbs (waive, answering an item, recommended, accept) never approve a pending envelope', () => {
    const dir = project();
    proposed(dir);
    for (const args of ['waive security no network surface here', 'D-001 allow', 'recommended', 'accept F-001 known risk here', 'reopen REC-001 try again please', 'unblock PLANNING not blocked yet']) {
      const r = typedDecide(dir, args);
      assert.doesNotMatch(r.stdout, /envelope approved/, args);
    }
    assert.equal(approvals(dir).approvals.length, 0);
    const i = intentOf(dir);
    assert.equal(i.consumed_at, null, 'the intent is still pending');
    assert.ok(i.pending.hash);
    assert.match(typedGo(dir).json.systemMessage, /autopilot envelope approved/);
  });

  test('the envelope edited after it was shown is refused (hash mismatch) and the intent is consumed', () => {
    const dir = project();
    proposed(dir);
    const cfg = readJson(dir, 'engineering/ai-eos.config.json');
    cfg.autopilot.max_tasks = cfg.autopilot.max_tasks + 5;
    write(dir, 'engineering/ai-eos.config.json', cfg);
    const r = typedGo(dir);
    assert.match(r.json.systemMessage, /NOT approved \(the envelope changed after it was shown/);
    assert.equal(approvals(dir).approvals.length, 0);
    assert.ok(intentOf(dir).consumed_at);
    assert.equal(typedGo(dir).stdout.trim(), '');
  });

  test('a confirmation from another session is refused', () => {
    const dir = project();
    proposed(dir);
    const r = typedGo(dir, 'x', { session_id: 'other-session' });
    assert.match(r.json.systemMessage, /different session/);
    assert.equal(approvals(dir).approvals.length, 0);
    assert.ok(intentOf(dir).consumed_at);
  });

  test('an expired intent is ignored: nothing approved, no message', () => {
    const dir = project();
    proposed(dir);
    write(dir, INTENT, { ...intentOf(dir), expires_at: new Date(Date.now() - 1000).toISOString() });
    assert.equal(typedGo(dir).stdout.trim(), '');
    assert.equal(approvals(dir).approvals.length, 0);
  });

  test('without --approve-envelope a typed /ai-eos:go approves nothing', () => {
    const dir = project();
    assert.equal(propose(dir).json.approved_by_intent, undefined);
    assert.equal(typedGo(dir).stdout.trim(), '');
    assert.equal(approvals(dir).approvals.length, 0);
  });

  test('approveShownEnvelope without a pending hash does nothing (the intent stays valid)', () => {
    const dir = project();
    typedSetup(dir, '--approve-envelope');
    assert.deepEqual(approveShownEnvelope(dir, 'sess-9'), { status: 'none' });
    assert.ok(validIntent(dir));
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

  test('expired and consumed intents are ignored by propose', () => {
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

  test('the dormant human-cli approval source is gone', () => {
    const dir = project();
    assert.equal(approveAutopilot(dir, { source: 'human-cli' }).ok, false);
    assert.equal(approvals(dir).approvals.length, 0);
  });
});

describe('re-run after an approval', () => {
  /** Approve once (two phases), then rewrite the approved snapshot so the next derive is narrower or wider than it. */
  function approvedThen(mutate) {
    const dir = project();
    proposed(dir);
    assert.match(typedGo(dir).json.systemMessage, /approved/);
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

  test('a narrowing (or equal) result waits for the typed confirmation, then is approved again', () => {
    const dir = approvedThen((snap) => { snap.max_tasks = 99; snap.max_estimate_minutes = 9999; snap.allowed_paths.push('extra/**'); });
    const r = proposed(dir);
    assert.equal(r.json.awaiting_typed_confirmation, true, JSON.stringify([r.json.intent_refused, r.json.written, r.stderr]));
    assert.equal(approvals(dir).approvals.length, 1, 'not approved by propose');
    assert.match(typedGo(dir).json.systemMessage, /approved/);
    assert.equal(aieos(dir, ['autopilot', 'status', '--json']).json.valid, true);
    assert.equal(approvals(dir).approvals.length, 2);
  });

  test('a widening result is refused at propose and needs the typed approval', () => {
    const dir = approvedThen((snap) => { snap.max_tasks = 3; });
    const r = proposed(dir);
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
