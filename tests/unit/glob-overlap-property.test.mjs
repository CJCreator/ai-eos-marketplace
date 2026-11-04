// globsMayOverlap (lib/glob.mjs): segment- and extension-aware, conservative. Soundness is checked against brute
// force: for generated pattern pairs, whenever the function says "disjoint" no path of a generated corpus may be
// matched by both patterns (matchGlob is the module's own matcher). Explicit cases pin the precision gains
// (src/**\/*.ts vs src/**\/*.tsx ...) and the overlaps that must stay.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { anyOverlap, globsMayOverlap, matchGlob } from '../../plugins/ai-eos/scripts/lib/glob.mjs';

const ANCHORED = { anchored: true };

describe('explicit cases', () => {
  const disjoint = [
    ['src/**/*.ts', 'src/**/*.tsx'],
    ['docs/**/*.md', 'docs/**/*.png'],
    ['test/**/*.test.js', 'test/**/*.spec.js'],
    ['*.json', 'src/**'],
    ['src/a/**', 'src/b/**'],
    ['src/api/*.ts', 'src/web/*.ts'],
    ['src/*/index.ts', 'lib/*/index.ts'],
    ['**/package.json', 'docs/*.md'],
    ['**/*.md', 'src/**/*.ts'],
    ['src/{a,b}/**', 'src/c/**'],
    ['src/**/x', 'src/**/y'],
    ['packages/*/src/**', 'packages/*/test/**'],
    ['a*', 'b*'],
    ['README.md*', 'LICENSE*'],
  ];
  const overlapping = [
    ['src/**', 'src/**/*.ts'],
    ['src/**/*.ts', 'src/**/*.ts'],
    ['src/**', 'src/api/**'],
    ['src/*.ts', 'src/a*'],
    ['src/**/*.ts', 'src/**/index.*'],
    ['**/package.json', 'src/**'],
    ['**/*.ts', 'src/**'],
    ['src/{a,b}/**', 'src/b/x*'],
    ['**', 'src/a.ts'],
    ['a*c', 'ab*'],
    ['engineering/.ai-eos/*.json', 'engineering/.ai-eos/**'],
    ['src/**/test/*.js', 'src/api/**'],
    ['*', 'src/**'], // "src" itself matches "*" and the base of "src/**": stay conservative
  ];
  for (const [a, b] of disjoint) {
    test(`disjoint (anchored): ${a} vs ${b}`, () => {
      assert.equal(globsMayOverlap(a, b, ANCHORED), false);
      assert.equal(globsMayOverlap(b, a, ANCHORED), false, 'symmetric');
      assert.equal(anyOverlap([a], [b], ANCHORED), null);
    });
  }
  for (const [a, b] of overlapping) {
    test(`overlap (anchored): ${a} vs ${b}`, () => {
      assert.equal(globsMayOverlap(a, b, ANCHORED), true);
      assert.equal(globsMayOverlap(b, a, ANCHORED), true, 'symmetric');
      assert.deepEqual(anyOverlap([a], [b], ANCHORED), [a, b]);
    });
  }

  test('a wildcard against a literal file inside it is a plain match and stays an overlap', () => {
    for (const [pattern, file] of [['src/*', 'src/a.ts'], ['src/**', 'src/deep/er/a.ts'], ['src/**/*.ts', 'src/a/b.ts'], ['**/*.json', 'package.json'], ['src/{a,b}/*', 'src/a/x']]) {
      assert.equal(globsMayOverlap(pattern, file, ANCHORED), true, `${pattern} / ${file}`);
      assert.equal(globsMayOverlap(file, pattern, ANCHORED), true, `${file} / ${pattern}`);
    }
    assert.equal(globsMayOverlap('src/*', 'lib/a.ts', ANCHORED), false);
    assert.equal(globsMayOverlap('src/*', 'src/a/b.ts', ANCHORED), false, '* does not cross a directory');
    assert.equal(globsMayOverlap('src/a.ts', 'src/b.ts', ANCHORED), false);
  });

  test('unanchored patterns without "/" match at any depth and keep overlapping what they can reach', () => {
    assert.equal(globsMayOverlap('*.json', 'src/**'), true, 'src/x.json matches both');
    assert.equal(globsMayOverlap('*.ts', '*.tsx'), false);
    assert.equal(globsMayOverlap('foo*', 'bar/**'), true, 'bar/foo1 matches both');
    assert.equal(globsMayOverlap('*.json', 'src/**', ANCHORED), false, 'anchored: only the root');
  });

  test('what the model cannot place (character classes, unbalanced braces) falls back to the literal prefix', () => {
    assert.equal(globsMayOverlap('src/[ab]/**', 'src/**', ANCHORED), true);
    assert.equal(globsMayOverlap('src/[ab]/**', 'lib/**', ANCHORED), false);
    assert.equal(globsMayOverlap('src/{a,b/**', 'src/**', ANCHORED), true);
    assert.equal(globsMayOverlap('src/{a,b/**', 'lib/**', ANCHORED), false);
  });

  test('prefixOnly (shell targets) keeps "could be an ancestor" as touching: rm -r * reaches engineering/', () => {
    const shell = { anchored: true, prefixOnly: true };
    assert.equal(globsMayOverlap('*', 'engineering/.ai-eos/**', shell), true);
    assert.equal(globsMayOverlap('en*', 'engineering/.ai-eos/**', shell), true);
    assert.equal(globsMayOverlap('lib/*', 'engineering/.ai-eos/**', shell), false);
    assert.equal(globsMayOverlap('*', 'engineering/.ai-eos/**', ANCHORED), false, 'as an ownership pattern "*" is one path segment');
  });

  test('too many brace alternatives fall back instead of exploding', () => {
    const wide = `src/{${Array.from({ length: 80 }, (_, i) => `d${i}`).join(',')}}/**`;
    assert.equal(globsMayOverlap(wide, 'src/**/*.ts', ANCHORED), true);
  });
});

// Deterministic pseudo-random numbers (mulberry32): the property test is reproducible.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DIRS = ['src', 'lib', 'docs', 'test', 'api', 'a'];
const FILES = ['x.ts', 'x.tsx', 'y.md', 'z.png', 'c.json', 'a.test.js', 'a.spec.js', 'README.md', 'index.ts', 'package.json', '.env', 'ab', 'b'];

/** Every path of depth 1..4: directories above, a file or a directory last. */
function corpus() {
  const paths = [];
  const walk = (prefix, depth) => {
    for (const name of [...DIRS, ...FILES]) paths.push(prefix + name);
    if (depth === 4) return;
    for (const dir of DIRS) walk(`${prefix}${dir}/`, depth + 1);
  };
  walk('', 1);
  return paths;
}

const FINAL = ['*', '**', '*.ts', '*.tsx', '*.md', '*.png', '*.json', '*.test.js', '*.spec.js', 'x.*', 'a*', '?', '*x*', 'index.*', '*.t?', '*.{ts,tsx}', '*.{md,png}', 'README.md', 'package.json', 'x.ts', 'a.test.js', '.env', 'b', 'ab'];
const MIDDLE = [...DIRS, ...DIRS, '*', '**', '{src,lib}', '{docs,test}', 'a*', '?'];

function globs() {
  const next = rng(20240611);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const out = new Set([
    'src/**/*.ts', 'src/**/*.tsx', 'docs/**/*.md', 'docs/**/*.png', 'test/**/*.test.js', 'test/**/*.spec.js', '*.json', 'src/**', '**/package.json',
    'src/*', 'src/a/**', 'lib/**', '**', '*', '*.ts', '*.tsx', '**/*.md', 'src/**/index.*', 'src/{a,api}/**', '{src,lib}/**/*.ts', 'a/*/x.ts', 'a/**/x.ts',
  ]);
  while (out.size < 220) {
    const depth = 1 + Math.floor(next() * 3);
    const segs = Array.from({ length: depth - 1 }, () => pick(MIDDLE));
    segs.push(pick(FINAL));
    out.add(segs.join('/'));
  }
  return [...out];
}

describe('property: "disjoint" is never wrong against brute force', () => {
  const paths = corpus();
  const patterns = globs();

  for (const anchored of [true, false]) {
    test(`${patterns.length} patterns, ${paths.length} paths, ${anchored ? 'anchored' : 'unanchored'}`, () => {
      const opts = anchored ? ANCHORED : undefined;
      const matches = patterns.map((g) => {
        const hit = new Uint8Array(paths.length);
        paths.forEach((p, i) => { hit[i] = matchGlob(p, g, opts) ? 1 : 0; });
        return hit;
      });
      let disjointVerdicts = 0;
      let disjointInCorpus = 0;
      // A pattern without wildcards is compared as a project path (not as an unanchored basename pattern), so the
      // brute-force oracle cannot judge it against basename-style matching when unanchored.
      const isPath = (g) => !/[*?[{]/.test(g);
      for (let i = 0; i < patterns.length; i++) {
        for (let j = i; j < patterns.length; j++) {
          if (!anchored && (isPath(patterns[i]) || isPath(patterns[j]))) continue;
          const verdict = globsMayOverlap(patterns[i], patterns[j], opts);
          assert.equal(verdict, globsMayOverlap(patterns[j], patterns[i], opts), `symmetric: ${patterns[i]} / ${patterns[j]}`);
          let common = -1;
          for (let k = 0; k < paths.length; k++) {
            if (matches[i][k] && matches[j][k]) {
              common = k;
              break;
            }
          }
          if (common === -1) disjointInCorpus++;
          if (!verdict) {
            disjointVerdicts++;
            assert.equal(common, -1, `${patterns[i]} vs ${patterns[j]} reported disjoint but both match ${paths[common]} (anchored=${anchored})`);
          } else if (common !== -1) {
            assert.equal(verdict, true);
          }
        }
      }
      // Not vacuous: the function must actually find disjoint pairs (precision), not only avoid wrong ones.
      assert.ok(disjointVerdicts > 0, 'no pair was reported disjoint');
      assert.ok(disjointVerdicts >= disjointInCorpus * 0.5, `only ${disjointVerdicts} of ${disjointInCorpus} corpus-disjoint pairs were recognized`);
    });
  }
});
