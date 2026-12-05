// Working-tree fingerprint: detects whether code changed between check runs.
// Used to refuse unchanged recovery retries and to flag stale PASS evidence.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { matchAny } from './glob.mjs';
import { toPosix } from './paths.mjs';

const ANCHORED = { anchored: true };

// Non-git fallback only. In a git repository the ignore rules decide what counts (see gitEntries); this name list
// applies to the walk, and only to top-level directories (src/build/gen.js is source, ./build/ is output).
const TOP_LEVEL_EXCLUDE = new Set([
  'engineering', 'node_modules', '.git', 'dist', 'build', 'coverage', '__pycache__', '.venv', 'venv',
  'target', '.next', '.pytest_cache', '.mypy_cache', 'obj',
]);
// Excluded at any depth in the walk fallback.
const ANY_DEPTH_EXCLUDE = new Set(['node_modules', '.git', '__pycache__']);
const ARTIFACT_EXT = /\.(pyc|pyo|class|o|obj|tsbuildinfo|log)$/i;

// Each entry is framed with byte lengths (name, then content, or "-" for a file that vanished), so no file name or
// content can imitate the boundary to the next entry: two different trees never feed the hash the same bytes
// (docs/invariants.md INV-42).
function hashFiles(root, files, hash) {
  for (const rel of files.sort()) {
    hash.update(`${Buffer.byteLength(rel)}:${rel}`);
    let content = null;
    try {
      content = fs.readFileSync(path.join(root, rel));
    } catch { /* missing: framed below */ }
    if (content === null) {
      hash.update('-;');
    } else {
      hash.update(`${content.length}:`);
      hash.update(content);
      hash.update(';');
    }
  }
}

/** Ownership globs (anchored) whose files a scoped fingerprint leaves out; null when nothing is excluded. */
function excluder(exclude) {
  const globs = (exclude || []).filter(Boolean);
  return globs.length ? (rel) => matchAny(rel, globs, ANCHORED) : null;
}

const GIT_SCOPE = ['--', '.', ':(exclude)engineering'];

function git(root, args, input) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 128 * 1024 * 1024, input });
}

/**
 * Content identity of every tracked and untracked, non-ignored file under the project root (except the root-level
 * `engineering/` directory): Map of POSIX path -> git blob id of its current content, or null when git is not
 * usable. Tracked files the working tree has not touched take the id from the index (no file is read); modified
 * and untracked files are hashed with `git hash-object` in one batch. Because the id depends only on content, an
 * identical tree gives the same entries before and after a commit (HEAD is deliberately not part of it).
 */
export function gitEntries(root) {
  const staged = git(root, ['ls-files', '-s', '-z', ...GIT_SCOPE]);
  if (staged.status !== 0) return null;
  const entries = new Map();
  const unmerged = [];
  for (const rec of staged.stdout.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    const [mode, oid, stage] = rec.slice(0, tab).split(' ');
    if (stage !== '0') { unmerged.push(toPosix(rec.slice(tab + 1))); continue; } // re-read from the working tree below
    entries.set(toPosix(rec.slice(tab + 1)), `${mode === '160000' ? 'g' : 'b'}:${oid}`);
  }
  const changed = git(root, ['ls-files', '-m', '-o', '--exclude-standard', '-z', ...GIT_SCOPE]);
  if (changed.status !== 0) return null;
  const dirty = [];
  for (const raw of new Set([...changed.stdout.split('\0').filter(Boolean), ...unmerged])) {
    const rel = toPosix(raw);
    let st = null;
    try { st = fs.lstatSync(path.join(root, rel)); } catch { /* deleted */ }
    if (!st) entries.delete(rel);
    else if (st.isDirectory()) continue; // a submodule / nested repository keeps its recorded commit
    else dirty.push(rel);
  }
  if (dirty.length) {
    const hashed = git(root, ['hash-object', '--stdin-paths'], `${dirty.join('\n')}\n`);
    const ids = hashed.status === 0 ? hashed.stdout.split('\n').filter(Boolean) : [];
    if (ids.length !== dirty.length) return null;
    dirty.forEach((rel, i) => entries.set(rel, `b:${ids[i]}`));
  }
  return entries;
}

function entriesHash(entries, keep, skip, tag) {
  const hash = crypto.createHash('sha256');
  hash.update(`${tag}\n`);
  for (const rel of [...entries.keys()].sort()) {
    if (keep && !keep(rel)) continue;
    if (skip && skip(rel)) continue;
    hash.update(`${rel}\0${entries.get(rel)}\n`);
  }
  return hash.digest('hex');
}

function gitFingerprint(root, skip) {
  const entries = gitEntries(root);
  return entries ? `git2:${entriesHash(entries, null, skip, 'full')}` : null;
}

function walkFingerprintFiles(root, skip) {
  const files = [];
  const walk = (dir, top) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (ANY_DEPTH_EXCLUDE.has(e.name)) continue;
        if (top && (TOP_LEVEL_EXCLUDE.has(e.name) || e.name.startsWith('.'))) continue;
        walk(path.join(dir, e.name), false);
      } else if (e.isFile()) {
        const rel = toPosix(path.relative(root, path.join(dir, e.name)));
        if (!ARTIFACT_EXT.test(rel) && !(skip && skip(rel))) files.push(rel);
      }
    }
  };
  walk(root, true);
  return files;
}

function walkFingerprint(root, skip) {
  const hash = crypto.createHash('sha256');
  hashFiles(root, walkFingerprintFiles(root, skip), hash);
  return `fs2:${hash.digest('hex')}`;
}

/**
 * Fingerprint of only the files matching `keep` (anchored globs), by content and without HEAD, so a commit or an
 * edit elsewhere leaves it unchanged. Used for path-scoped check freshness (a check's declared `paths`).
 */
function includeFingerprint(root, keep, skip) {
  const entries = gitEntries(root);
  if (entries) return `git2-paths:${entriesHash(entries, keep, skip, 'include')}`;
  const hash = crypto.createHash('sha256');
  hash.update('include\n');
  const walked = walkFingerprintFiles(root, (rel) => !keep(rel) || (skip && skip(rel)));
  hashFiles(root, walked, hash);
  return `fs2-paths:${hash.digest('hex')}`;
}

/**
 * Fingerprint of the working tree. `exclude` lists ownership globs (matched anchored, as locks are) whose files are
 * left out: the scoped fingerprint of a check run while other tasks were still editing their owned files.
 * `include` (anchored globs) restricts the fingerprint to matching files' contents: the paths fingerprint of a check
 * that declares `paths`. With neither the result is identical to the unscoped fingerprint, so older evidence stays
 * comparable.
 */
export function treeFingerprint(root, { exclude, include } = {}) {
  const skip = excluder(exclude);
  const globs = (include || []).filter(Boolean);
  if (globs.length) return includeFingerprint(root, (rel) => matchAny(rel, globs, ANCHORED), skip);
  return gitFingerprint(root, skip) || walkFingerprint(root, skip);
}
