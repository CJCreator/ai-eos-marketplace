// Working-tree fingerprint: detects whether code changed between check runs.
// Used to refuse unchanged recovery retries and to flag stale PASS evidence.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { toPosix } from './paths.mjs';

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

function gitFingerprint(root) {
  const status = spawnSync(
    'git',
    ['status', '--porcelain=v1', '-uall', '-z', '--', '.', ':(exclude)engineering'],
    { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024 },
  );
  if (status.status !== 0) return null;
  const head = spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000 });
  const hash = crypto.createHash('sha256');
  hash.update(`head:${(head.stdout || '').trim()}\n`);
  const files = [];
  for (const entry of status.stdout.split('\0').filter(Boolean)) {
    const rel = toPosix(entry.slice(3));
    if (!rel || rel.endsWith('/') || isArtifact(rel)) continue;
    hash.update(`${entry.slice(0, 2)} ${rel}\n`);
    files.push(rel);
  }
  hashFiles(root, files, hash);
  return `git:${hash.digest('hex')}`;
}

const ARTIFACT_EXT = /\.(pyc|pyo|class|o|obj|tsbuildinfo|log)$/i;

/** Build/test by-products must not count as code changes. */
function isArtifact(rel) {
  return ARTIFACT_EXT.test(rel) || rel.split('/').some((seg) => EXCLUDE_DIRS.has(seg));
}

function walkFingerprint(root) {
  const hash = crypto.createHash('sha256');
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
        if (!isArtifact(rel)) files.push(rel);
      }
    }
  };
  walk(root);
  hashFiles(root, files, hash);
  return `fs:${hash.digest('hex')}`;
}

export function treeFingerprint(root) {
  return gitFingerprint(root) || walkFingerprint(root);
}
