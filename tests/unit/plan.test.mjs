// Plan validation matrix and wave scheduling.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { computeWaves } from '../../plugins/ai-eos/scripts/lib/plan.mjs';
import { aieos, cleanup, read, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const REQS = `# Requirements\n\n## REQ-001 — Health endpoint\n| Field | Value |\n|---|---|\n| Status | approved |\n\n## REQ-002 — Status badge\n| Field | Value |\n|---|---|\n| Status | approved |\n`;

export function task(id, agent, overrides = {}) {
  return {
    task_id: id, requirement_ids: ['REQ-001'], title: `Task ${id}`, description: 'Implement the thing as specified.',
    agent, priority: 'high', depends_on: [], files_owned: [`src/${id.toLowerCase()}/**`], acceptance_criteria: ['It works as specified'],
    validation: [{ check_id: 'CHK-UNIT', name: 'unit tests', command: 'npm test', category: 'unit' }],
    expected_outputs: ['code and tests'], complexity: 'S', status: 'PENDING', ...overrides,
  };
}

function project(tasks, reqs = REQS) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/requirements.md', reqs);
  write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks });
  return dir;
}

function check(tasks, reqs) {
  const r = aieos(project(tasks, reqs), ['plan', 'check', '--json']);
  return r.json;
}

test('valid plan with independent FE/BE tasks runs them in one wave', () => {
  const r = check([
    task('BE-001', 'backend-engineer', { files_owned: ['src/server/**', 'test/api*.test.js'] }),
    task('FE-001', 'frontend-engineer', { requirement_ids: ['REQ-002'], files_owned: ['src/frontend/**', 'public/**', 'test/render*.test.js'] }),
  ]);
  assert.equal(r.ok, true, r.errors.join('\n'));
  assert.deepEqual(r.waves, [['BE-001', 'FE-001']]);
});

test('plan check catches structural errors', () => {
  const r = check([
    task('BE-001', 'backend-engineer', { depends_on: ['BE-009'] }),
    task('BE-002', 'backend-engineer', { depends_on: ['BE-003'], requirement_ids: ['REQ-077'] }),
    task('BE-003', 'backend-engineer', { depends_on: ['BE-002'], files_owned: [] }),
    task('QA-001', 'code-reviewer', { files_owned: ['src/**'], validation: [], status: 'READY' }),
    task('FE-001', 'frontend-engineer', { files_owned: ['.env'], validation: [{ check_id: 'CHK-UNIT', name: 'unit', command: 'yarn test', category: 'unit' }] }),
  ]);
  const text = r.errors.join('\n');
  assert.equal(r.ok, false);
  for (const expected of [
    'depends on unknown task BE-009', 'REQ-077, which is not defined', 'owns no files', 'is read-only but owns src/**',
    'no validation commands', 'planned tasks must be PENDING', 'claims protected path .env', 'conflicting commands',
    'Dependency cycle', 'REQ-002 (Status badge) is not covered',
  ]) {
    assert.ok(text.includes(expected), `missing error: ${expected}\n${text}`);
  }
});

test('schema violations are reported', () => {
  const r = check([{ task_id: 'bad id', agent: 'wizard' }]);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('tasks.json')));
});

test('overlapping ownership is serialized into later waves', () => {
  const { waves, serialized } = computeWaves([
    task('A-001', 'backend-engineer', { files_owned: ['src/**'] }),
    task('B-001', 'frontend-engineer', { files_owned: ['src/ui/**'], priority: 'low' }),
    task('C-001', 'qa-engineer', { files_owned: ['test/**'], depends_on: ['A-001'] }),
  ]);
  // C-001 (high) sorts before B-001 (low) within the second wave.
  assert.deepEqual(waves, [['A-001'], ['C-001', 'B-001']]);
  assert.deepEqual(serialized, [{ task: 'B-001', conflicts_with: 'A-001' }]);
});

test('files_deleted must stay inside the task ownership and is rendered in plan.md', () => {
  const ONE = '# Requirements\n\n## REQ-001 — Health endpoint\n| Field | Value |\n|---|---|\n| Status | approved |\n';
  const ok = check([task('BE-001', 'backend-engineer', { files_owned: ['src/server/**'], files_deleted: ['src/server/legacy.js'] })], ONE);
  assert.equal(ok.ok, true, ok.errors.join('\n'));
  const bad = check([task('BE-001', 'backend-engineer', { files_owned: ['src/server/**'], files_deleted: ['src/frontend/app.js'] })], ONE);
  assert.ok(bad.errors.some((e) => /files_deleted src\/frontend\/app\.js is not inside/.test(e)), bad.errors.join('\n'));
  const dir = project([task('BE-001', 'backend-engineer', { files_owned: ['src/server/**', 'package.json'], files_deleted: ['src/server/legacy.js'] })], ONE);
  aieos(dir, ['plan', 'render']);
  const md = read(dir, 'engineering/plan.md');
  assert.match(md, /Deletions approved with this plan:\*\*\n- 🗑 BE-001 deletes `src\/server\/legacy\.js`/);
  assert.match(md, /Sensitive \(P2\) changes approved with this plan:\*\*\n- ⚑ BE-001 changes `package\.json`/);
});

test('an ownership glob whose directory does not exist is a warning, not an error', () => {
  const ONE = '# Requirements\n\n## REQ-001 — Health endpoint\n| Field | Value |\n|---|---|\n| Status | approved |\n';
  const r = check([task('BE-001', 'backend-engineer', { files_owned: ['src/sever/**', 'src/server/**'] })], ONE);
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => /src\/sever\/ does not exist yet/.test(w)), r.warnings.join('\n'));
  assert.ok(!r.warnings.some((w) => /src\/server\//.test(w)));
});
