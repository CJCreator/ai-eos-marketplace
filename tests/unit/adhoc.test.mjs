// Q3 bound ad-hoc agents: reservations in adhoc.json, claim binding, fragment/draft write policy,
// release on SubagentStop, and policy classification of the round-4 subcommands.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { adhocAgentFor, reservationProblem } from '../../plugins/ai-eos/scripts/lib/adhoc.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand, writeDecision } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { aieos, AIEOS, cleanup, decisionOf, hook, readJson, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const ADHOC = 'engineering/.ai-eos/adhoc.json';

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}

const bash = (dir, agentType, agentId, command) => hook('guard-bash', { cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', agent_type: agentType, agent_id: agentId, tool_input: { command } });
const write = (dir, agentType, agentId, rel) => hook('guard-write', { cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Write', agent_type: agentType, agent_id: agentId, tool_input: { file_path: path.join(dir, rel), content: 'x' } });
const reason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';

test('ADH-1: reserve validates prefix and agent; claim binds; only the bound ID is writable; SubagentStop releases', () => {
  const dir = project();
  const claim = (id) => `node "${AIEOS}" claim ${id}`;
  const REPO = 'ai-eos:repository-analyst';

  // Reserve: prefix <-> agent type validated; duplicates and non ad-hoc IDs refused.
  assert.equal(aieos(dir, ['lock', 'reserve', 'REPO-001', '--agent', 'requirement-analyst']).code !== 0, true, 'wrong agent type');
  assert.notEqual(aieos(dir, ['lock', 'reserve', 'BE-001', '--agent', 'backend-engineer']).code, 0, 'not an ad-hoc ID');
  assert.notEqual(aieos(dir, ['lock', 'reserve', 'REPO-001']).code, 0, '--agent is required');
  for (const [id, agent] of [['REPO-001', 'repository-analyst'], ['REPO-002', REPO], ['PLANDR-001', 'task-planner'], ['REVIEW-001', 'code-reviewer'], ['QAREV-001', 'qa-engineer']]) {
    const r = aieos(dir, ['lock', 'reserve', id, '--agent', agent]);
    assert.equal(r.code, 0, `${id}: ${r.stderr}`);
  }
  assert.notEqual(aieos(dir, ['lock', 'reserve', 'REPO-001', '--agent', 'repository-analyst']).code, 0, 'already reserved');
  const shape = readJson(dir, ADHOC).reservations.find((r) => r.id === 'REPO-002');
  assert.deepEqual(Object.keys(shape).sort(), ['agent', 'agent_id', 'agent_type', 'bound_at', 'expires_at', 'id', 'model', 'reserved_at'], 'the admitted model family is recorded since 1.10.0; unclaimed reservations expire since 1.11.0');
  assert.equal(shape.model, 'sonnet', 'repository-analyst routes to sonnet by default');
  assert.equal(shape.agent_type, REPO);
  const list = aieos(dir, ['lock', 'list', '--json']);
  assert.equal(list.json.locks.length, 0, 'reservations are not locks');
  assert.equal(list.json.reservations.length, 5);
  assert.match(aieos(dir, ['lock', 'list']).stdout, /Reservations[\s\S]*REPO-001 ai-eos:repository-analyst unclaimed/);

  // Only the orchestrator reserves.
  assert.equal(decisionOf(bash(dir, REPO, 'a1', `node "${AIEOS}" lock reserve REPO-009 --agent repository-analyst`)), 'deny');

  // Unbound analyst: denied, told to claim.
  let r = write(dir, REPO, 'a1', 'engineering/.ai-eos/analysis/REPO-001.md');
  assert.equal(decisionOf(r), 'deny');
  assert.match(reason(r), /run `aieos claim REPO-001` first/);

  // Claim binds through the hook; another type or a second instance is refused.
  assert.equal(decisionOf(bash(dir, 'ai-eos:requirement-analyst', 'q1', claim('REPO-001'))), 'deny');
  assert.equal(decisionOf(bash(dir, REPO, 'a1', claim('REPO-001'))), 'allow');
  assert.equal(readJson(dir, ADHOC).reservations.find((x) => x.id === 'REPO-001').agent_id, 'a1');
  r = bash(dir, REPO, 'a2', claim('REPO-001'));
  assert.equal(decisionOf(r), 'deny');
  assert.match(reason(r), /already claimed/);
  assert.equal(decisionOf(bash(dir, REPO, 'a1', claim('REPO-002'))), 'deny', 'one ID per agent instance');
  assert.equal(decisionOf(bash(dir, REPO, 'a2', claim('REPO-002'))), 'allow');
  const shown = aieos(dir, ['claim', 'REPO-001']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /engineering\/\.ai-eos\/analysis\/REPO-001\.md/);
  assert.notEqual(aieos(dir, ['claim', 'REPO-003']).code, 0, 'unreserved ID');

  // Own fragment only.
  assert.notEqual(decisionOf(write(dir, REPO, 'a1', 'engineering/.ai-eos/analysis/REPO-001.md')), 'deny');
  r = write(dir, REPO, 'a1', 'engineering/.ai-eos/analysis/REPO-002.md');
  assert.equal(decisionOf(r), 'deny', "another agent's ID");
  assert.match(reason(r), /bound to REPO-001/);
  assert.equal(decisionOf(write(dir, REPO, 'a1', ADHOC)), 'deny', 'adhoc.json is an engine record');
  assert.notEqual(decisionOf(write(dir, REPO, 'a1', 'engineering/repo-analysis.md')), 'deny', 'the unsharded artifact stays writable');

  // Planner: drafts follow the same rule.
  assert.equal(decisionOf(write(dir, 'ai-eos:task-planner', 'p1', 'engineering/.ai-eos/drafts/PLANDR-001.json')), 'deny');
  assert.equal(decisionOf(bash(dir, 'ai-eos:task-planner', 'p1', claim('PLANDR-001'))), 'allow');
  assert.notEqual(decisionOf(write(dir, 'ai-eos:task-planner', 'p1', 'engineering/.ai-eos/drafts/PLANDR-001.json')), 'deny');

  // Reviewers: binding is attribution only; a reviewer that never claims keeps its read-only commands.
  assert.equal(decisionOf(bash(dir, 'ai-eos:code-reviewer', 'rv0', `node "${AIEOS}" lock list`)), 'allow');
  assert.equal(decisionOf(bash(dir, 'ai-eos:code-reviewer', 'rv1', claim('REVIEW-001'))), 'allow');
  assert.match(aieos(dir, ['claim', 'REVIEW-001']).stdout, /write no files/);
  assert.equal(decisionOf(bash(dir, 'ai-eos:qa-engineer', 'qa1', claim('QAREV-001'))), 'allow', 'qa-engineer (an implementation agent) binds a QAREV reservation');
  assert.equal(decisionOf(write(dir, 'ai-eos:qa-engineer', 'qa1', 'src/app.js')), 'deny', 'a reservation grants no file ownership');

  // SubagentStop releases the stopping agent's reservation (after its report is handled).
  const report = {
    task_id: 'REPO-001', agent: 'repository-analyst', status: 'completed', requirements_addressed: [],
    files_inspected: ['src/app.js'], files_created: ['engineering/.ai-eos/analysis/REPO-001.md'], files_modified: [],
    implementation_summary: 'Surveyed shard S1.', tests_executed: [], evidence: [], blockers: [], risks: [], handoff: 'none',
  };
  const stop = hook('subagent-stop', { cwd: dir, hook_event_name: 'SubagentStop', agent_type: REPO, agent_id: 'a1', stop_hook_active: false, last_assistant_message: `Done.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` });
  assert.equal(stop.code, 0, stop.stderr);
  assert.notEqual(stop.json?.decision, 'block', stop.stdout);
  let ids = readJson(dir, ADHOC).reservations.map((x) => x.id);
  assert.ok(!ids.includes('REPO-001'), 'released on stop');
  assert.ok(ids.includes('REPO-002'), "another agent's reservation is kept");
  const events = fs.readFileSync(path.join(dir, 'engineering/.ai-eos/events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === 'agent' && e.action === 'stop' && e.agent_id === 'a1'), 'agent stop event still logged');
  assert.ok(events.some((e) => e.type === 'reservation' && e.action === 'released' && e.id === 'REPO-001'));

  // Invalid report on the second stop: released too.
  hook('subagent-stop', { cwd: dir, hook_event_name: 'SubagentStop', agent_type: 'ai-eos:task-planner', agent_id: 'p1', stop_hook_active: true, last_assistant_message: 'no report' });
  ids = readJson(dir, ADHOC).reservations.map((x) => x.id);
  assert.ok(!ids.includes('PLANDR-001'));

  // Manual release.
  assert.equal(aieos(dir, ['lock', 'release', 'REPO-002']).code, 0);
  assert.ok(!readJson(dir, ADHOC).reservations.some((x) => x.id === 'REPO-002'));
  assert.match(aieos(dir, ['lock', 'release', 'REPO-002']).stdout, /was not reserved/);
});

// ---------------------------------------------------------------- ADH-2 pure policy

const ROOT = '/repo';
const repoA = actorOf('ai-eos:repository-analyst', 'a-1');
const repoB = actorOf('ai-eos:repository-analyst', 'a-2');
const planner = actorOf('ai-eos:task-planner', 'p-1');
const main = actorOf(null, null);
const RES = [
  { id: 'REPO-001', agent: 'repository-analyst', agent_type: 'ai-eos:repository-analyst', agent_id: 'a-1' },
  { id: 'REPO-002', agent: 'repository-analyst', agent_type: 'ai-eos:repository-analyst', agent_id: null },
  { id: 'PLANDR-003', agent: 'task-planner', agent_type: 'ai-eos:task-planner', agent_id: 'p-1' },
];
const decide = (rel, actor, reservations = RES) => writeDecision({
  rel, abs: `${ROOT}/${rel}`, actor, hasWorkspace: true, config: structuredClone(DEFAULTS), workflowState: 'ANALYZING',
  planApprovalValid: false, locks: [], reservations,
});

test('ADH-2: fragment writes need the reservation bound to the calling agent; ID prefixes map to agent types', () => {
  assert.equal(decide('engineering/.ai-eos/analysis/REPO-001.md', repoA).decision, null);
  assert.equal(decide('engineering/.ai-eos/analysis/REPO-002.md', repoA).decision, 'deny');
  const unbound = decide('engineering/.ai-eos/analysis/REPO-002.md', repoB);
  assert.equal(unbound.decision, 'deny');
  assert.match(unbound.reason, /run `aieos claim REPO-002` first/);
  assert.equal(decide('engineering/.ai-eos/analysis/REPO-001.md', repoA, []).decision, 'deny', 'no reservations at all');
  assert.equal(decide('engineering/.ai-eos/drafts/PLANDR-003.json', planner).decision, null);
  assert.equal(decide('engineering/.ai-eos/drafts/PLANDR-004.json', planner).decision, 'deny');
  assert.equal(decide('engineering/.ai-eos/analysis/REPO-001.md', planner).decision, 'deny', 'prefix rule still applies');
  assert.equal(decide('engineering/notes/x.md', repoB).decision, null, 'notes need no binding');

  for (const [id, agent] of [['REPO-1', null], ['REPO-001', 'repository-analyst'], ['REQAN-002', 'requirement-analyst'], ['ARCHAN-003', 'architecture-analyst'],
    ['ARCHREV-004', 'architecture-analyst'], ['PLANDR-005', 'task-planner'], ['REVIEW-006', 'code-reviewer'], ['SEC-007', 'security-engineer'], ['QAREV-008', 'qa-engineer'], ['BE-001', null]]) {
    assert.equal(adhocAgentFor(id), agent, id);
  }
  assert.equal(reservationProblem('SEC-001', 'ai-eos:security-engineer'), null);
  assert.match(reservationProblem('SEC-001', 'code-reviewer'), /belongs to security-engineer/);
});

test('ADH-2: classification of lock reserve and the round-4 check/worktree subcommands', () => {
  const AIEOS_PATH = aieosScript();
  const ctx = (actor) => ({
    actor, config: structuredClone(DEFAULTS), aieosPath: AIEOS_PATH, root: ROOT, toolName: 'Bash', autoAllow: true,
    relToRoot: (abs) => (toPosix(abs).startsWith(`${ROOT}/`) ? toPosix(abs).slice(ROOT.length + 1) : null),
    writeCheck: () => ({ decision: null }), currentBranch: () => 'feature/x', checkCommand: () => null,
  });
  const run = (cmd, actor) => evaluateCommand(`node "${AIEOS_PATH}" ${cmd}`, ctx(actor)).decision;
  const reviewer = actorOf('ai-eos:code-reviewer', 'r-1');
  const engineer = actorOf('ai-eos:backend-engineer', 'e-1');
  for (const actor of [main, reviewer, engineer, repoA]) {
    assert.equal(run('check affected --task BE-001', actor), 'allow', `${actor.kind}: check affected is read-only`);
    assert.equal(run('worktree list', actor), 'allow', `${actor.kind}: worktree list is read-only`);
    assert.equal(run('lock list', actor), 'allow');
  }
  for (const actor of [reviewer, engineer, repoA]) {
    for (const cmd of ['lock reserve REPO-001 --agent repository-analyst', 'lock release REPO-001', 'worktree new feat-x', 'worktree remove feat-x', 'check run --files src/a.js']) {
      assert.equal(run(cmd, actor), 'deny', `${actor.kind}: ${cmd} is orchestrator-only`);
    }
  }
  assert.equal(run('lock reserve REPO-001 --agent repository-analyst', main), 'allow');
  assert.equal(run('worktree new feat-x', main), 'allow');
  assert.equal(run('worktree remove feat-x', main), 'ask', 'removing a worktree asks');
  const strict = (cmd) => evaluateCommand(`node "${AIEOS_PATH}" ${cmd}`, { ...ctx(main), autoAllow: false }).decision;
  assert.equal(strict('check run --files src/a.js'), null, 'a scoped run of no known check is left to permissions, like check run');
  assert.equal(strict('worktree remove feat-x'), null, 'never auto-allowed');
  assert.equal(strict('worktree new feat-x'), 'allow');
  assert.equal(strict('check affected --since-pass'), 'allow');
  assert.equal(run('claim REPO-001', repoA), 'allow');
});
