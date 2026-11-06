// Working-tree fingerprint: detects whether code changed between check runs.
// Used to refuse unchanged recovery retries and to flag stale PASS evidence.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { matchAny } from './glob.mjs';
import { toPosix } from './paths.mjs';

const ANCHORED = { anchored: true };

const EXCLUDE_DIRS = new Set([
  'engineering', 'node_modules', '.git', 'dist', 'build', 'coverage', '__pycache__', '.venv', 'venv',
  'target', '.next', '.pytest_cache', '.mypy_cache', 'obj',
]);

function hashFiles(root, files, hash) {
  for (const rel of files.sort()) {
    hash.update(`\0${rel}\0`);
    try {
      hash.update(fs.readFileSync(path.join(root, rel)));
    } catch {
      hash.update('<missing>');
    }
  }
}

/** Ownership globs (anchored) whose files a scoped fingerprint leaves out; null when nothing is excluded. */
function excluder(exclude) {
  const globs = (exclude || []).filter(Boolean);
  return globs.length ? (rel) => matchAny(rel, globs, ANCHORED) : null;
}

/** Git's blob id of working-tree content: the same value the index holds for that content (so a commit changes nothing). */
function blobId(algo, buf) {
  return crypto.createHash(algo).update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

/**
 * Git-aware fingerprint (1.11.0): every tracked and untracked, non-ignored file, identified by its blob id. An
 * unmodified tracked file uses the index's blob id (no read); any other file hashes its content the same way. HEAD and
 * the status codes are left out, so `git add -A && git commit` of the same tree leaves the fingerprint unchanged.
 */
function gitFingerprint(root, skip) {
  const git = (args, maxBuffer = 64 * 1024 * 1024) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer });
  const ls = git(['ls-files', '-s', '-z', '--', '.', ':(exclude)engineering']);
  const others = git(['ls-files', '-o', '--exclude-standard', '-z', '--', '.', ':(exclude)engineering']);
  const dirtyList = git(['diff', '--name-only', '-z', '--', '.', ':(exclude)engineering']);
  if (ls.status !== 0 || others.status !== 0 || dirtyList.status !== 0) return null;
  const index = new Map();
  for (const entry of ls.stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [, sha, stage] = entry.slice(0, tab).split(' ');
    if (stage === '0') index.set(toPosix(entry.slice(tab + 1)), sha);
  }
  const dirty = new Set(dirtyList.stdout.split('\0').filter(Boolean).map(toPosix));
  const algo = spawnSync('git', ['rev-parse', '--show-object-format'], { cwd: root, encoding: 'utf8', timeout: 5000 }).stdout?.trim() === 'sha256' ? 'sha256' : 'sha1';
  const rows = new Map();
  const candidates = new Set([...index.keys(), ...others.stdout.split('\0').filter(Boolean).map(toPosix)]);
  for (const rel of candidates) {
    if (!rel || rel.endsWith('/') || isArtifact(rel) || (skip && skip(rel))) continue;
    if (index.has(rel) && !dirty.has(rel)) {
      rows.set(rel, index.get(rel));
      continue;
    }
    try {
      rows.set(rel, blobId(algo, fs.readFileSync(path.join(root, rel))));
    } catch {
      rows.set(rel, '<missing>');
    }
  }
  const hash = crypto.createHash('sha256');
  for (const rel of [...rows.keys()].sort()) hash.update(`${rel}\0${rows.get(rel)}\n`);
  return `git:${hash.digest('hex')}`;
}

const ARTIFACT_EXT = /\.(pyc|pyo|class|o|obj|tsbuildinfo|log)$/i;

/** Build/test by-products must not count as code changes. */
function isArtifact(rel) {
  return ARTIFACT_EXT.test(rel) || rel.split('/').some((seg) => EXCLUDE_DIRS.has(seg));
}

function walkFingerprintFiles(root, skip) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!EXCLUDE_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name));
      } else if (e.isFile()) {
        const rel = toPosix(path.relative(root, path.join(dir, e.name)));
        if (!isArtifact(rel) && !(skip && skip(rel))) files.push(rel);
      }
    }
  };
  walk(root);
  return files;
}

function walkFingerprint(root, skip) {
  const hash = crypto.createHash('sha256');
  hashFiles(root, walkFingerprintFiles(root, skip), hash);
  return `fs:${hash.digest('hex')}`;
}

/**
 * Fingerprint of only the files matching `include` (anchored globs): every tracked and untracked (non-ignored) file
 * is hashed by content, without HEAD, so a commit or an edit elsewhere leaves it unchanged. Used for path-scoped
 * check freshness (a check's declared `paths`).
 */
function includeFingerprint(root, keep, skip) {
  const ls = spawnSync(
    'git',
    ['ls-files', '-co', '--exclude-standard', '-z', '--', '.', ':(exclude)engineering'],
    { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (ls.status === 0) {
    const files = [...new Set(ls.stdout.split('\0').filter(Boolean).map(toPosix))]
      .filter((rel) => !rel.endsWith('/') && !isArtifact(rel) && keep(rel) && !(skip && skip(rel)))
      // Deleted tracked files stay listed until staged; a missing file and an absent one must hash the same.
      .filter((rel) => fs.existsSync(path.join(root, rel)));
    const hash = crypto.createHash('sha256');
    hash.update('include\n');
    hashFiles(root, files, hash);
    return `git-paths:${hash.digest('hex')}`;
  }
  const hash = crypto.createHash('sha256');
  hash.update('include\n');
  const walked = walkFingerprintFiles(root, (rel) => !keep(rel) || (skip && skip(rel)));
  hashFiles(root, walked, hash);
  return `fs-paths:${hash.digest('hex')}`;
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
