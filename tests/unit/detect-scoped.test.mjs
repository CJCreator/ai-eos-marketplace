// Candidate checks from `aieos detect` carry what a scoped run needs (1.12.0): paths for every check, test_glob for the
// unit checks, and a scoped_command only where a runner can take test files directly (root packages, {files} placeholder).
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { detect } from '../../plugins/ai-eos/scripts/lib/detect.mjs';
import { cleanup, FIXTURES, tempDir, write } from '../helpers/env.mjs';
import path from 'node:path';

const dirs = [];
after(() => dirs.forEach(cleanup));
const scratch = (files) => {
  const dir = tempDir('aieos-detect-scoped-');
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  return dir;
};
const byId = (d) => Object.fromEntries(d.candidate_checks.map((c) => [c.check_id, c]));

describe('detect: candidate checks for scoped runs', () => {
  test('node-web fixture: the unit check runs node --test on given files; every check has paths', () => {
    const d = detect(path.join(FIXTURES, 'node-web'));
    const checks = byId(d);
    const unit = checks['CHK-NODE-UNIT'];
    assert.equal(unit.scoped_command, 'node --test {files}');
    assert.deepEqual(unit.test_glob, ['**/*.test.{js,mjs,cjs,jsx,ts,tsx}', '**/*.spec.{js,mjs,cjs,jsx,ts,tsx}', '**/__tests__/**']);
    assert.deepEqual(unit.paths, ['**'], 'a package at the root covers the whole tree');
    const lint = checks['CHK-NODE-LINT'];
    assert.deepEqual(lint.paths, ['**']);
    assert.equal(lint.test_glob, undefined, 'only test checks carry test_glob');
    assert.equal(lint.scoped_command, undefined);
    for (const c of d.candidate_checks) assert.ok(Array.isArray(c.paths) && c.paths.length, `${c.check_id} has paths`);
  });

  test('python-service fixture (unittest): test_glob for the unit check, no scoped command it cannot run', () => {
    const d = detect(path.join(FIXTURES, 'python-service'));
    const checks = byId(d);
    assert.match(checks['CHK-PY-UNIT'].command, /-m unittest discover/);
    assert.deepEqual(checks['CHK-PY-UNIT'].test_glob, ['**/test_*.py', '**/*_test.py']);
    assert.equal(checks['CHK-PY-UNIT'].scoped_command, undefined, 'unittest is not given files here');
    assert.deepEqual(checks['CHK-PY-UNIT'].paths, ['**']);
    assert.equal(checks['CHK-PY-BUILD'].test_glob, undefined);
  });

  test('a root package with vitest or jest: scoped commands that take the files', () => {
    const vitest = detect(scratch({
      'package.json': JSON.stringify({ name: 'v', scripts: { test: 'vitest run' }, devDependencies: { vitest: '1.0.0' } }),
    }));
    assert.equal(byId(vitest)['CHK-NODE-UNIT'].scoped_command, 'npx vitest run {files}');
    const jest = detect(scratch({
      'package.json': JSON.stringify({ name: 'j', scripts: { test: 'jest' }, devDependencies: { jest: '29.0.0' } }),
    }));
    assert.equal(byId(jest)['CHK-NODE-UNIT'].scoped_command, 'npx jest --runTestsByPath {files}');
  });

  test('a package in a subdirectory gets test_glob and paths, but no scoped command (its file paths are root relative)', () => {
    const d = detect(scratch({
      'packages/web/package.json': JSON.stringify({ name: 'web', scripts: { test: 'vitest run' }, devDependencies: { vitest: '1.0.0' } }),
    }));
    const unit = d.candidate_checks.find((c) => c.category === 'unit');
    assert.equal(unit.source, 'packages/web/package.json scripts.test');
    assert.deepEqual(unit.paths, ['packages/web/**']);
    assert.ok(unit.test_glob.includes('**/*.test.{js,mjs,cjs,jsx,ts,tsx}'));
    assert.equal(unit.scoped_command, undefined);
  });

  test('a pytest project: python -m pytest with the files; Go, Rust and .NET get paths and test_glob only', () => {
    const py = detect(scratch({
      'pyproject.toml': '[project]\nname = "p"\n[project.optional-dependencies]\ntest = ["pytest"]\n',
      'pkg/test_core.py': 'def test_x():\n    pass\n',
    }));
    const unit = byId(py)['CHK-PY-UNIT'];
    assert.match(unit.command, /-m pytest -q$/);
    assert.match(unit.scoped_command, /-m pytest -q \{files\}$/);
    assert.deepEqual(unit.test_glob, ['**/test_*.py', '**/*_test.py']);

    const go = byId(detect(scratch({ 'go.mod': 'module example.com/m\n', 'main.go': 'package main\n' })))['CHK-GO-UNIT'];
    assert.deepEqual(go.test_glob, ['**/*_test.go']);
    assert.deepEqual(go.paths, ['**']);
    assert.equal(go.scoped_command, undefined, 'go test takes packages, not files: a scoped Go run would not match its files');

    const rust = byId(detect(scratch({ 'Cargo.toml': '[package]\nname = "r"\n' })))['CHK-RUST-UNIT'];
    assert.deepEqual(rust.test_glob, ['**/tests/**/*.rs']);
    assert.equal(rust.scoped_command, undefined);

    const dotnet = byId(detect(scratch({ 'App.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>\n' })))['CHK-DOTNET-UNIT'];
    assert.deepEqual(dotnet.test_glob, ['**/*Tests.cs', '**/*Test.cs', '**/*.Tests/**/*.cs']);
    assert.equal(dotnet.scoped_command, undefined);
  });

  test('every scoped command contains the {files} placeholder the check schema requires', () => {
    const d = detect(scratch({
      'package.json': JSON.stringify({ name: 'v', scripts: { test: 'vitest run' }, devDependencies: { vitest: '1.0.0' } }),
      'pyproject.toml': '[project]\nname = "p"\n[project.optional-dependencies]\ntest = ["pytest"]\n',
      'pkg/test_core.py': 'def test_x():\n    pass\n',
    }));
    const scoped = d.candidate_checks.filter((c) => c.scoped_command);
    assert.ok(scoped.length >= 2, 'the node and python unit checks are scoped');
    for (const c of scoped) assert.match(c.scoped_command, /\{files\}/, c.check_id);
  });
});
