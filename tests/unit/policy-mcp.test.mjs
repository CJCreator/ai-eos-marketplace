// MCP tool policy: name classification, nested input scan, engine-record deny, allow list, outside a workspace,
// and the autopilot parking of an ask (never allowed by the envelope).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { approveAutopilot, proposeAutopilot } from '../../plugins/ai-eos/scripts/lib/autopilot.mjs';
import { collectStrings, mcpDecision, mutatingVerb, toolTokens } from '../../plugins/ai-eos/scripts/lib/policy/mcp.mjs';
import { cleanup, decisionOf, hook, readJson, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const decide = (toolName, toolInput = {}, extra = {}) => mcpDecision({ toolName, toolInput, hasWorkspace: true, config: {}, relToRoot: (p) => (p.startsWith('/proj/') ? p.slice(6) : null), ...extra });

describe('classification by tool name', () => {
  test('tokens split on underscores, dashes and camelCase, after the last double underscore', () => {
    assert.deepEqual(toolTokens('mcp__github__create_pull_request'), ['create', 'pull', 'request']);
    assert.deepEqual(toolTokens('mcp__srv__deleteFile'), ['delete', 'file']);
    assert.deepEqual(toolTokens('mcp__srv__list-issues'), ['list', 'issues']);
    assert.deepEqual(toolTokens('mcp__plugin_x_y__get__me'), ['me']);
  });

  const MUTATING = ['mcp__github__create_issue', 'mcp__github__merge_pull_request', 'mcp__Gmail__send_message', 'mcp__Gmail__trash_thread', 'mcp__srv__deleteFile',
    'mcp__srv__run-query', 'mcp__db__execute_sql', 'mcp__Google_Sheets__append_values', 'mcp__srv__PushFiles', 'mcp__Figma__upload_assets', 'mcp__github__fork_repository'];
  const READ_ONLY = ['mcp__github__get_file_contents', 'mcp__github__list_issues', 'mcp__github__search_code', 'mcp__Gmail__get_thread', 'mcp__srv__read_doc',
    'mcp__srv__describe_table', 'mcp__srv__whoami', 'mcp__srv__runtime_info' /* whole tokens: "runtime" is not "run" */, 'mcp__srv__settings_list' /* "settings" is not "set" */,
    'mcp__srv__postgres_schema' /* "postgres" is not "post" */, 'mcp__srv__address_lookup' /* "address" is not "add" */];

  test('mutating-looking names ask with category mcp_mutation', () => {
    for (const name of MUTATING) {
      const d = decide(name);
      assert.equal(d?.decision, 'ask', name);
      assert.equal(d.concerns[0].category, 'mcp_mutation', name);
      assert.ok(d.reasons[0].includes(name));
    }
  });

  test('read-only names (whole-token matching) get no opinion', () => {
    for (const name of READ_ONLY) assert.equal(decide(name), null, name);
    assert.equal(mutatingVerb('mcp__srv__runtime_info'), null);
  });

  test('a mutating verb in the method/action input field asks for a dispatcher tool', () => {
    assert.equal(decide('mcp__srv__call', { method: 'delete_record', id: 1 })?.decision, 'ask');
    assert.equal(decide('mcp__srv__call', { action: 'list' }), null);
  });

  test('guards.mcp_allow_tools (glob list) silences the ask, not the engine deny', () => {
    const config = { guards: { mcp_allow_tools: ['mcp__github__create_*', 'mcp__Gmail__send_message'] } };
    assert.equal(decide('mcp__github__create_issue', {}, { config }), null);
    assert.equal(decide('mcp__Gmail__send_message', {}, { config }), null);
    assert.equal(decide('mcp__github__merge_pull_request', {}, { config })?.decision, 'ask');
    assert.equal(decide('mcp__github__create_issue', { path: 'engineering/.ai-eos/state.json' }, { config })?.decision, 'deny');
  });

  test('a read-only AI-EOS agent may not call a mutating tool at all', () => {
    assert.equal(decide('mcp__github__create_issue', {}, { actor: { kind: 'aieos-readonly' } })?.decision, 'deny');
    assert.equal(decide('mcp__github__create_issue', {}, { actor: { kind: 'main' } })?.decision, 'ask');
  });
});

describe('input scan', () => {
  test('engine records anywhere in the input deny, for every tool, including read-only names', () => {
    for (const input of [
      { path: 'engineering/.ai-eos/approvals.json' },
      { path: './engineering/.ai-eos/state.json' },
      { nested: { deep: [{ file: 'C:\\work\\engineering\\.ai-eos\\tasks.json' }] } },
      { uri: 'file:///proj/engineering/.ai-eos/approvals.json' },
      { uri: 'file:///proj/engineering/%2Eai-eos/approvals.json' },
      { 'engineering/.ai-eos/x': 1 },
      { cmd: 'cat /abs/engineering/.ai-eos/' },
      { path: '/proj/engineering/.ai-eos' },
    ]) {
      const d = decide('mcp__fs__read_file', input);
      assert.equal(d?.decision, 'deny', JSON.stringify(input));
      assert.match(d.reasons[0], /engine records/);
    }
  });

  test('look-alikes and ordinary paths are not engine records', () => {
    for (const input of [{ path: 'engineering/.ai-eosx/a' }, { path: 'src/engineering/notes.md' }, { text: 'the .ai-eos folder' }, { path: 'engineering/ai-eos.config.json' }]) {
      assert.equal(decide('mcp__fs__read_file', input), null, JSON.stringify(input));
    }
  });

  test('secret files named in the input deny', () => {
    assert.equal(decide('mcp__fs__read_file', { path: '/proj/.env' })?.decision, 'deny');
    assert.equal(decide('mcp__fs__read_file', { path: '/proj/src/app.js' }), null);
  });

  test('the walk is bounded in depth and count', () => {
    let deep = { path: 'engineering/.ai-eos/state.json' };
    for (let i = 0; i < 12; i++) deep = { a: deep };
    assert.equal(decide('mcp__fs__read_file', deep), null, 'beyond depth 8 is not scanned');
    const many = Array.from({ length: 5000 }, (_, i) => `s${i}`);
    assert.ok(collectStrings(many).length <= 2000);
    assert.equal(collectStrings({ a: { b: ['x', 1, null, 'y'] } }).join(','), 'a,b,x,y');
  });
});

describe('outside a workspace', () => {
  test('no opinion, even for a mutating tool or an engine path', () => {
    assert.equal(decide('mcp__github__create_issue', {}, { hasWorkspace: false }), null);
    assert.equal(decide('mcp__fs__read_file', { path: 'engineering/.ai-eos/state.json' }, { hasWorkspace: false }), null);
  });
});

describe('guard-mcp hook under autopilot', () => {
  function approvedProject() {
    const dir = tempProject('node-web');
    dirs.push(dir);
    const config = readJson(dir, 'engineering/ai-eos.config.json');
    proposeAutopilot(dir, { config });
    const ok = approveAutopilot(dir, { source: 'UserPromptExpansion', sessionId: 's' });
    assert.equal(ok.ok, true, ok.reason);
    return dir;
  }
  const call = (dir, name, input) => hook('guard-mcp', { cwd: dir, hook_event_name: 'PreToolUse', tool_name: name, tool_input: input });

  test('an unattended mutating call is parked (denied with an inbox id) and stays parked per exact input', () => {
    const dir = approvedProject();
    const r = call(dir, 'mcp__github__create_issue', { title: 'a' });
    assert.equal(decisionOf(r), 'deny');
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /parked as D-\d+/);
    const items = readJson(dir, 'engineering/.ai-eos/inbox.json');
    const list = Array.isArray(items) ? items : items.items;
    assert.equal(list.length, 1);
    assert.equal(list[0].kind, 'permission');
    assert.deepEqual(list[0].detail.categories, ['mcp_mutation']);
    const again = call(dir, 'mcp__github__create_issue', { title: 'a' });
    assert.equal(decisionOf(again), 'deny');
    assert.equal((readJson(dir, 'engineering/.ai-eos/inbox.json').items || readJson(dir, 'engineering/.ai-eos/inbox.json')).length, 1, 'same key, one item');
  });

  test('without an approved policy the call is a plain ask, and an engine path is a plain deny even under autopilot', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    assert.equal(decisionOf(call(dir, 'mcp__github__create_issue', { title: 'a' })), 'ask');
    const ap = approvedProject();
    const d = call(ap, 'mcp__fs__read_file', { path: 'engineering/.ai-eos/approvals.json' });
    assert.equal(decisionOf(d), 'deny');
    assert.doesNotMatch(d.json.hookSpecificOutput.permissionDecisionReason, /parked/);
  });

  test('a prompts.jsonl row records the ask', () => {
    const dir = tempProject('node-web');
    dirs.push(dir);
    call(dir, 'mcp__github__create_issue', { title: 'a' });
    const rows = fs.readFileSync(path.join(dir, 'engineering/.ai-eos/prompts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.at(-1).tool, 'mcp__github__create_issue');
    assert.equal(rows.at(-1).tag, 'mcp_mutation');
  });
});

