// Minimal glob matching for project-relative POSIX paths.
// Supports: **, *, ?, [abc], {a,b}. Unless `anchored` is set, a pattern without "/"
// matches the basename anywhere (".env" also matches "config/.env"). Ownership globs
// are anchored so "README.md" means only the root README.
import { IS_WINDOWS } from './paths.mjs';

const cache = new Map();

function escapeRe(ch) {
  return /[.+^${}()|[\]\\]/.test(ch) ? '\\' + ch : ch;
}

export function globToRegExp(glob, { nocase = IS_WINDOWS, anchored = false } = {}) {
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
      if (end === -1) {
        re += '\\[';
      } else {
        let body = g.slice(i + 1, end).replace(/\\/g, '\\\\');
        if (body.startsWith('!')) body = '^' + body.slice(1);
        re += `[${body}]`;
        i = end;
      }
    } else if (c === '{') {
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
  const compiled = new RegExp(`^${re}$`, nocase ? 'i' : '');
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
export function literalPrefix(glob) {
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  const idx = g.search(WILDCARD);
  return idx === -1 ? g : g.slice(0, idx);
}

/**
 * Conservative overlap test: false only when the two patterns provably cannot
 * match a common path. Any path matched by both starts with both literal prefixes,
 * so one prefix must extend the other. False positives merely serialize tasks.
 * Intended for anchored (ownership) globs.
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
  let pa = literalPrefix(a);
  let pb = literalPrefix(b);
  if (IS_WINDOWS) {
    pa = pa.toLowerCase();
    pb = pb.toLowerCase();
  }
  return pa.startsWith(pb) || pb.startsWith(pa);
}

export function anyOverlap(globsA = [], globsB = [], opts) {
  for (const a of globsA) {
    for (const b of globsB) {
      if (globsMayOverlap(a, b, opts)) return [a, b];
    }
  }
  return null;
}
