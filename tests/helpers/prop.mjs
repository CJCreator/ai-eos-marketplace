// Property-based testing for this repository's tests: seeded generators ("arbitraries"), a runner that checks a
// property over many generated inputs, and shrinking of a failing input to a small one. No dependencies; nothing here
// knows about AI-EOS, so any plugin's tests can use it.
//
// API
//   forAll(arb, fn, { runs = 100, seed, name, shrinkBudget = 2000 }) -> { runs, seed }             (synchronous)
//     Generates `runs` values from `arb` and calls fn(value, { run, seed }). The property fails when fn throws
//     (an assert) or returns false. On failure the input is shrunk (smaller ints, shorter arrays and strings, earlier
//     pick/oneOf choices) as long as the property keeps failing, and an Error is thrown whose message names the seed,
//     the run, the shrunk counterexample, the original one and the failure; err.counterexample, err.original and
//     err.seed carry the values. Shrinking re-runs fn, so fn must not depend on state an earlier call left behind
//     (reset a temp workspace at the start of fn, not at the end).
//   forAllAsync(arb, fn, opts) -> Promise                same, for an async fn (awaited one call at a time).
//   Seed: env PROP_SEED when set (any integer), else opts.seed, else DEFAULT_SEED. Every run of a property draws from
//     one stream seeded with it, so a failure is reproduced by re-running the file with PROP_SEED=<the seed shown>.
//     env PROP_RUNS=<n> overrides the run count of every property (for a deep local run); PROP_RUNS_SCALE=<x>
//     multiplies it instead.
//
//   Arbitraries. An arbitrary is { generate(rnd) -> tree } where a tree is { value, shrinks() -> iterable of trees }
//   (a lazy rose tree: shrinking follows the structure the value was built from, so map() shrinks for free).
//     int(min, max)                    an integer in [min, max]; shrinks toward 0 (or the bound nearest to 0).
//     nat(max)                         int(0, max).
//     bool()                           shrinks to false.
//     constant(v)                      always v.
//     pick(values)                     one of `values` (an array); shrinks toward values[0].
//     oneOf(...arbs)                   a value of one of `arbs` (chosen uniformly); shrinks toward arbs[0]'s values.
//     weighted([[w, arb], ...])        like oneOf with weights.
//     string({ minLength = 0, maxLength = 12, chars = CHARS })
//                                      `chars` is a string or an array of strings (one element = one character,
//                                      so a surrogate pair stays whole). The default CHARS has ASCII letters and
//                                      digits, whitespace (space, tab, newline, CR), both path separators, NUL, dots,
//                                      dashes and non-ASCII (é, ß, 中, an emoji, a combining accent).
//                                      Shrinks to shorter strings and toward chars[0].
//     array(arb, { minLength = 0, maxLength = 8 })   shrinks by dropping elements, then by shrinking elements.
//     uniqueArray(arb, { minLength, maxLength, key = (v) => v })   no two elements with the same key.
//     record({ key: arb, ... })        an object with one generated value per key; shrinks field by field.
//     tuple(...arbs)                   an array with one value per arb.
//     map(arb, fn)                     fn(value) of arb's value; shrinks through arb.
//     filter(arb, pred)                only values with pred(value); retries generation (100 tries) and drops
//                                      shrink candidates that fail pred.
//     chain(arb, fn)                   dependent generation: fn(value) returns the arbitrary to draw from next.
//                                      Shrinks the inner value only (the outer one is kept).
//   Alphabets: CHARS (the default above), LOWER, ALNUM, SEPARATORS ('/' and '\\').
//   sample(arb, n = 10, seed = DEFAULT_SEED) -> [values]   for looking at what an arbitrary produces.
//   mulberry32(seed) is the PRNG (re-exported from explore.mjs). rnd() returns a float in [0, 1).
//
// Example
//   import { array, forAll, int } from '../helpers/prop.mjs';
//   test('sort is idempotent', () => {
//     forAll(array(int(-5, 5)), (xs) => {
//       const once = [...xs].sort((a, b) => a - b);
//       assert.deepEqual([...once].sort((a, b) => a - b), once);
//     }, { runs: 200 });
//   });
import { inspect } from 'node:util';
import { mulberry32 } from './explore.mjs';

export { mulberry32 };

export const DEFAULT_SEED = 20261205;
export const LOWER = 'abcdefghijklmnopqrstuvwxyz';
export const ALNUM = `${LOWER}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`;
export const SEPARATORS = ['/', '\\'];
export const CHARS = [...'abcxyzABZ019', ' ', '\t', '\n', '\r', '/', '\\', '\0', '.', '-', '_', 'é', 'ß', '中', '😀', 'é'];

const MAX_SHRINK_STEPS = 2000;

// ---------------------------------------------------------------- trees

const leaf = (value) => ({ value, shrinks: () => [] });

function mapTree(tree, fn) {
  return { value: fn(tree.value), shrinks: () => lazyMap(tree.shrinks(), (t) => mapTree(t, fn)) };
}

function* lazyMap(iterable, fn) {
  for (const x of iterable) yield fn(x);
}

function* lazyFilter(iterable, pred) {
  for (const x of iterable) if (pred(x)) yield x;
}

/** Candidates between `target` and `n`, nearest to the target first (halving the distance). */
function* towards(n, target) {
  if (n === target) return;
  yield target;
  let d = Math.trunc((n - target) / 2);
  while (d !== 0) {
    const c = n - d;
    if (c !== target) yield c;
    d = Math.trunc(d / 2);
  }
  // The neighbour one step closer, for the last digit.
  const step = n > target ? n - 1 : n + 1;
  if (step !== target) yield step;
}

function intTree(n, target, min, max) {
  return {
    value: n,
    shrinks: () => lazyMap(lazyFilter(towards(n, target), (c) => c >= min && c <= max), (c) => intTree(c, target, min, max)),
  };
}

/** Shrinks of a list of trees: drop chunks (halves, quarters, ... single elements), then shrink one element. */
function listTree(trees, minLength, build) {
  return {
    value: build(trees.map((t) => t.value)),
    shrinks: function* shrinks() {
      const n = trees.length;
      for (let size = n - minLength; size >= 1; size = Math.floor(size / 2)) {
        for (let start = 0; start + size <= n; start += size) {
          yield listTree([...trees.slice(0, start), ...trees.slice(start + size)], minLength, build);
        }
        if (size === 1) break;
      }
      for (let i = 0; i < n; i++) {
        for (const s of trees[i].shrinks()) yield listTree([...trees.slice(0, i), s, ...trees.slice(i + 1)], minLength, build);
      }
    },
  };
}

// ---------------------------------------------------------------- arbitraries

const arbitrary = (generate) => ({ generate });

export function int(min, max) {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) throw new Error(`int(${min}, ${max}): bad bounds`);
  const target = min > 0 ? min : max < 0 ? max : 0;
  return arbitrary((rnd) => intTree(min + Math.floor(rnd() * (max - min + 1)), target, min, max));
}

export const nat = (max) => int(0, max);

export function bool() {
  return arbitrary((rnd) => {
    const v = rnd() < 0.5;
    return v ? { value: true, shrinks: () => [leaf(false)] } : leaf(false);
  });
}

export const constant = (v) => arbitrary(() => leaf(v));

export function pick(values) {
  if (!Array.isArray(values) || !values.length) throw new Error('pick(values): a non-empty array is needed');
  return map(int(0, values.length - 1), (i) => values[i]);
}

export function weighted(pairs) {
  const total = pairs.reduce((s, [w]) => s + w, 0);
  return arbitrary((rnd) => {
    let x = rnd() * total;
    let i = 0;
    for (; i < pairs.length - 1; i++) {
      x -= pairs[i][0];
      if (x < 0) break;
    }
    const tree = pairs[i][1].generate(rnd);
    // Earlier alternatives are "smaller": offer a fresh small value of each (generated deterministically).
    return {
      value: tree.value,
      shrinks: function* shrinks() {
        for (let j = 0; j < i; j++) yield pairs[j][1].generate(mulberry32(j + 1));
        yield* tree.shrinks();
      },
    };
  });
}

export function oneOf(...arbs) {
  return weighted(arbs.map((a) => [1, a]));
}

export function string({ minLength = 0, maxLength = 12, chars = CHARS } = {}) {
  const alphabet = typeof chars === 'string' ? [...chars] : chars;
  return map(array(pick(alphabet), { minLength, maxLength }), (cs) => cs.join(''));
}

export function array(arb, { minLength = 0, maxLength = 8 } = {}) {
  return arbitrary((rnd) => {
    const n = minLength + Math.floor(rnd() * (maxLength - minLength + 1));
    const trees = [];
    for (let i = 0; i < n; i++) trees.push(arb.generate(rnd));
    return listTree(trees, minLength, (xs) => xs);
  });
}

export function uniqueArray(arb, { minLength = 0, maxLength = 8, key = (v) => v } = {}) {
  const unique = (xs) => new Set(xs.map(key)).size === xs.length;
  return arbitrary((rnd) => {
    const n = minLength + Math.floor(rnd() * (maxLength - minLength + 1));
    const trees = [];
    const seen = new Set();
    for (let tries = 0; trees.length < n && tries < n * 20 + 20; tries++) {
      const t = arb.generate(rnd);
      const k = key(t.value);
      if (seen.has(k)) continue;
      seen.add(k);
      trees.push(t);
    }
    if (trees.length < minLength) throw new Error(`uniqueArray: could not draw ${minLength} distinct values`);
    const tree = listTree(trees, minLength, (xs) => xs);
    const keepUnique = (t) => ({ value: t.value, shrinks: () => lazyMap(lazyFilter(t.shrinks(), (s) => unique(s.value)), keepUnique) });
    return keepUnique(tree);
  });
}

export function record(shape) {
  const keys = Object.keys(shape);
  return arbitrary((rnd) => {
    const trees = keys.map((k) => shape[k].generate(rnd));
    const build = (ts) => ({
      value: Object.fromEntries(keys.map((k, i) => [k, ts[i].value])),
      shrinks: function* shrinks() {
        for (let i = 0; i < ts.length; i++) {
          for (const s of ts[i].shrinks()) yield build([...ts.slice(0, i), s, ...ts.slice(i + 1)]);
        }
      },
    });
    return build(trees);
  });
}

export function tuple(...arbs) {
  return map(record(Object.fromEntries(arbs.map((a, i) => [i, a]))), (o) => arbs.map((_, i) => o[i]));
}

export function map(arb, fn) {
  return arbitrary((rnd) => mapTree(arb.generate(rnd), fn));
}

export function filter(arb, pred) {
  const keep = (t) => ({ value: t.value, shrinks: () => lazyMap(lazyFilter(t.shrinks(), (s) => pred(s.value)), keep) });
  return arbitrary((rnd) => {
    for (let i = 0; i < 100; i++) {
      const t = arb.generate(rnd);
      if (pred(t.value)) return keep(t);
    }
    throw new Error('filter: no value satisfied the predicate in 100 tries');
  });
}

export function chain(arb, fn) {
  return arbitrary((rnd) => {
    const outer = arb.generate(rnd);
    return fn(outer.value).generate(rnd);
  });
}

// ---------------------------------------------------------------- runner

function settings(opts) {
  const env = process.env.PROP_SEED;
  const seed = env !== undefined && env !== '' && Number.isFinite(Number(env)) ? Number(env) >>> 0 : (opts.seed ?? DEFAULT_SEED) >>> 0;
  let runs = opts.runs ?? 100;
  if (process.env.PROP_RUNS && Number(process.env.PROP_RUNS) > 0) runs = Math.floor(Number(process.env.PROP_RUNS));
  else if (process.env.PROP_RUNS_SCALE && Number(process.env.PROP_RUNS_SCALE) > 0) runs = Math.max(1, Math.round(runs * Number(process.env.PROP_RUNS_SCALE)));
  return { seed, runs };
}

const show = (v) => inspect(v, { depth: 8, breakLength: 120, maxArrayLength: 50, maxStringLength: 400 });

function outcome(fn, value, ctx) {
  try {
    const r = fn(value, ctx);
    if (r && typeof r.then === 'function') throw new Error('forAll: the property returned a promise; use forAllAsync');
    return r === false ? new Error('the property returned false') : null;
  } catch (err) {
    return err;
  }
}

async function outcomeAsync(fn, value, ctx) {
  try {
    const r = await fn(value, ctx);
    return r === false ? new Error('the property returned false') : null;
  } catch (err) {
    return err;
  }
}

function failure({ name, seed, run, original, shrunk, steps, error }) {
  const err = new Error([
    `Property ${name ? `"${name}" ` : ''}failed on run ${run + 1} (seed ${seed}; re-run with PROP_SEED=${seed})`,
    `Counterexample (shrunk in ${steps} step(s)): ${show(shrunk)}`,
    ...(steps ? [`Original: ${show(original)}`] : []),
    `Failure: ${error?.message ?? error}`,
  ].join('\n'));
  Object.assign(err, { seed, run, counterexample: shrunk, original, cause: error });
  return err;
}

export function forAll(arb, fn, opts = {}) {
  const { seed, runs } = settings(opts);
  const rnd = mulberry32(seed);
  for (let run = 0; run < runs; run++) {
    const tree = arb.generate(rnd);
    const ctx = { run, seed };
    const error = outcome(fn, tree.value, ctx);
    if (!error) continue;
    let best = { tree, error };
    let steps = 0;
    let budget = opts.shrinkBudget ?? MAX_SHRINK_STEPS;
    outer: for (;;) {
      for (const candidate of best.tree.shrinks()) {
        if (budget-- <= 0) break outer;
        const e = outcome(fn, candidate.value, ctx);
        if (e) { best = { tree: candidate, error: e }; steps++; continue outer; }
      }
      break;
    }
    throw failure({ name: opts.name, seed, run, original: tree.value, shrunk: best.tree.value, steps, error: best.error });
  }
  return { runs, seed };
}

export async function forAllAsync(arb, fn, opts = {}) {
  const { seed, runs } = settings(opts);
  const rnd = mulberry32(seed);
  for (let run = 0; run < runs; run++) {
    const tree = arb.generate(rnd);
    const ctx = { run, seed };
    const error = await outcomeAsync(fn, tree.value, ctx);
    if (!error) continue;
    let best = { tree, error };
    let steps = 0;
    let budget = opts.shrinkBudget ?? MAX_SHRINK_STEPS;
    outer: for (;;) {
      for (const candidate of best.tree.shrinks()) {
        if (budget-- <= 0) break outer;
        const e = await outcomeAsync(fn, candidate.value, ctx);
        if (e) { best = { tree: candidate, error: e }; steps++; continue outer; }
      }
      break;
    }
    throw failure({ name: opts.name, seed, run, original: tree.value, shrunk: best.tree.value, steps, error: best.error });
  }
  return { runs, seed };
}

export function sample(arb, n = 10, seed = DEFAULT_SEED) {
  const rnd = mulberry32(seed);
  return Array.from({ length: n }, () => arb.generate(rnd).value);
}
