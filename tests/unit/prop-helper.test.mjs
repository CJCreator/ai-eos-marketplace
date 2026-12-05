// Self-test of tests/helpers/prop.mjs: determinism, the generators' ranges and alphabets, shrinking and the failure
// report (seed, shrunk counterexample).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  array, bool, chain, CHARS, constant, DEFAULT_SEED, filter, forAll, forAllAsync, int, map, oneOf, pick, record, sample,
  string, tuple, uniqueArray,
} from '../helpers/prop.mjs';

// The runner reads PROP_SEED / PROP_RUNS; these checks pin their own seed and run count.
function pinned(fn) {
  const saved = { seed: process.env.PROP_SEED, runs: process.env.PROP_RUNS, scale: process.env.PROP_RUNS_SCALE };
  delete process.env.PROP_SEED;
  delete process.env.PROP_RUNS;
  delete process.env.PROP_RUNS_SCALE;
  try {
    return fn();
  } finally {
    for (const [k, v] of [['PROP_SEED', saved.seed], ['PROP_RUNS', saved.runs], ['PROP_RUNS_SCALE', saved.scale]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('generators', () => {
  test('the same seed gives the same values; another seed gives others', () => {
    const arb = record({ n: int(-50, 50), s: string(), xs: array(bool()) });
    assert.deepEqual(sample(arb, 20, 7), sample(arb, 20, 7));
    assert.notDeepEqual(sample(arb, 20, 7), sample(arb, 20, 8));
  });

  test('int stays in its bounds; pick, oneOf, constant, tuple, map', () => {
    for (const n of sample(int(-3, 4), 300)) assert.ok(Number.isInteger(n) && n >= -3 && n <= 4);
    assert.deepEqual(new Set(sample(int(-3, 4), 300)), new Set([-3, -2, -1, 0, 1, 2, 3, 4]), 'every value is reachable');
    assert.deepEqual(new Set(sample(pick(['a', 'b']), 50)), new Set(['a', 'b']));
    assert.deepEqual(new Set(sample(oneOf(constant(1), constant(2)), 50)), new Set([1, 2]));
    for (const [a, b] of sample(tuple(int(0, 1), pick(['x'])), 20)) assert.ok([0, 1].includes(a) && b === 'x');
    for (const s of sample(map(int(0, 9), (n) => `#${n}`), 20)) assert.match(s, /^#\d$/);
  });

  test('string: length bounds; the default alphabet has whitespace, both separators, NUL and non-ASCII', () => {
    const all = sample(string({ minLength: 2, maxLength: 5 }), 400);
    for (const s of all) assert.ok([...s].length >= 2 && [...s].length <= 8, JSON.stringify(s)); // 'é' is two code points
    const seen = new Set(all.join(''));
    for (const c of [' ', '\t', '\n', '/', '\\', '\0', 'é', '中']) assert.ok(seen.has(c), `missing ${JSON.stringify(c)}`);
    assert.ok(CHARS.includes('😀'));
    assert.ok(sample(string({ chars: ['😀'], minLength: 3, maxLength: 3 }), 5).every((s) => s === '😀😀😀'), 'a surrogate pair stays whole');
  });

  test('array, uniqueArray, filter, chain', () => {
    for (const xs of sample(array(int(0, 3), { minLength: 1, maxLength: 4 }), 100)) assert.ok(xs.length >= 1 && xs.length <= 4);
    for (const xs of sample(uniqueArray(int(0, 20), { minLength: 3, maxLength: 6 }), 100)) assert.equal(new Set(xs).size, xs.length);
    for (const n of sample(filter(int(0, 100), (x) => x % 2 === 0), 50)) assert.equal(n % 2, 0);
    for (const xs of sample(chain(int(1, 3), (n) => array(constant(n), { minLength: n, maxLength: n })), 30)) assert.ok(xs.every((x) => x === xs.length));
  });
});

describe('forAll', () => {
  test('a property that holds runs `runs` times and reports the seed', () => {
    let calls = 0;
    const r = pinned(() => forAll(int(0, 10), () => { calls++; }, { runs: 37 }));
    assert.deepEqual(r, { runs: 37, seed: DEFAULT_SEED });
    assert.equal(calls, 37);
  });

  test('PROP_SEED and PROP_RUNS override the options', () => {
    const saved = { seed: process.env.PROP_SEED, runs: process.env.PROP_RUNS };
    process.env.PROP_SEED = '99';
    process.env.PROP_RUNS = '5';
    try {
      assert.deepEqual(forAll(int(0, 1), () => true, { runs: 50, seed: 1 }), { runs: 5, seed: 99 });
    } finally {
      for (const [k, v] of [['PROP_SEED', saved.seed], ['PROP_RUNS', saved.runs]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('a failing int property is shrunk to the boundary, and the message names the seed', () => {
    try {
      pinned(() => forAll(int(0, 1000), (n) => n < 137, { runs: 200, name: 'small' }));
      assert.fail('expected a failure');
    } catch (e) {
      assert.equal(e.counterexample, 137);
      assert.equal(e.seed, DEFAULT_SEED);
      assert.match(e.message, /Property "small" failed on run \d+ \(seed 20261205; re-run with PROP_SEED=20261205\)/);
      assert.match(e.message, /Counterexample \(shrunk in \d+ step\(s\)\): 137/);
    }
  });

  test('arrays shrink to the shortest failing list and strings to the shortest failing string', () => {
    try {
      pinned(() => forAll(array(int(0, 50), { maxLength: 20 }), (xs) => xs.reduce((a, b) => a + b, 0) < 60, { runs: 300 }));
      assert.fail('expected a failure');
    } catch (e) {
      assert.equal(e.counterexample.reduce((a, b) => a + b, 0) >= 60, true);
      assert.ok(e.counterexample.length <= 2, `shrunk to ${JSON.stringify(e.counterexample)}`);
    }
    try {
      pinned(() => forAll(string({ maxLength: 30 }), (s) => !s.includes('\\'), { runs: 300 }));
      assert.fail('expected a failure');
    } catch (e) {
      assert.equal(e.counterexample, '\\');
    }
  });

  test('a thrown assertion counts as a failure and is kept as the cause', () => {
    try {
      pinned(() => forAll(record({ a: int(0, 9), b: bool() }), ({ a }) => assert.ok(a < 5, 'a too big'), { runs: 100 }));
      assert.fail('expected a failure');
    } catch (e) {
      assert.deepEqual(e.counterexample, { a: 5, b: false });
      assert.match(e.message, /Failure: a too big/);
    }
  });

  test('forAllAsync awaits the property and shrinks the same way', async () => {
    const saved = process.env.PROP_SEED;
    delete process.env.PROP_SEED;
    try {
      await assert.rejects(forAllAsync(int(0, 100), async (n) => { await null; return n < 10; }, { runs: 100 }), (e) => e.counterexample === 10);
    } finally {
      if (saved !== undefined) process.env.PROP_SEED = saved;
    }
  });
});
