// Model routing: per-agent defaults, complexity routing, sensitive/critical floor, recovery escalation, config overrides.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { agentModels, recoveryLevel, resolveModel } from '../../plugins/ai-eos/scripts/lib/models.mjs';

const cfg = (models = {}, extra = {}) => ({ ...structuredClone(DEFAULTS), ...extra, models: { ...structuredClone(DEFAULTS.models), ...models } });
const task = (complexity, extra = {}) => ({ task_id: 'BE-001', complexity, priority: 'medium', ...extra });
const m = (config, p) => resolveModel(config, p).model;

test('judgment-heavy agents get the strongest model, extraction agents a fast one', () => {
  const a = agentModels(cfg());
  assert.equal(a['code-reviewer'].model, 'opus');
  assert.equal(a['security-engineer'].model, 'opus');
  assert.equal(a['architecture-analyst'].model, 'opus');
  assert.equal(a['repository-analyst'].model, 'sonnet');
  assert.equal(a['requirement-analyst'].model, 'sonnet');
});

test('implementation tasks are routed by complexity', () => {
  assert.equal(m(cfg(), { agent: 'backend-engineer', task: task('XS') }), 'haiku');
  assert.equal(m(cfg(), { agent: 'frontend-engineer', task: task('S') }), 'sonnet');
  assert.equal(m(cfg(), { agent: 'qa-engineer', task: task('M') }), 'sonnet');
  assert.equal(m(cfg(), { agent: 'backend-engineer', task: task('L') }), 'opus');
  assert.equal(m(cfg(), { agent: 'backend-engineer' }), 'sonnet', 'no task: agent default');
});

test('P2 and critical tasks are raised to the sensitive minimum', () => {
  assert.equal(m(cfg(), { agent: 'backend-engineer', task: task('XS', { permission_level: 'P2' }) }), 'opus');
  assert.equal(m(cfg(), { agent: 'frontend-engineer', task: task('S', { priority: 'critical' }) }), 'opus');
  assert.equal(m(cfg({ sensitive_min: null }), { agent: 'backend-engineer', task: task('S', { permission_level: 'P2' }) }), 'sonnet');
  assert.match(resolveModel(cfg(), { agent: 'backend-engineer', task: task('S', { permission_level: 'P2' }) }).reason, /P2 sensitive/);
});

test('each failed correction escalates one step, capped at opus', () => {
  const p = (level) => m(cfg(), { agent: 'backend-engineer', task: task('XS'), recoveryLevel: level });
  assert.deepEqual([0, 1, 2, 3].map(p), ['haiku', 'sonnet', 'opus', 'opus']);
  assert.equal(m(cfg({ escalate_on_recovery: false }), { agent: 'backend-engineer', task: task('XS'), recoveryLevel: 2 }), 'haiku');
});

test('recovery level counts open items of the task and their failed attempts', () => {
  const recovery = { items: [
    { status: 'OPEN', task_ids: ['BE-001'], attempts: [] },
    { status: 'OPEN', task_ids: ['FE-001'], attempts: [{ verdict: 'FAIL' }, { verdict: 'FAIL' }] },
    { status: 'RESOLVED', task_ids: ['BE-001'], attempts: [{ verdict: 'FAIL' }, { verdict: 'PASS' }] },
  ] };
  assert.equal(recoveryLevel(recovery, 'BE-001'), 1);
  assert.equal(recoveryLevel(recovery, 'FE-001'), 3);
  assert.equal(recoveryLevel(recovery, 'QA-001'), 0);
});

test('config overrides: per-agent model, complexity table, disabled routing, regulated reviews', () => {
  assert.equal(m(cfg({ agents: { 'code-reviewer': 'sonnet' } }), { agent: 'code-reviewer' }), 'sonnet');
  assert.equal(m(cfg({ agents: { 'backend-engineer': 'fable' } }), { agent: 'backend-engineer', task: task('XS') }), 'fable', 'explicit agent model wins over complexity');
  assert.equal(m(cfg({ by_complexity: { XS: 'sonnet' } }), { agent: 'backend-engineer', task: task('XS') }), 'sonnet');
  assert.equal(m(cfg({ enabled: false }), { agent: 'code-reviewer' }), 'inherit');
  assert.equal(m(cfg({ agents: { 'security-engineer': 'sonnet' } }, { regulated: true }), { agent: 'security-engineer' }), 'opus');
  assert.equal(m(cfg({ agents: { 'backend-engineer': 'claude-custom-id' } }), { agent: 'backend-engineer', recoveryLevel: 2 }), 'claude-custom-id', 'full IDs are never laddered');
});

test('reviewer models follow the size and sensitivity of the diff', async () => {
  const { reviewModels } = await import('../../plugins/ai-eos/scripts/lib/models.mjs');
  const pick = (config, diff) => Object.fromEntries(Object.entries(reviewModels(config, diff)).map(([a, r]) => [a, r.model]));
  const all = (model) => ({ 'code-reviewer': model, 'security-engineer': model, 'architecture-analyst': model });
  assert.deepEqual(pick(cfg(), { lines: 40, sensitive: [] }), all('sonnet'), 'small diff: faster reviewers');
  assert.deepEqual(pick(cfg(), { lines: 400, sensitive: [] }), all('opus'), 'large diff');
  assert.deepEqual(pick(cfg(), { lines: 5, sensitive: ['package.json'] }), all('opus'), 'sensitive file');
  assert.deepEqual(pick(cfg({ review_small_diff_lines: 0 }), { lines: 5, sensitive: [] }), all('opus'), 'disabled');
  assert.equal(pick(cfg({ agents: { 'code-reviewer': 'fable' } }), { lines: 5, sensitive: [] })['code-reviewer'], 'fable', 'explicit agent model wins');
  const regulated = pick(cfg({}, { regulated: true }), { lines: 5, sensitive: [] });
  assert.equal(regulated['security-engineer'], 'opus');
  assert.equal(regulated['code-reviewer'], 'opus');
  assert.equal(regulated['architecture-analyst'], 'sonnet');
});

test('an invalid report or a failed agent steps the next dispatch up one model', () => {
  const recovery = { items: [] };
  assert.equal(recoveryLevel(recovery, 'BE-001', { tasks: { 'BE-001': { state: 'IN_PROGRESS', report_invalid: true } } }), 1);
  assert.equal(recoveryLevel(recovery, 'BE-001', { tasks: { 'BE-001': { state: 'FAILED' } } }), 1);
  assert.equal(recoveryLevel(recovery, 'BE-001', { tasks: { 'BE-001': { state: 'REPORTED', report_invalid: false } } }), 0);
  const open = { items: [{ status: 'OPEN', task_ids: ['BE-001'], attempts: [{ verdict: 'FAIL' }] }] };
  assert.equal(recoveryLevel(open, 'BE-001', { tasks: { 'BE-001': { state: 'FAILED' } } }), 3);
  assert.equal(m(cfg(), { agent: 'backend-engineer', task: task('XS'), recoveryLevel: 1 }), 'sonnet');
});
