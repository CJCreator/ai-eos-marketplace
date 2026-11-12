// Crash safety and idempotency (design brief section 4 G2/G3/G5/G6/G7, section 5): state is constructed or a write is
// made to fail half way, then the operation is run again and must converge.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { loadFindings } from '../../plugins/ai-eos/scripts/lib/findings.mjs';
import { loadLocks } from '../../plugins/ai-eos/scripts/lib/locks.mjs';
import { recordIntegrationBase } from '../../plugins/ai-eos/scripts/lib/integration.mjs';
import { openRecovery, reconcileRecovery } from '../../plugins/ai-eos/scripts/lib/recovery.mjs';
import { rejectReport, storeReport } from '../../plugins/ai-eos/scripts/lib/reports.mjs';
import { applyResume } from '../../plugins/ai-eos/scripts/lib/resume.mjs';
import { aieos, cleanup, hook, read, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const STATE = 'engineering/.ai-eos/state.json';
const LOCKS = 'engineering/.ai-eos/locks.json';
const REPORT = (id) => `engineering/.ai-eos/reports/${id}.json`;
const GH = `ghp_${'aB3dE5gH7j'.repeat(4)}`; // synthetic

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}

const task = (id) => ({
  task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.', agent: 'backend-engineer',
  priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`], acceptance_criteria: ['It works'],
  validation: [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' }], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
});

/** A running task: plan, IN_PROGRESS state, a bound lock. */
function running(dir, id = 'BE-001', agentId = 'agent-live') {
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, tasks: [task(id)] });
  const st = readJson(dir, STATE);
  st.state = 'IN_PROGRESS';
  st.tasks[id] = { state: 'IN_PROGRESS', updated_at: new Date().toISOString(), history: [] };
  write(dir, STATE, st);
  const l = readJson(dir, LOCKS);
  l.locks = [...(l.locks || []), { task_id: id, agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: task(id).files_owned, acquired_at: new Date().toISOString(), agent_id: agentId, bound_at: new Date().toISOString() }];
  write(dir, LOCKS, l);
}

const report = (id, extra = {}) => ({
  task_id: id, agent: 'backend-engineer', status: 'completed', requirements_addressed: ['REQ-001'], files_inspected: [], files_created: [`src/${id.toLowerCase()}/a.js`], files_modified: [],
  implementation_summary: 'Done.', tests_executed: [], evidence: [], blockers: [], risks: [], handoff: '', ...extra,
});

// ---------------------------------------------------------------- G2

test('G2: a report of a superseded agent never overwrites the live report file', () => {
  const dir = project();
  running(dir, 'BE-001', 'agent-live');
  const live = storeReport(dir, report('BE-001', { implementation_summary: 'live agent' }), { agentId: 'agent-live', agentType: 'ai-eos:backend-engineer' });
  assert.equal(live.transition, 'IN_PROGRESS -> REPORTED');
  // a re-dispatch: the task is locked again by another agent instance
  running(dir, 'BE-001', 'agent-new');
  const stale = storeReport(dir, report('BE-001', { implementation_summary: 'stale agent' }), { agentId: 'agent-live', agentType: 'ai-eos:backend-engineer' });
  assert.equal(stale.superseded, true);
  assert.equal(readJson(dir, REPORT('BE-001')).implementation_summary, 'live agent', 'the live report file is untouched');
  const history = fs.readdirSync(path.join(dir, 'engineering/.ai-eos/reports/history'));
  assert.equal(history.length, 2, 'the stale report is kept in history');
  assert.equal(loadLocks(dir).locks.length, 1, 'and the running agent keeps its lock');
});

// ---------------------------------------------------------------- G3

test('G3: findings are stored before the transition and lock release; a crash in between converges on re-run', () => {
  const dir = project();
  running(dir);
  const goodState = fs.readFileSync(path.join(dir, STATE), 'utf8');
  fs.writeFileSync(path.join(dir, STATE), '{ "broken": true }'); // the state write fails: the crash point
  const r = report('BE-001', { findings: [{ severity: 'minor', title: 'a nit in a.js' }] });
  assert.throws(() => storeReport(dir, r, { agentId: 'agent-live' }), /state/i);
  assert.equal(loadFindings(dir).findings.length, 1, 'findings are already stored');
  assert.ok(fs.existsSync(path.join(dir, REPORT('BE-001'))), 'the report file is stored');
  assert.equal(loadLocks(dir).locks.length, 1, 'the lock is still held: no REPORTED task without a lock holder confusion');
  fs.writeFileSync(path.join(dir, STATE), goodState);
  const again = storeReport(dir, r, { agentId: 'agent-live' });
  assert.equal(again.transition, 'IN_PROGRESS -> REPORTED');
  assert.deepEqual(again.findings_added, [], 'no duplicate finding');
  assert.equal(loadFindings(dir).findings.length, 1);
  assert.equal(loadLocks(dir).locks.length, 0);
  assert.equal(readJson(dir, STATE).tasks['BE-001'].state, 'REPORTED');
});

test('stored reports and their findings are redacted', () => {
  const dir = project();
  running(dir);
  storeReport(dir, report('BE-001', {
    implementation_summary: `Used ${GH} to push`, tests_executed: [{ name: 't', command: 'npm test', result: 'failed', output_excerpt: 'DB_PASSWORD=supersecretvalue123' }],
    findings: [{ severity: 'major', title: `leaked ${GH} in config`, recommendation: 'password="hunter2hunter2hunter2" must go' }],
  }), { agentId: 'agent-live' });
  const text = read(dir, REPORT('BE-001')) + read(dir, 'engineering/.ai-eos/findings.json') + fs.readdirSync(path.join(dir, 'engineering/.ai-eos/reports/history')).map((f) => read(dir, `engineering/.ai-eos/reports/history/${f}`)).join('');
  for (const secret of [GH, 'supersecretvalue123', 'hunter2hunter2']) assert.ok(!text.includes(secret), `${secret} leaked`);
  assert.match(text, /REDACTED/);
});

// ---------------------------------------------------------------- G5 / G6

function failingCheck(dir) {
  assert.equal(aieos(dir, ['check', 'add', 'CHK-FAIL', '--name', 'always fails', '--command', 'node -e "process.exit(1)"', '--category', 'unit']).code, 0);
  assert.equal(aieos(dir, ['check', 'run', 'CHK-FAIL']).code, 1);
}

test('G5: recovery open converges when a crash left the item written but the workflow still VERIFYING', () => {
  const dir = project();
  failingCheck(dir);
  const st = readJson(dir, STATE);
  st.state = 'VERIFYING';
  write(dir, STATE, st);
  const first = openRecovery(dir, { checkId: 'CHK-FAIL', category: 'test' });
  assert.equal(first.created, true);
  // simulate the crash: the item exists, the workflow transition never happened
  const st2 = readJson(dir, STATE);
  st2.state = 'VERIFYING';
  write(dir, STATE, st2);
  const again = openRecovery(dir, { checkId: 'CHK-FAIL', category: 'test' });
  assert.equal(again.created, false);
  assert.equal(readJson(dir, STATE).state, 'RECOVERING', 'the side effect runs for an already-open item too');
});

test('G6: reconcileRecovery finishes an escalation a crash left half done (item BLOCKED, workflow RECOVERING)', () => {
  const dir = project();
  failingCheck(dir);
  const st = readJson(dir, STATE);
  st.state = 'RECOVERING';
  st.tasks['BE-001'] = { state: 'REPORTED', updated_at: new Date().toISOString(), history: [] };
  write(dir, STATE, st);
  write(dir, 'engineering/.ai-eos/recovery.json', { items: [{ id: 'REC-001', check_id: 'CHK-FAIL', status: 'BLOCKED', category: 'test', task_ids: ['BE-001'], agents: [], max_attempts: 3, attempts: [{ n: 1 }, { n: 2 }, { n: 3 }], notes: [] }] });
  const actions = reconcileRecovery(dir);
  assert.deepEqual(actions.map((a) => a.action), ['task_blocked', 'workflow_blocked']);
  const after1 = readJson(dir, STATE);
  assert.equal(after1.state, 'BLOCKED');
  assert.equal(after1.tasks['BE-001'].state, 'BLOCKED');
  assert.deepEqual(reconcileRecovery(dir), [], 'idempotent');
});

test('G6: an item waiting for an autopilot re-plan is left alone; a stuck RECOVERING with nothing open goes back to VERIFYING', () => {
  const dir = project();
  const st = readJson(dir, STATE);
  st.state = 'RECOVERING';
  write(dir, STATE, st);
  write(dir, 'engineering/.ai-eos/recovery.json', { items: [{ id: 'REC-001', check_id: 'CHK-X', status: 'BLOCKED', awaiting_replan: ['BE-001'], task_ids: ['BE-001'], attempts: [], notes: [] }] });
  assert.deepEqual(reconcileRecovery(dir), []);
  assert.equal(readJson(dir, STATE).state, 'RECOVERING');
  write(dir, 'engineering/.ai-eos/recovery.json', { items: [{ id: 'REC-001', check_id: 'CHK-X', status: 'RESOLVED', task_ids: [], attempts: [], notes: [] }] });
  assert.deepEqual(reconcileRecovery(dir).map((a) => a.action), ['workflow_verifying']);
  assert.equal(readJson(dir, STATE).state, 'VERIFYING');
});

test('G6: `resume --apply` runs the reconcile', () => {
  const dir = project();
  const st = readJson(dir, STATE);
  st.state = 'VERIFYING';
  write(dir, STATE, st);
  write(dir, 'engineering/.ai-eos/recovery.json', { items: [{ id: 'REC-001', check_id: 'CHK-X', status: 'BLOCKED', task_ids: [], max_attempts: 3, attempts: [], notes: [] }] });
  const r = applyResume(dir, {});
  assert.deepEqual(r.reconciled.map((a) => a.action), ['workflow_blocked']);
  assert.equal(readJson(dir, STATE).state, 'BLOCKED');
});

// ---------------------------------------------------------------- G7 and the archive leak

function git(dir, ...args) {
  return spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
}

test('archive: git-ignored runtime files stay git-ignored and snapshot directories are not copied', () => {
  const dir = project();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  const ws = 'engineering/.ai-eos';
  write(dir, `${ws}/evidence/logs/EV-0001.log`, 'DB_PASSWORD=zzzzzzzzz');
  write(dir, `${ws}/prompts.jsonl`, '{}\n');
  write(dir, `${ws}/touched.json`, { entries: [] });
  write(dir, `${ws}/session.json`, { session_id: 's' });
  write(dir, `${ws}/speculative/SPEC-1/src/.env`, 'SECRET=1\n');
  write(dir, `${ws}/speculative.json`, { entries: [] });
  write(dir, `${ws}/snapshots/SNAP-1/src/.env`, 'SECRET=1\n');
  write(dir, `${ws}/snapshots.json`, { entries: [] });
  const r = aieos(dir, ['archive', '--force', '--reason', 'test', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const archive = r.json.archive_dir;
  assert.ok(fs.existsSync(path.join(dir, archive, '.ai-eos/.gitignore')), 'the ignore file travels with the copy');
  assert.ok(!fs.existsSync(path.join(dir, archive, '.ai-eos/speculative')) && !fs.existsSync(path.join(dir, archive, '.ai-eos/snapshots')), 'no snapshot directory');
  assert.ok(!fs.existsSync(path.join(dir, archive, '.ai-eos/speculative.json')) && !fs.existsSync(path.join(dir, archive, '.ai-eos/snapshots.json')));
  const would = git(dir, 'add', '-A', '-n').stdout;
  for (const runtime of ['evidence/logs', 'prompts.jsonl', 'touched.json', 'session.json', 'speculative', 'snapshots', '.env']) {
    assert.ok(!would.split('\n').some((l) => l.includes(`${archive}/`) && l.includes(runtime)), `${runtime} would be committed:\n${would}`);
  }
  assert.ok(would.includes(`${archive}/archive.json`), 'the archive itself is committable');
});

test('G7: an archive interrupted before the reset is re-run without a duplicate archive, and the state file is never absent', () => {
  const dir = project();
  const ws = 'engineering/.ai-eos';
  const before = readJson(dir, STATE);
  assert.equal(aieos(dir, ['archive', '--force', '--reason', 'first']).code, 0);
  const archives = fs.readdirSync(path.join(dir, 'engineering/archive'));
  assert.equal(archives.length, 1);
  // the crash: the copy is complete, the live workspace still holds the old workflow
  write(dir, STATE, before);
  assert.equal(aieos(dir, ['archive', '--force', '--reason', 'second']).code, 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'engineering/archive')), archives, 'the finished copy is reused');
  assert.notEqual(readJson(dir, STATE).workflow_id, before.workflow_id);
  assert.ok(fs.existsSync(path.join(dir, ws, 'state.json')));
});

test('G7: an unfinished copy (no archive.json) is discarded and redone', () => {
  const dir = project();
  const id = readJson(dir, STATE).workflow_id;
  write(dir, `engineering/archive/${id}/plan.md`, 'half copied');
  const r = aieos(dir, ['archive', '--force', '--reason', 'x', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.archive_dir, `engineering/archive/${id}`);
  assert.ok(fs.existsSync(path.join(dir, r.json.archive_dir, 'archive.json')));
  assert.notEqual(read(dir, `${r.json.archive_dir}/plan.md`), 'half copied');
});

test('resetLiveWorkspace keeps state.json in place (replaced atomically, never removed first)', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../../plugins/ai-eos/scripts/lib/archive.mjs'), 'utf8');
  const removal = /for \(const target of \[([^\]]*)\]\) rm\(target\)/.exec(src);
  assert.ok(removal, 'the removal list exists');
  assert.ok(!/ws\.state/.test(removal[1]), 'ws.state is not in the removal list');
});

test('archive refuses a COMPLETED workflow whose gate no longer passes; --force --reason overrides', () => {
  const dir = project();
  const st = readJson(dir, STATE);
  st.state = 'COMPLETED';
  write(dir, STATE, st);
  const r = aieos(dir, ['archive']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /completion gate no longer passes/);
  assert.equal(readJson(dir, STATE).state, 'COMPLETED', 'nothing was archived');
  assert.equal(aieos(dir, ['archive', '--force', '--reason', 'abandoned']).code, 0);
});

// ---------------------------------------------------------------- section 5

const stopBase = (dir, extra = {}) => ({ cwd: dir, hook_event_name: 'SubagentStop', agent_id: 'agent-live', agent_type: 'ai-eos:backend-engineer', stop_hook_active: true, ...extra });

test('second SubagentStop with an invalid report: message persisted redacted, task found by agent_id, lock released, task FAILED', () => {
  const dir = project();
  running(dir);
  running(dir, 'BE-002', 'agent-other');
  const msg = `All done, used ${GH}.\n\`\`\`json\n{"task_id":"BE-002","agent":"backend-engineer"}\n\`\`\``; // names ANOTHER running task
  const first = hook('subagent-stop', stopBase(dir, { stop_hook_active: false, last_assistant_message: msg }));
  assert.equal(first.json.decision, 'block');
  assert.equal(readJson(dir, STATE).tasks['BE-001'].state, 'IN_PROGRESS', 'the one-time block changes nothing');
  const r = hook('subagent-stop', stopBase(dir, { last_assistant_message: msg }));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.json.systemMessage, /BE-001 is FAILED/);
  const st = readJson(dir, STATE);
  assert.equal(st.tasks['BE-001'].state, 'FAILED');
  assert.equal(st.tasks['BE-001'].report_invalid, true);
  assert.equal(st.tasks['BE-002'].state, 'IN_PROGRESS', 'the task named in the bad report is not touched');
  assert.notEqual(st.tasks['BE-002'].report_invalid, true);
  assert.deepEqual(loadLocks(dir).locks.map((l) => l.task_id), ['BE-002']);
  const rejectedDir = path.join(dir, 'engineering/.ai-eos/reports/rejected');
  const files = fs.readdirSync(rejectedDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^BE-001-/);
  const text = fs.readFileSync(path.join(rejectedDir, files[0]), 'utf8');
  assert.ok(text.includes('All done, used') && !text.includes(GH), 'kept, but without the token');
});

test('second SubagentStop without any JSON block still finds the task through the lock', () => {
  const dir = project();
  running(dir);
  const r = hook('subagent-stop', stopBase(dir, { last_assistant_message: 'I ran out of time.' }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readJson(dir, STATE).tasks['BE-001'].state, 'FAILED');
  assert.equal(loadLocks(dir).locks.length, 0);
});

test('rejectReport without a lock for the agent writes only the file', () => {
  const dir = project();
  running(dir);
  const out = rejectReport(dir, { message: 'x', errors: ['no block'], agentId: 'agent-unknown', agentType: 'ai-eos:backend-engineer' });
  assert.equal(out.task_id, null);
  assert.ok(fs.existsSync(path.join(dir, out.file)));
  assert.equal(readJson(dir, STATE).tasks['BE-001'].state, 'IN_PROGRESS');
  assert.equal(loadLocks(dir).locks.length, 1);
});

test('Stop: blocks once on a COMPLETED workflow with a failing gate, then the pass-through stop makes the state truthful', () => {
  const dir = project();
  const st = readJson(dir, STATE);
  st.state = 'COMPLETED';
  write(dir, STATE, st);
  const first = hook('stop', { cwd: dir, hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(first.json.decision, 'block');
  assert.equal(readJson(dir, STATE).state, 'COMPLETED');
  const second = hook('stop', { cwd: dir, hook_event_name: 'Stop', stop_hook_active: true });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.json.systemMessage, /no longer COMPLETED/);
  const after1 = readJson(dir, STATE);
  assert.equal(after1.state, 'VERIFYING');
  assert.equal(after1.history.at(-1).actor, 'engine:gate');
});

test('Stop: the pass-through stop leaves a workflow that is not COMPLETED alone', () => {
  const dir = project();
  const r = hook('stop', { cwd: dir, hook_event_name: 'Stop', stop_hook_active: true });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(readJson(dir, STATE).state, 'DRAFT');
});

test('storeReport records a write outside ownership made during the task as a tree-wide-writer finding (ledger hook)', () => {
  const dir = project();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  running(dir);
  recordIntegrationBase(dir, { taskId: 'BE-001' });
  write(dir, 'src/be-001/a.js', 'export const a = 1;\n'); // reported and owned
  write(dir, 'docs/formatted-by-prettier.md', '# rewritten by a tree-wide formatter\n'); // nobody's hook saw it
  const r = storeReport(dir, report('BE-001'), { agentId: 'agent-live', agentType: 'ai-eos:backend-engineer' });
  assert.equal(r.transition, 'IN_PROGRESS -> REPORTED', 'the hook result is unchanged');
  const f = loadFindings(dir).findings.find((x) => x.source === 'tree-wide-writer');
  assert.ok(f, JSON.stringify(loadFindings(dir).findings));
  assert.equal(f.severity, 'major');
  assert.equal(f.file, 'docs/formatted-by-prettier.md');
  assert.deepEqual(f.task_ids, ['BE-001']);
  assert.equal(loadLocks(dir).locks.length, 0, 'the lock is released after the ledger ran');
});
