// Unit tests: failure signatures (lib/failsig.mjs): one parser sample per runner, the generic fallback, and a hash that
// stays the same when only timings, timestamps, addresses or temp paths change.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureSignature, normalizeOutput, cleanTestName } from '../../plugins/ai-eos/scripts/lib/failsig.mjs';

test('node:test spec reporter: failing test names and the test file, durations removed', () => {
  const out = [
    '▶ math',
    '  ✔ adds (0.4ms)',
    '  ✖ subtracts numbers (1.2ms)',
    '✖ failing tests:',
    '',
    'test at tests/unit/math.test.mjs:4:1',
    "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    'ℹ fail 1',
  ].join('\n');
  const sig = failureSignature(out, { command: 'node --test tests/unit' });
  assert.equal(sig.runner, 'node');
  assert.deepEqual(sig.tests, ['subtracts numbers']);
  assert.deepEqual(sig.files, ['tests/unit/math.test.mjs']);
  assert.match(sig.hash, /^[0-9a-f]{64}$/);
});

test('TAP: "not ok N - name" lines, directives stripped, duplicates collapsed', () => {
  const out = 'TAP version 13\nok 1 - adds\nnot ok 2 - subtracts # TODO later\nnot ok 3 - divides\nnot ok 3 - divides\n# fail 2\n';
  const sig = failureSignature(out, {});
  assert.equal(sig.runner, 'node');
  assert.deepEqual(sig.tests, ['divides', 'subtracts']);
});

test('jest: "●" headers name the failing tests with their suite; FAIL lines name the files', () => {
  const out = [
    'PASS src/other.test.js',
    'FAIL src/math.test.js',
    '  math',
    '    ✓ adds (2 ms)',
    '    ✕ subtracts (5 ms)',
    '',
    '  ● math › subtracts',
    '',
    '    expect(received).toBe(3)',
    '',
    '  ● Console',
    '    log output here',
    'Tests:       1 failed, 1 passed, 2 total',
  ].join('\n');
  const sig = failureSignature(out, { command: 'npx jest' });
  assert.equal(sig.runner, 'jest');
  assert.deepEqual(sig.tests, ['math › subtracts']);
  assert.deepEqual(sig.files, ['src/math.test.js']);
});

test('vitest: "FAIL file > suite > test" lines and the "×" marker', () => {
  const out = ' ✓ tests/b.test.ts (2)\n × tests/a.test.ts > adds > handles zero 3ms\n FAIL  tests/a.test.ts > adds > handles zero\nAssertionError: expected 1 to be 2\n';
  const sig = failureSignature(out, { command: 'npx vitest run' });
  assert.equal(sig.runner, 'jest');
  assert.deepEqual(sig.tests, ['adds > handles zero']);
  assert.deepEqual(sig.files, ['tests/a.test.ts']);
});

test('pytest: "FAILED path::test" short summary lines', () => {
  const out = [
    '=================== short test summary info ===================',
    'FAILED tests/test_b.py::test_two - KeyError: 3',
    'FAILED tests/test_a.py::test_one',
    '============== 2 failed, 4 passed in 0.12s ==============',
  ].join('\n');
  const sig = failureSignature(out, { command: 'python -m pytest -q' });
  assert.equal(sig.runner, 'pytest');
  assert.deepEqual(sig.tests, ['tests/test_a.py::test_one', 'tests/test_b.py::test_two']);
  assert.deepEqual(sig.files, ['tests/test_a.py', 'tests/test_b.py']);
});

test('go: "--- FAIL: TestName" lines, subtests included, package named', () => {
  const out = '=== RUN   TestAdd\n--- FAIL: TestAdd (0.00s)\n    --- FAIL: TestAdd/negative (0.00s)\n    add_test.go:12: got 1 want 2\nFAIL\texample.com/calc\t0.213s\n';
  const sig = failureSignature(out, { command: 'go test ./...' });
  assert.equal(sig.runner, 'go');
  assert.deepEqual(sig.tests, ['TestAdd', 'TestAdd/negative']);
  assert.deepEqual(sig.files, ['example.com/calc']);
});

test('cargo: "test name ... FAILED" and the panicking source file', () => {
  const out = 'running 2 tests\ntest tests::adds ... ok\ntest tests::divides ... FAILED\n\nfailures:\n\n---- tests::divides stdout ----\nthread \'tests::divides\' panicked at src/lib.rs:10:5:\nassertion failed\n';
  const sig = failureSignature(out, { command: 'cargo test' });
  assert.equal(sig.runner, 'cargo');
  assert.deepEqual(sig.tests, ['tests::divides']);
  assert.deepEqual(sig.files, ['src/lib.rs']);
});

test('dotnet: "Failed Name [time]" lines, not the "Failed!" summary', () => {
  const out = '  Failed MyTests.Calc.Adds [5 ms]\n  Error Message:\n   Assert.Equal() Failure\n   at MyTests.Calc.Adds() in /src/CalcTests.cs:line 12\n\nFailed!  - Failed: 1, Passed: 4, Skipped: 0, Total: 5\n';
  const sig = failureSignature(out, { command: 'dotnet test' });
  assert.equal(sig.runner, 'dotnet');
  assert.deepEqual(sig.tests, ['MyTests.Calc.Adds']);
  assert.deepEqual(sig.files, ['/src/CalcTests.cs']);
});

test('generic fallback: no names, the last 30 non-empty lines are the excerpt', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const sig = failureSignature(lines.join('\n\n'), { command: 'make verify' });
  assert.equal(sig.runner, 'generic');
  assert.deepEqual(sig.tests, []);
  assert.deepEqual(sig.files, []);
  assert.equal(sig.excerpt.length, 30);
  assert.equal(sig.excerpt[0], 'line 11');
  assert.equal(sig.excerpt.at(-1), 'line 40');
  assert.match(sig.hash, /^[0-9a-f]{64}$/);
});

test('the command decides which parser is tried first when two readings are possible', () => {
  // A "✖" line reads as node:test, but a command that names jest is read as jest, which finds nothing and falls back.
  const out = '  ✖ adds (3ms)\n';
  assert.equal(failureSignature(out, { command: 'node --test' }).runner, 'node');
  assert.equal(failureSignature(out, { command: 'npx jest' }).runner, 'node');
});

test('hash is stable across durations, timestamps, addresses and temp paths', () => {
  const run = (t, stamp, addr, tmp) => [
    `not ok 1 - adds numbers (${t}ms)`,
    `  at ${stamp} started`,
    `  pointer ${addr}`,
    `  fixture ${tmp}`,
    '# fail 1',
  ].join('\n');
  const a = failureSignature(run(3, '2026-03-01T10:00:00.123Z', '0x7f3a9c001234', '/tmp/aieos-node-web-AbC123/x.txt'), { command: 'node --test' });
  const b = failureSignature(run(412, '2026-11-05T23:59:59.999Z', '0x1d00aa77ffee', '/tmp/aieos-node-web-zZ9yy8/x.txt'), { command: 'node --test' });
  assert.equal(a.hash, b.hash);
  assert.deepEqual(a.tests, ['adds numbers']);
});

test('hash changes when a different test fails', () => {
  const one = failureSignature('not ok 1 - adds\n', {});
  const two = failureSignature('not ok 1 - subtracts\n', {});
  assert.notEqual(one.hash, two.hash);
});

test('normalizeOutput replaces the values that change between runs and strips colour codes', () => {
  const text = '\u001b[31mFAIL\u001b[0m at 12:30:01.5 took 1.25s on 2026-01-02T03:04:05Z in /var/folders/ab/T/x';
  const norm = normalizeOutput(text);
  assert.equal(norm, 'FAIL at <time> took <duration> on <timestamp> in <tmp>');
  assert.equal(cleanTestName('adds   now (<duration>)'), 'adds now');
  assert.equal(cleanTestName('adds (<duration>) now'), 'adds (<duration>) now', 'only a trailing duration is removed');
});
