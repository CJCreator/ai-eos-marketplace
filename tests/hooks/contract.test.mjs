// Hook input/output contract tests: every hook against captured payload shapes,
// malformed input, and hooks.json wiring.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
// The contract is the one of a hook process (stdin, stdout, exit code), so every hook here is a real child process.
import { cleanup, decisionOf, FIXTURES, hookSpawn as hook, HOOKS, PLUGIN, read, readJson, tempDir, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const HOOK_NAMES = ['session-start', 'prompt-expansion', 'guard-bash', 'guard-write', 'guard-read', 'guard-mcp', 'post-write', 'post-bash', 'subagent-start', 'subagent-stop', 'stop', 'pre-compact', 'notification'];
const DOCUMENTED_EVENTS = new Set([
  'SessionStart', 'Setup', 'UserPromptSubmit', 'UserPromptExpansion', 'PreToolUse', 'PermissionRequest', 'PermissionDenied',
  'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'Notification', 'MessageDisplay', 'SubagentStart', 'SubagentStop',
  'TaskCreated', 'TaskCompleted', 'TeammateIdle', 'Stop', 'StopFailure', 'InstructionsLoaded', 'ConfigChange', 'CwdChanged',
  'DirectoryAdded', 'FileChanged', 'WorktreeCreate', 'WorktreeRemove', 'PreCompact', 'PostCompact', 'PreModelSwitch',
  'PostModelSwitch', 'Elicitation', 'ElicitationResult', 'SessionEnd',
]);

// Payloads were captured on Windows (backslash paths). On other platforms Claude Code sends
// POSIX paths, so the separators are converted to keep the fixture realistic for the host OS.
function captured(name, root) {
  let raw = fs.readFileSync(path.join(FIXTURES, 'hook-inputs', 'captured.json'), 'utf8');
  if (process.platform === 'win32') {
    raw = raw.replaceAll('{{ROOT}}', root.replace(/\//g, '\\').replace(/\\/g, '\\\\'));
  } else {
    raw = raw.replaceAll('\\\\', '/').replaceAll('{{ROOT}}', root);
  }
  return JSON.parse(raw)[name];
}

test('hooks.json wires only documented events to existing scripts; guards fail closed', () => {
  const config = readJson(PLUGIN, 'hooks/hooks.json');
  const required = ['SessionStart', 'PreToolUse', 'PostToolUse', 'SubagentStop', 'Stop', 'PreCompact'];
  for (const event of required) assert.ok(config.hooks[event], `missing ${event}`);
  for (const [event, groups] of Object.entries(config.hooks)) {
    assert.ok(DOCUMENTED_EVENTS.has(event), `undocumented event ${event}`);
    for (const g of groups) {
      for (const h of g.hooks) {
        assert.equal(h.type, 'command');
        assert.ok(h.timeout > 0 && h.timeout <= 60, `${event} timeout`);
        const m = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/.exec(h.command);
        assert.ok(m, `${event} must use \${CLAUDE_PLUGIN_ROOT}`);
        assert.ok(fs.existsSync(path.join(PLUGIN, m[1])), `${m[1]} missing`);
        if (event === 'PreToolUse') assert.equal(h.onFailure, 'block', `${m[1]} must fail closed`);
      }
    }
  }
});

test('every hook exits 1 with a message on malformed input, and 0 silently on an empty payload', () => {
  const dir = tempDir();
  dirs.push(dir);
  for (const name of HOOK_NAMES) {
    const bad = hook(name, 'this is not json');
    assert.equal(bad.code, 1, `${name} malformed`);
    assert.match(bad.stderr, /AI-EOS/);
    const empty = hook(name, { cwd: dir });
    assert.equal(empty.code, 0, `${name} empty: ${empty.stderr}`);
    assert.equal(empty.stdout, '', `${name} should print nothing`);
  }
});

test('PreToolUse decision output shape matches the documented contract', () => {
  const dir = tempDir();
  dirs.push(dir);
  const r = hook('guard-read', { cwd: dir, tool_name: 'Read', tool_input: { file_path: path.join(dir, '.env') } });
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.json), ['hookSpecificOutput']);
  assert.equal(r.json.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(typeof r.json.hookSpecificOutput.permissionDecisionReason, 'string');
});

test('auto_allow (default "listed"): the hook allows read-only commands and engineering records, gives no opinion on other calls, and still asks for deletions', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  assert.equal(decisionOf(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'git status' } })), 'allow');
  assert.equal(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'npx some-unknown-pkg' } }).json.hookSpecificOutput.permissionDecision, 'ask', 'a runner of an unknown package asks');
  assert.equal(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'python3 tools/x.py' } }).stdout, '', 'an unlisted command gets no opinion (Claude Code permissions decide)');
  assert.equal(decisionOf(hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, 'engineering', 'notes', 'x.md') } })), 'allow');
  assert.equal(hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, 'README.md') } }).stdout, '', 'a write outside any plan gets no opinion');
  assert.equal(decisionOf(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'rm src/server/app.js' } })), 'ask');
  assert.equal(hook('guard-read', { cwd: dir, tool_name: 'Read', tool_input: { file_path: path.join(dir, 'src', 'server', 'app.js') } }).stdout, '');
});

test('guard-bash decides (exit 0) on a target with an unbalanced "{" and keeps the xargs ask behind a prefix word (docs/invariants.md INV-50, INV-51)', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  for (const command of ['rm a{', 'cat ~{', 'echo x > a{b', 'cat "a{"']) {
    const r = hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command } });
    assert.equal(r.code, 0, `${command}: ${r.stderr}`);
  }
  assert.equal(decisionOf(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'rm a{' } })), 'ask');
  for (const command of ['xargs rm < list', 'command xargs rm < list', 'FOO=1 time -p xargs rm < list', 'nohup command time xargs rm < list']) {
    assert.equal(decisionOf(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command } })), 'ask', command);
  }
});

test('guards never emit allow for ordinary tool calls when auto_allow is off or there is no workspace', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const cfgFile = path.join(dir, 'engineering', 'ai-eos.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')), auto_allow: false }, null, 2));
  assert.equal(hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'git status' } }).stdout, '');
  assert.equal(hook('guard-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, 'engineering', 'notes', 'x.md') } }).stdout, '');
  const bare = tempProject('node-web', { init: false });
  dirs.push(bare);
  assert.equal(hook('guard-bash', { cwd: bare, tool_name: 'Bash', tool_input: { command: 'npm test' } }).stdout, '');
  assert.equal(hook('guard-write', { cwd: bare, tool_name: 'Write', tool_input: { file_path: path.join(bare, 'README.md') } }).stdout, '');
});

test('captured Windows subagent payload: backslash paths resolve and ownership applies', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const input = captured('subagent_pre_tool_write', dir);
  const r = hook('guard-write', input);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(decisionOf(r), 'deny', 'an unclaimed implementation agent must be denied');
  assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /not approved|claimed/);
});

test('session-start injects workflow context only when a workspace exists', () => {
  const bare = tempDir();
  dirs.push(bare);
  assert.equal(hook('session-start', { ...captured('session_start', bare) }).stdout, '');
  const dir = tempProject('node-web');
  dirs.push(dir);
  const r = hook('session-start', captured('session_start', dir));
  assert.equal(r.json.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(r.json.hookSpecificOutput.additionalContext, /AI-EOS workflow .*: DRAFT/);
  assert.match(r.json.hookSpecificOutput.additionalContext, /aieos CLI: node "/);
});

test('pre-compact writes a checkpoint and never blocks', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const r = hook('pre-compact', { cwd: dir, hook_event_name: 'PreCompact', trigger: 'auto' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  const files = fs.readdirSync(path.join(dir, 'engineering', '.ai-eos', 'checkpoints')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  assert.match(read(dir, 'engineering/progress.md'), /Checkpoint .*auto compaction/);
});

test('subagent-stop ignores non-AI-EOS agents and blocks once on an invalid AI-EOS report', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const base = captured('subagent_stop', dir);
  assert.equal(hook('subagent-stop', { ...base, agent_type: 'general-purpose' }).stdout, '');
  const first = hook('subagent-stop', { ...base, last_assistant_message: 'All done, tests pass!' });
  assert.equal(first.json.decision, 'block');
  assert.match(first.json.reason, /report contract/);
  const second = hook('subagent-stop', { ...base, stop_hook_active: true, last_assistant_message: 'still no report' });
  assert.equal(second.json.decision, undefined, 'never loops');
  assert.match(second.json.systemMessage, /without a valid report/);
});

test('prompt-expansion handles only human actions on the four commands', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const base = captured('user_prompt_expansion', dir);
  assert.equal(hook('prompt-expansion', { ...base, command_name: 'ai-eos:run' }).stdout, '');
  assert.equal(hook('prompt-expansion', { ...base, command_args: 'status' }).stdout, '');
  assert.equal(hook('prompt-expansion', { ...base, expansion_type: 'mcp_prompt' }).stdout, '');
  // The captured payload is the retired /ai-eos:plan approve: it records nothing and names the replacement.
  const retired = hook('prompt-expansion', base);
  assert.match(retired.json.systemMessage, /retired in AI-EOS 1\.9\.0 and recorded nothing[\s\S]*\/ai-eos:decide approve plan/);
  assert.equal(readJson(dir, 'engineering/.ai-eos/approvals.json').approvals.length, 0);
  const refused = hook('prompt-expansion', { ...base, command_name: 'ai-eos:decide', command_args: 'approve plan' });
  assert.match(refused.json.systemMessage, /approval refused: Workflow is DRAFT/);
  assert.equal(readJson(dir, 'engineering/.ai-eos/approvals.json').approvals.length, 0);
  const unblock = hook('prompt-expansion', { ...base, command_name: 'ai-eos:decide', command_args: 'unblock PLANNING not blocked yet' });
  assert.match(unblock.json.systemMessage, /refused/, 'illegal transitions are refused with a message');
  const accept = hook('prompt-expansion', { ...base, command_name: 'ai-eos:decide', command_args: 'accept F-001 no such finding exists' });
  assert.match(accept.json.systemMessage, /refused: Unknown finding F-001/);
});

test('hooks.json wires guard-mcp on mcp__.* as a fail-closed PreToolUse guard', () => {
  const config = readJson(PLUGIN, 'hooks/hooks.json');
  const entry = config.hooks.PreToolUse.find((g) => g.matcher === 'mcp__.*');
  assert.ok(entry, 'PreToolUse has an mcp__.* entry');
  assert.equal(entry.hooks.length, 1);
  assert.match(entry.hooks[0].command, /hooks\/scripts\/guard-mcp\.mjs/);
  assert.equal(entry.hooks[0].onFailure, 'block');
  assert.ok(new RegExp(`^(?:${entry.matcher})$`).test('mcp__github__create_issue'));
  assert.ok(!new RegExp(`^(?:${entry.matcher})$`).test('Bash'));
});

test('guard-mcp: engine records deny, mutating tools ask, read-only tools and non-workspace projects get no opinion', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const call = (cwd, tool_name, tool_input, extra = {}) => hook('guard-mcp', { cwd, hook_event_name: 'PreToolUse', tool_name, tool_input, ...extra });
  assert.equal(decisionOf(call(dir, 'mcp__files__read_file', { path: path.join(dir, 'engineering', '.ai-eos', 'approvals.json') })), 'deny');
  assert.equal(decisionOf(call(dir, 'mcp__github__create_issue', { title: 'x' })), 'ask');
  assert.equal(call(dir, 'mcp__github__get_file_contents', { path: 'README.md' }).stdout, '');
  const bare = tempDir();
  dirs.push(bare);
  assert.equal(call(bare, 'mcp__github__create_issue', { title: 'x' }).stdout, '');
  assert.equal(call(bare, 'mcp__files__read_file', { path: 'engineering/.ai-eos/approvals.json' }).stdout, '');
});

test('post-write records touched files and feeds syntax errors back with exit 2', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const good = write(dir, 'src/server/ok.js', 'export const ok = 1;\n');
  assert.equal(hook('post-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: good } }).code, 0);
  const bad = write(dir, 'src/server/bad.js', 'export const = ;\n');
  const r = hook('post-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: bad } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /syntax check failed for src\/server\/bad\.js/);
  const badJson = write(dir, 'data.json', '{ "a": ');
  assert.equal(hook('post-write', { cwd: dir, tool_name: 'Write', tool_input: { file_path: badJson } }).code, 2);
  const touched = readJson(dir, 'engineering/.ai-eos/touched.json').entries.map((e) => e.path);
  assert.deepEqual(touched, ['src/server/ok.js', 'src/server/bad.js', 'data.json']);
});

test('post-bash records shell-written files per agent and syntax-checks them', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'src/frontend/badge.js', 'export const ok = 1;\n');
  write(dir, 'src/frontend/broken.js', 'export const = ;\n');
  const actor = { agent_type: 'ai-eos:frontend-engineer', agent_id: 'fe-9' };
  const ok = hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: `cd "${dir}" && cat >> src/frontend/badge.js <<'EOF'
// more
EOF` }, ...actor });
  assert.equal(ok.code, 0, ok.stderr);
  const bad = hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'echo x >> src/frontend/broken.js' }, ...actor });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /syntax check failed after a shell edit/);
  const touched = readJson(dir, 'engineering/.ai-eos/touched.json').entries.map((e) => `${e.agent_type} ${e.path}`);
  assert.deepEqual(touched, ['ai-eos:frontend-engineer src/frontend/badge.js', 'ai-eos:frontend-engineer src/frontend/broken.js']);
});

test('post-bash records a shell deletion too (the target no longer exists), and syntax-checks only files that remain', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const actor = { agent_type: 'ai-eos:frontend-engineer', agent_id: 'fe-9' };
  const gone = hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'rm src/frontend/old.js' }, ...actor });
  assert.equal(gone.code, 0, gone.stderr);
  write(dir, 'src/frontend/kept.js', 'export const ok = 1;\n');
  assert.equal(hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'rm src/frontend/kept.js src/frontend/*.tmp' }, ...actor }).code, 0);
  fs.mkdirSync(path.join(dir, 'src', 'frontend', 'sub'), { recursive: true });
  hook('post-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'echo x > src/frontend/sub' }, ...actor });
  const touched = readJson(dir, 'engineering/.ai-eos/touched.json').entries.map((e) => `${e.agent_type} ${e.path}`);
  assert.ok(touched.includes('ai-eos:frontend-engineer src/frontend/old.js'), 'a deleted file is attributed');
  assert.ok(touched.includes('ai-eos:frontend-engineer src/frontend/kept.js'));
  assert.ok(!touched.some((t) => t.includes('*.tmp')), 'globs are not recorded');
  assert.ok(!touched.some((t) => t.endsWith('src/frontend/sub')), 'an existing directory is not recorded');
});

test('a project reached through a symlink or junction keeps every protection', () => {
  // CI temp dirs are aliases (macOS /var -> /private/var, Windows RUNNER~1 short names); so are symlinked checkouts.
  const dir = tempProject('node-web');
  const parent = tempDir();
  dirs.push(dir, parent);
  const alias = path.join(parent, 'alias');
  fs.symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const at = (rel) => path.join(alias, ...rel.split('/'));
  const guard = (rel, extra = {}) => hook('guard-write', { cwd: alias, tool_name: 'Write', tool_input: { file_path: at(rel) }, ...extra });
  assert.equal(decisionOf(guard('engineering/.ai-eos/approvals.json')), 'deny', 'engine records stay protected');
  // 2.2.0: user decision — Write asks main for secret files, like the shell; agents are denied, also through an alias.
  assert.equal(decisionOf(guard('.env')), 'ask');
  const fe = { agent_type: 'ai-eos:frontend-engineer', agent_id: 'fe-alias' };
  assert.equal(decisionOf(guard('.env', fe)), 'deny', 'an agent writing a secret file through the alias');
  assert.doesNotMatch(guard('src/frontend/x.js', fe).stdout, /outside/, 'in-project files are not treated as outside the project');
  write(dir, 'src/server/broken.js', 'export const = ;\n');
  const post = hook('post-write', { cwd: alias, tool_name: 'Write', tool_input: { file_path: at('src/server/broken.js') } });
  assert.equal(post.code, 2, 'syntax check still runs');
  assert.deepEqual(readJson(dir, 'engineering/.ai-eos/touched.json').entries.map((e) => e.path), ['src/server/broken.js']);
});

test('each guard hook finishes quickly (performance budget)', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command: 'git status && npm test' } });
  const avg = (Date.now() - t0) / 5;
  assert.ok(avg < 1500, `guard-bash averaged ${avg} ms`);
});

test('all hook scripts exist and are referenced', () => {
  const scripts = fs.readdirSync(HOOKS).filter((f) => f.endsWith('.mjs')).map((f) => f.replace('.mjs', '')).sort();
  assert.deepEqual(scripts, [...HOOK_NAMES].sort());
});
