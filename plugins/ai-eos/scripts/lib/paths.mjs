// Path resolution for projects, the engineering workspace and the plugin itself.
// Hook payloads on Windows carry backslash paths; everything internal is POSIX-style.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const IS_WINDOWS = process.platform === 'win32';

export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/** UNC or device paths (\\server\share, //host/C$, \\.\pipe) — never canonical file targets. */
export function isUncPath(p) {
  const s = String(p);
  return /^(\\\\|\/\/)(?![?.][\\/])/.test(s) || /^(\\\\|\/\/)\.[\\/]/.test(s);
}

/**
 * Canonical form of a tool-supplied path so aliases cannot dodge path rules:
 * strips \\?\ prefixes and NTFS alternate-data-stream suffixes (file::$DATA, file:stream),
 * and expands 8.3 short names / symlinks through the real file system (deepest existing ancestor).
 */
export function canonicalPath(p) {
  const original = String(p);
  let s = original;
  if (/^(\\\\|\/\/)\?[\\/]UNC[\\/]/i.test(original)) s = `//${original.slice(8)}`;
  else if (/^(\\\\|\/\/)\?[\\/]/.test(original)) s = original.slice(4);
  if (IS_WINDOWS) {
    const lead = /^[A-Za-z]:/.test(s) ? s.slice(0, 2) : '';
    const rest = s.slice(lead.length).replace(/:[^\\/]*$/, ''); // ADS suffix on the final component
    s = lead + rest;
  }
  if (isUncPath(s)) return toPosix(s);
  let abs = path.resolve(s);
  const tail = [];
  for (let guard = 0; guard < 64; guard++) {
    try {
      const real = fs.realpathSync.native(abs);
      return normalizeAbs(tail.length ? path.join(real, ...tail.reverse()) : real);
    } catch {
      const parent = path.dirname(abs);
      if (parent === abs) break;
      tail.push(path.basename(abs));
      abs = parent;
    }
  }
  return normalizeAbs(s);
}

/** Absolute, POSIX-style, without trailing slash and without empty segments (a backslash turned into a slash can leave `//`). */
export function normalizeAbs(p) {
  const abs = toPosix(path.resolve(String(p))).replace(/(?<=.)\/{2,}/g, '/');
  return abs.length > 1 && abs.endsWith('/') && !/^[A-Za-z]:\/$/.test(abs) ? abs.slice(0, -1) : abs;
}

function sameOrInside(child, parent) {
  const c = IS_WINDOWS ? child.toLowerCase() : child;
  const p = IS_WINDOWS ? parent.toLowerCase() : parent;
  return c === p || c.startsWith(p.endsWith('/') ? p : p + '/');
}

function relInside(abs, absRoot) {
  if (!sameOrInside(abs, absRoot)) return null;
  return abs === absRoot ? '' : abs.slice(absRoot.length + 1);
}

/**
 * Project-relative POSIX path for an absolute or relative path, or null when the
 * path lies outside the project root. Guards pass canonical paths while the root may
 * be an alias (symlink, junction, 8.3 short name), so a miss is retried on real paths.
 */
export function relToRoot(p, root) {
  const absRoot = normalizeAbs(root);
  const abs = normalizeAbs(path.isAbsolute(String(p)) ? p : path.join(absRoot, String(p)));
  const rel = relInside(abs, absRoot);
  if (rel !== null || isUncPath(String(p))) return rel;
  return relInside(canonicalPath(abs), canonicalPath(absRoot));
}

function findUp(start, predicate) {
  let dir = path.resolve(start);
  for (;;) {
    if (predicate(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolve the project root: explicit value, then CLAUDE_PROJECT_DIR, then the
 * nearest ancestor holding an AI-EOS workspace, then the git root, then cwd.
 */
export function resolveProjectRoot({ explicit, cwd = process.cwd(), env = process.env } = {}) {
  if (explicit) return normalizeAbs(explicit);
  if (env.CLAUDE_PROJECT_DIR) return normalizeAbs(env.CLAUDE_PROJECT_DIR);
  const ws = findUp(cwd, (d) => fs.existsSync(path.join(d, 'engineering', '.ai-eos')));
  if (ws) return normalizeAbs(ws);
  const git = findUp(cwd, (d) => fs.existsSync(path.join(d, '.git')));
  return normalizeAbs(git || cwd);
}

export function workspace(root) {
  const r = normalizeAbs(root);
  const eng = `${r}/engineering`;
  const dot = `${eng}/.ai-eos`;
  return {
    root: r,
    eng,
    dot,
    config: `${eng}/ai-eos.config.json`,
    state: `${dot}/state.json`,
    tasks: `${dot}/tasks.json`,
    approvals: `${dot}/approvals.json`,
    locks: `${dot}/locks.json`,
    recovery: `${dot}/recovery.json`,
    findings: `${dot}/findings.json`,
    touched: `${dot}/touched.json`,
    reports: `${dot}/reports`,
    evidence: `${dot}/evidence`,
    logs: `${dot}/evidence/logs`,
    checkpoints: `${dot}/checkpoints`,
    md: (name) => `${eng}/${name}`,
  };
}

export function hasWorkspace(root) {
  return fs.existsSync(workspace(root).state);
}

/**
 * Plugin root derived from this file's location. Deliberately ignores
 * CLAUDE_PLUGIN_ROOT so bundled schemas/templates can never be redirected.
 */
export function pluginRoot() {
  return normalizeAbs(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
}

export function aieosScript() {
  return `${pluginRoot()}/scripts/aieos.mjs`;
}
