// PAR-12: `parallel_checks: "auto"` resolves to max(2, min(8, cpus − 1)); a number wins; anything
// invalid resolves as auto. `check run-many --json` reports the resolved number as `parallel`.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { cpuCount, resolveParallelChecks } from '../../plugins/ai-eos/scripts/lib/parallelism.mjs';
import { aieos, cleanup, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

describe('resolveParallelChecks (PAR-12)', () => {
  test('auto stays within [2, 8] for any CPU count', () => {
    for (const cpus of [1, 2, 3, 4, 5, 8, 9, 10, 16, 64, 256]) {
      const n = resolveParallelChecks('auto', cpus);
      assert.ok(n >= 2 && n <= 8, `${cpus} cpus → ${n}`);
      assert.equal(n, Math.max(2, Math.min(8, cpus - 1)));
    }
    assert.equal(resolveParallelChecks('auto', 1), 2);
    assert.equal(resolveParallelChecks('auto', 4), 3);
    assert.equal(resolveParallelChecks('auto', 32), 8);
    const host = resolveParallelChecks('auto');
    assert.equal(host, Math.max(2, Math.min(8, cpuCount() - 1)));
  });

  test('a number wins (at least 1)', () => {
    assert.equal(resolveParallelChecks(1, 32), 1);
    assert.equal(resolveParallelChecks(12, 2), 12);
    assert.equal(resolveParallelChecks(3, 64), 3);
    assert.equal(resolveParallelChecks(0, 64), 1);
    assert.equal(resolveParallelChecks('5', 64), 5);
  });

  test('undefined or invalid values resolve as auto', () => {
    for (const v of [undefined, null, 'fast', '', NaN, {}, [], true]) {
      assert.equal(resolveParallelChecks(v, 6), 5, String(v));
      assert.equal(resolveParallelChecks(v, 1), 2, String(v));
    }
  });
});

describe('check run-many reports the resolved parallelism', () => {
  const project = (config) => {
    const dir = tempProject(null);
    dirs.push(dir);
    write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false, ...config });
    write(dir, 'engineering/requirements.md', '# Requirements\n\n## REQ-001 — Thing\n\n| Field | Value |\n|---|---|\n| Status | approved |\n');
    write(dir, 'engineering/.ai-eos/tasks.json', {
      schema_version: 1, plan_id: 'PLAN-001',
      tasks: [{
        task_id: 'BE-001', requirement_ids: ['REQ-001'], title: 'BE', description: 'Implement BE.', agent: 'backend-engineer', priority: 'high',
        depends_on: [], files_owned: ['src/**'], acceptance_criteria: ['It works'], expected_outputs: ['code'], complexity: 'S', status: 'PENDING',
        validation: [
          { check_id: 'CHK-AA', name: 'aa', command: 'node -e "process.exit(0)"', category: 'unit' },
          { check_id: 'CHK-BB', name: 'bb', command: 'node -e "process.exit(0)"', category: 'unit' },
        ],
      }],
    });
    return dir;
  };

  test('a configured number is used as-is', () => {
    const dir = project({ parallel_checks: 3 });
    const r = aieos(dir, ['check', 'run-many', 'CHK-AA', 'CHK-BB', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.parallel, 3);
    assert.match(aieos(dir, ['check', 'run-many', 'CHK-AA', 'CHK-BB']).stdout, /up to 3 in parallel/);
  });

  test('the default and "auto" resolve within [2, 8]; --serial is 1', () => {
    for (const config of [{}, { parallel_checks: 'auto' }]) {
      const dir = project(config);
      const r = aieos(dir, ['check', 'run-many', 'CHK-AA', 'CHK-BB', '--json']);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.ok(r.json.parallel >= 2 && r.json.parallel <= 8, JSON.stringify(r.json));
      assert.equal(aieos(dir, ['check', 'run-many', 'CHK-AA', '--serial', '--json']).json.parallel, 1);
    }
  });
});
