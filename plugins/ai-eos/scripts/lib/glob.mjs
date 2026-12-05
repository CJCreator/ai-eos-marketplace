// Minimal glob matching for project-relative POSIX paths.
// Supports: **, *, ?, [abc], {a,b}. Unless `anchored` is set, a pattern without "/"
// matches the basename anywhere (".env" also matches "config/.env"). Ownership globs
// are anchored so "README.md" means only the root README.
import { IS_WINDOWS } from './paths.mjs';

const cache = new Map();

function escapeRe(ch) {
  return /[.+^${}()|[\]\\]/.test(ch) ? '\\' + ch : ch;
}

function escapeLiteral(ch) {
  return /[.*+?^${}()|[\]\\/]/.test(ch) ? '\\' + ch : ch;
}

function validClass(body) {
  try {
    new RegExp(`[${body}]`);
    return true;
  } catch {
    return false;
  }
}

/** True when the "{" at `open` has a matching "}" later in the pattern (nested groups counted). */
function closesGroup(g, open) {
  let depth = 0;
  for (let i = open; i < g.length; i++) {
    if (g[i] === '{') depth++;
    else if (g[i] === '}' && --depth === 0) return true;
  }
  return false;
}

function globToRegExp(glob, { nocase = IS_WINDOWS, anchored = false } = {}) {
  const key = `${nocase ? 'i' : 's'}${anchored ? 'a' : 'f'}:${glob}`;
  if (cache.has(key)) return cache.get(key);
  let g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!anchored && !g.includes('/')) g = `**/${g}`;
  let re = '';
  let inGroup = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        const atSegmentStart = i === 0 || g[i - 1] === '/';
        const atSegmentEnd = i + 2 === g.length || g[i + 2] === '/';
        if (atSegmentStart && atSegmentEnd) {
          // "**/" matches zero or more directories; trailing "**" matches everything below.
          if (g[i + 2] === '/') {
            re += '(?:.*/)?';
            i += 2;
          } else {
            re += '.*';
            i += 1;
          }
          continue;
        }
        re += '[^/]*';
        i += 1;
        continue;
      }
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '[') {
      const end = g.indexOf(']', i + 1);
      let body = end === -1 ? null : g.slice(i + 1, end).replace(/\\/g, '\\\\');
      if (body?.startsWith('!')) body = '^' + body.slice(1);
      // A class the regex engine rejects ("[z-a]") is literal text, like an unclosed "[".
      if (body === null || !validClass(body)) {
        re += '\\[';
      } else {
        re += `[${body}]`;
        i = end;
      }
    } else if (c === '{' && closesGroup(g, i)) {
      // An unbalanced "{" (no matching "}") is literal text.
      inGroup++;
      re += '(?:';
    } else if (c === '}' && inGroup > 0) {
      inGroup--;
      re += ')';
    } else if (c === ',' && inGroup > 0) {
      re += '|';
    } else {
      re += escapeRe(c);
    }
  }
  // A group whose "}" was taken by a character class is closed at the end; whatever still fails to compile is matched
  // as literal text. Compiling never throws: the guard decides on every command line (docs/invariants.md INV-50).
  re += ')'.repeat(inGroup);
  let compiled;
  try {
    compiled = new RegExp(`^${re}$`, nocase ? 'is' : 's');
  } catch {
    compiled = new RegExp(`^${[...g].map(escapeLiteral).join('')}$`, nocase ? 'is' : 's');
  }
  cache.set(key, compiled);
  return compiled;
}

export function matchGlob(relPath, glob, opts) {
  return globToRegExp(glob, opts).test(String(relPath).replace(/\\/g, '/').replace(/^\.\//, ''));
}

export function matchAny(relPath, globs = [], opts) {
  return globs.some((g) => matchGlob(relPath, g, opts));
}

const WILDCARD = /[*?[{]/;

/** Directory prefix before the first wildcard: "src/api/**\/*.ts" -> "src/api/". */
export function staticPrefix(glob) {
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!g.includes('/') && WILDCARD.test(g)) return '';
  const idx = g.search(WILDCARD);
  if (idx === -1) return g;
  const slash = g.lastIndexOf('/', idx);
  return slash === -1 ? '' : g.slice(0, slash + 1);
}

/** Literal text before the first wildcard: "test/api*.js" -> "test/api". */
function literalPrefix(glob) {
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  const idx = g.search(WILDCARD);
  return idx === -1 ? g : g.slice(0, idx);
}

// Overlap between two patterns.
//
// A pattern is modelled as a list of path segments. A segment is GLOBSTAR (a "**" segment: zero or more
// directories, or everything below when trailing) or a list of character tokens: '*' (any run of non-slash
// characters), '?' (one character) or the character itself. Two patterns overlap when some path matches both;
// that is decided on the model by walking both segment lists together (and, inside a segment, both token lists).
// The model accepts a superset of what globToRegExp accepts, so "disjoint" is answered only when the patterns
// provably cannot match a common path. What the model leaves out (character classes, unbalanced or very large
// brace groups) falls back to the literal-prefix test.
const GLOBSTAR = Symbol('**');
const MAX_BRACE_ALTERNATIVES = 32;
const MAX_PAIR_CACHE = 4000;
const pairCache = new Map();

const normGlob = (g) => String(g).replace(/\\/g, '/').replace(/^\.\//, '');

/** A "[...]" class (negated, it can even match "/") is not modelled. Mirrors where globToRegExp opens one. */
function hasCharClass(g) {
  const open = g.indexOf('[');
  return open !== -1 && g.indexOf(']', open + 1) !== -1;
}

/** Expand balanced {a,b} groups the way globToRegExp reads them; null when it cannot (unbalanced, too many). */
function expandBraces(s) {
  const open = s.indexOf('{');
  if (open === -1) return [s];
  let depth = 0;
  let close = -1;
  const cuts = [];
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    } else if (c === ',' && depth === 1) {
      cuts.push(i);
    }
  }
  if (close === -1) return null;
  const head = s.slice(0, open);
  const tail = s.slice(close + 1);
  const parts = [];
  let from = open + 1;
  for (const cut of cuts) {
    parts.push(s.slice(from, cut));
    from = cut + 1;
  }
  parts.push(s.slice(from, close));
  const out = [];
  for (const part of parts) {
    const expanded = expandBraces(head + part + tail);
    if (!expanded) return null;
    out.push(...expanded);
    if (out.length > MAX_BRACE_ALTERNATIVES) return null;
  }
  return out;
}

function segmentTokens(seg) {
  if (seg === '**') return GLOBSTAR;
  const tokens = [];
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === '*') {
      if (tokens[tokens.length - 1] !== '*') tokens.push('*');
    } else {
      tokens.push(c);
    }
  }
  return tokens;
}

/** The pattern as alternatives of segment lists, or null when it is outside the model. */
function parseForOverlap(glob, anchored) {
  let g = normGlob(glob);
  if (!anchored && !g.includes('/')) g = `**/${g}`;
  if (hasCharClass(g)) return null;
  const alternatives = expandBraces(g);
  return alternatives ? alternatives.map((alt) => alt.split('/').map(segmentTokens)) : null;
}

const sameChar = (a, b, nocase) => a === b || (nocase && (a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase()));

/** Can one segment name match both token lists? */
function segmentsMayOverlap(P, Q, nocase) {
  const memo = new Map();
  const walk = (i, j) => {
    if (i === P.length && j === Q.length) return true;
    const key = i * (Q.length + 1) + j;
    if (memo.has(key)) return memo.get(key);
    const p = P[i];
    const q = Q[j];
    let ok = false;
    if (p === '*' && walk(i + 1, j)) ok = true; // the star matches nothing more
    else if (q === '*' && walk(i, j + 1)) ok = true;
    else if (p === '*' && q !== undefined && q !== '*' && walk(i, j + 1)) ok = true; // the star swallows q's character
    else if (q === '*' && p !== undefined && p !== '*' && walk(i + 1, j)) ok = true;
    else if (p !== undefined && q !== undefined && p !== '*' && q !== '*' && (p === '?' || q === '?' || sameChar(p, q, nocase)) && walk(i + 1, j + 1)) ok = true;
    memo.set(key, ok);
    return ok;
  };
  return walk(0, 0);
}

/** Can some path match both segment lists? */
function segmentListsMayOverlap(A, B, nocase) {
  const memo = new Map();
  const walk = (i, j) => {
    if (i === A.length && j === B.length) return true;
    const key = i * (B.length + 1) + j;
    if (memo.has(key)) return memo.get(key);
    const a = A[i];
    const b = B[j];
    let ok = false;
    if (a === GLOBSTAR) ok = walk(i + 1, j) || (j < B.length && walk(i, j + 1));
    else if (b === GLOBSTAR) ok = walk(i, j + 1) || (i < A.length && walk(i + 1, j));
    else if (a !== undefined && b !== undefined) ok = segmentsMayOverlap(a, b, nocase) && walk(i + 1, j + 1);
    memo.set(key, ok);
    return ok;
  };
  return walk(0, 0);
}

/** The old test, kept for patterns the model leaves out: both must start with a common literal prefix. */
function prefixesMayOverlap(a, b, anchored, nocase) {
  const prefix = (glob) => {
    // An unanchored pattern without "/" matches at any depth: it has no fixed leading directory.
    const p = !anchored && !normGlob(glob).includes('/') ? '' : literalPrefix(glob);
    return nocase ? p.toLowerCase() : p;
  };
  const pa = prefix(a);
  const pb = prefix(b);
  return pa.startsWith(pb) || pb.startsWith(pa);
}

function wildcardsMayOverlap(a, b, anchored, nocase) {
  const key = `${nocase ? 'i' : 's'}${anchored ? 'a' : 'f'}\0${a}\0${b}`;
  const known = pairCache.get(key);
  if (known !== undefined) return known;
  const A = parseForOverlap(a, anchored);
  const B = parseForOverlap(b, anchored);
  const result = !A || !B
    ? prefixesMayOverlap(a, b, anchored, nocase)
    : A.some((x) => B.some((y) => segmentListsMayOverlap(x, y, nocase)));
  if (pairCache.size >= MAX_PAIR_CACHE) pairCache.clear();
  pairCache.set(key, result);
  return result;
}

/**
 * Conservative overlap test: false only when the two patterns provably cannot match a common path.
 * A literal path against a pattern is a plain match. Two patterns are compared segment by segment and
 * extension by extension: `src/**\/*.ts` and `src/**\/*.tsx` are disjoint, so are `docs/**\/*.md` and
 * `docs/**\/*.png`, and an anchored `*.json` never meets `src/**`. Whatever cannot be told apart reports an
 * overlap; false positives merely serialize tasks. Honours `anchored` (ownership globs) and `nocase` like matchGlob.
 * `prefixOnly` keeps the old literal-prefix rule for two patterns: for a shell target (`rm -r *`), where a pattern names
 * an entry and a recursive command reaches everything below it, so "could be an ancestor" counts as touching.
 */
export function globsMayOverlap(a, b, opts) {
  const aw = WILDCARD.test(a);
  const bw = WILDCARD.test(b);
  const norm = (s) => String(s).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!aw && !bw) {
    const x = norm(a);
    const y = norm(b);
    return IS_WINDOWS ? x.toLowerCase() === y.toLowerCase() : x === y;
  }
  if (!aw) return matchGlob(a, b, opts);
  if (!bw) return matchGlob(b, a, opts);
  const anchored = Boolean(opts?.anchored);
  const nocase = opts?.nocase ?? IS_WINDOWS;
  if (opts?.prefixOnly) return prefixesMayOverlap(String(a), String(b), anchored, nocase);
  return wildcardsMayOverlap(String(a), String(b), anchored, nocase);
}

export function anyOverlap(globsA = [], globsB = [], opts) {
  for (const a of globsA) {
    for (const b of globsB) {
      if (globsMayOverlap(a, b, opts)) return [a, b];
    }
  }
  return null;
}
