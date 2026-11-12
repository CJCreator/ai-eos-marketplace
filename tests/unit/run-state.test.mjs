// Run state (1.11.0): `engineering/.ai-eos/run.json` round trip, the `aieos state run` subcommand, the checkpoint
// that carries it through compaction, and the SessionStart block that reloads the orchestrator after compact/resume.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { latestCheckpoint, writeCheckpoint } from '../../plugins/ai-eos/scripts/lib/checkpoint.mjs';
import { readRunState, writeRunState } from '../../plugins/ai-eos/scripts/lib/runstate.mjs';
import { actorOf, evaluateCommand } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { IGNORED } from '../../plugins/ai-eos/scripts/lib/gitignore.mjs';
import { aieosScript, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { aieos, cleanup, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const STATE = 'engineering/.ai-eos/state.json';

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  // Without this, SessionStart's approval sync would move an unapproved IN_PROGRESS workflow to AWAITING_APPROVAL.
  write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false });
  return dir;
}

const sessionStart = (dir, source) => hook('session-start', { cwd: dir, hook_event_name: 'SessionStart', session_id: 'sess-run', source });

function setWorkflowState(dir, state) {
  const st = readJson(dir, STATE);
  st.state = state;
  write(dir, STATE, st);
}

test('RUN-1: writeRunState merges the patch and readRunState returns it; an absent key keeps its value', () => {
  const dir = project();
  assert.equal(readRunState(dir), null, 'no run state before the first write');
  const first = writeRunState(dir, { command: 'go', args: 'add login', flags: { auto: true }, stage: 'plan', step: 'draft tasks' });
  assert.equal(first.command, 'go');
  assert.match(first.updated_at, /^\d{4}-\d{2}-\d{2}T/);
  const back = readRunState(dir);
  assert.deepEqual({ command: back.command, args: back.args, flags: back.flags, stage: back.stage, step: back.step }, {
    command: 'go', args: 'add login', flags: { auto: true }, stage: 'plan', step: 'draft tasks',
  });
  writeRunState(dir, { stage: 'implement', step: 'BE-001' });
  const merged = readRunState(dir);
  assert.equal(merged.stage, 'implement');
  assert.equal(merged.step, 'BE-001');
  assert.equal(merged.command, 'go', 'keys left out of the patch are kept');
  assert.equal(merged.args, 'add login');
  assert.ok(fs.existsSync(path.join(dir, 'engineering/.ai-eos/run.json')));
});

test('RUN-2: `aieos state run` writes the run state; without --stage it prints it (--json too)', () => {
  const dir = project();
  const w = aieos(dir, ['state', 'run', '--stage', 'implement', '--step', 'BE-002', '--command', 'go', '--args', 'add login', '--flags', '{"auto":true}', '--json']);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(w.json.stage, 'implement');
  assert.equal(readRunState(dir).args, 'add login');
  assert.deepEqual(readRunState(dir).flags, { auto: true });
  const p = aieos(dir, ['state', 'run', '--json']);
  assert.equal(p.code, 0, p.stderr);
  assert.equal(p.json.stage, 'implement');
  assert.equal(p.json.step, 'BE-002');
  assert.equal(aieos(dir, ['state', 'run', '--stage', 'verify', '--step', 'x', '--flags', 'not json']).code, 2, 'bad --flags is a usage error');
});

test('RUN-3: the checkpoint carries the run state and progress.md names the run', () => {
  const dir = project();
  writeRunState(dir, { command: 'go', args: 'add login', stage: 'implement', step: 'BE-002' });
  writeCheckpoint(dir, { trigger: 'auto', sessionId: 'sess-run' });
  const cp = latestCheckpoint(dir);
  assert.equal(cp.run.stage, 'implement');
  assert.equal(cp.run.step, 'BE-002');
  assert.match(fs.readFileSync(path.join(dir, 'engineering/progress.md'), 'utf8'), /Run: \/ai-eos:go add login, stage implement, step BE-002/);
});

test('RUN-4: after compact or resume an active run is injected into SessionStart context; after startup it is not', () => {
  const dir = project();
  setWorkflowState(dir, 'IN_PROGRESS');
  writeRunState(dir, { command: 'go', args: 'add login', flags: { auto: true }, stage: 'implement', step: 'BE-002' });
  const compact = sessionStart(dir, 'compact');
  assert.equal(compact.code, 0, compact.stderr);
  const ctx = compact.json.hookSpecificOutput.additionalContext;
  assert.match(ctx, /AI-EOS workflow context/, 'the status lines are kept');
  assert.match(ctx, /You are the AI-EOS orchestrator inside \/ai-eos:go add login \(flags \{"auto":true\}\), stage implement, step BE-002\. Reload the Skill ai-eos:implement and continue at that step, then run `aieos state get`\./);
  const resumed = sessionStart(dir, 'resume');
  assert.match(resumed.json.hookSpecificOutput.additionalContext, /You are the AI-EOS orchestrator inside/);
  const startup = sessionStart(dir, 'startup');
  assert.doesNotMatch(startup.json.hookSpecificOutput.additionalContext, /You are the AI-EOS orchestrator/);
});

test('RUN-5: no injection while the workflow is DRAFT or COMPLETED', () => {
  const dir = project();
  writeRunState(dir, { command: 'go', args: 'x', stage: 'plan', step: 'draft' });
  assert.doesNotMatch(sessionStart(dir, 'compact').json.hookSpecificOutput.additionalContext, /You are the AI-EOS orchestrator/, 'DRAFT');
  setWorkflowState(dir, 'COMPLETED');
  assert.doesNotMatch(sessionStart(dir, 'compact').json.hookSpecificOutput.additionalContext, /You are the AI-EOS orchestrator/, 'COMPLETED');
});

test('RUN-6: policy: `state run` is the orchestrator\'s (subagents are denied); run.json is an engine record', () => {
  const AIEOS = aieosScript();
  const ctx = (actor) => ({ actor, config: structuredClone(DEFAULTS), releaseApproved: false, aieosPath: AIEOS, root: toPosix(path.resolve('/repo-under-test')), toolName: 'Bash', relToRoot: () => null, currentBranch: () => 'x' });
  const main = actorOf(null, null);
  const engineer = actorOf('ai-eos:backend-engineer', 'b1');
  const cmd = `node "${AIEOS}" state run --stage implement --step BE-001`;
  assert.equal(evaluateCommand(cmd, ctx(main)).decision, 'allow');
  assert.equal(evaluateCommand(cmd, ctx(engineer)).decision, 'deny');
  assert.equal(evaluateCommand('echo x > engineering/.ai-eos/run.json', { ...ctx(engineer), relToRoot: () => 'engineering/.ai-eos/run.json' }).decision, 'deny');
});

test('RUN-7: run.json is git-ignored and removed by archive', () => {
  assert.ok(IGNORED.includes('run.json'));
  const dir = project();
  writeRunState(dir, { command: 'go', stage: 'plan', step: 'x' });
  const r = aieos(dir, ['archive', '--force', '--reason', 'test']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(readRunState(dir), null, 'a new workflow starts without the old run state');
});
