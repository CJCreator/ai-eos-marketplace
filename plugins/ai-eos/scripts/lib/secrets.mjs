// Secret detection and redaction. Findings never include the full secret value.
// A secrets baseline (engineering/.ai-eos/secrets-baseline.json) records the findings a project accepts as false
// positives, by file, rule and line content; only findings outside it are reported as new.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWriteJson, nowIso, readJson, sha256Text } from './io.mjs';
import { matchAny } from './glob.mjs';
import { toPosix, workspace } from './paths.mjs';

export const SECRET_RULES = [
  { id: 'private-key', severity: 'high', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g },
  { id: 'aws-access-key-id', severity: 'high', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'aws-secret-access-key', severity: 'high', re: /aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}["']?/gi },
  { id: 'github-token', severity: 'high', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { id: 'gitlab-token', severity: 'high', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'slack-token', severity: 'high', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'stripe-live-key', severity: 'high', re: /\b[rs]k_live_[A-Za-z0-9]{20,}\b/g },
  { id: 'google-api-key', severity: 'high', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'anthropic-key', severity: 'high', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'openai-key', severity: 'high', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/g },
  { id: 'jwt', severity: 'medium', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: 'credential-url', severity: 'high', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:[^\s@'"]{3,}@[^\s'"]+/gi },
  {
    id: 'generic-secret-assignment',
    severity: 'medium',
    re: /\b(?:api[_-]?key|secret|token|passwd|password|client[_-]?secret|access[_-]?key)\b["']?\s*[:=]\s*["']([^"'\s]{12,})["']/gi,
  },
];

// Values that look like secrets but are placeholders.
const PLACEHOLDER = /(?:x{6,}|\*{4,}|<[^>]+>|\$\{[^}]+\}|changeme|example|placeholder|dummy|your[_-]|redacted|test[_-]?(?:key|token|secret))/i;

export function preview(value) {
  const v = String(value);
  return v.length <= 8 ? '****' : `${v.slice(0, 4)}…(${v.length} chars)`;
}

/** Replace anything matching a secret rule with [REDACTED:<rule>]. */
export function redact(text) {
  let out = String(text ?? '');
  for (const rule of SECRET_RULES) {
    out = out.replace(rule.re, (m) => (PLACEHOLDER.test(m) ? m : `[REDACTED:${rule.id}]`));
  }
  return out;
}

/** SHA-256 of a line's content, trimmed: the baseline identifies a finding by it, not by its line number. */
export function lineHash(line) {
  return sha256Text(String(line).trim());
}

export function findSecrets(text) {
  const findings = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line))) {
        if (!PLACEHOLDER.test(m[0])) {
          findings.push({ rule: rule.id, severity: rule.severity, line: i + 1, preview: preview(m[1] || m[0]), hash: lineHash(line) });
        }
        if (!rule.re.global) break;
      }
    }
  });
  return findings;
}

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', 'vendor', 'target',
  '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache', '.pytest_cache', '.gradle', 'bin', 'obj', '.dart_tool',
]);
// Never scanned: test fixtures hold planted secrets on purpose, and the engineering folder holds AI-EOS's own records.
const ALWAYS_SKIPPED = ['tests/fixtures', 'engineering'];
const MAX_BYTES = 1024 * 1024;

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * Scan the project's text files for secret-shaped values. Skips tests/fixtures and engineering (always), the `exclude`
 * paths and `config.guards.exempt_paths` (pass the loaded config in). Returns { scanned, findings }.
 */
export function scanTree(root, { exclude = ['engineering/.ai-eos/evidence/logs'], config = null } = {}) {
  const exempt = config?.guards?.exempt_paths || [];
  const skipped = (rel) => exclude.some((x) => rel === x || rel.startsWith(x + '/'))
    || ALWAYS_SKIPPED.some((x) => rel === x || rel.startsWith(x + '/'))
    || (exempt.length > 0 && matchAny(rel, exempt, { anchored: true }));
  const findings = [];
  let scanned = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = toPosix(path.relative(root, full));
      if (skipped(rel)) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      let buf;
      try {
        const st = fs.statSync(full);
        if (st.size > MAX_BYTES) continue;
        buf = fs.readFileSync(full);
      } catch {
        continue;
      }
      if (isBinary(buf)) continue;
      scanned++;
      for (const f of findSecrets(buf.toString('utf8'))) findings.push({ file: rel, ...f });
    }
  };
  walk(root);

  // Committed environment files are findings even when their values look harmless.
  const tracked = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', timeout: 10000 });
  if (tracked.status === 0) {
    for (const f of tracked.stdout.split('\0').filter(Boolean)) {
      if (skipped(f)) continue;
      const base = f.split('/').pop();
      if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template|dist)$/.test(base)) {
        findings.push({ file: f, rule: 'committed-env-file', severity: 'high', line: null, preview: 'tracked by git' });
      }
    }
  }
  return { scanned, findings };
}

/** Where the accepted-findings baseline lives: engineering/.ai-eos/secrets-baseline.json. */
export function secretsBaselinePath(root) {
  return `${workspace(root).dot}/secrets-baseline.json`;
}

/** The stored baseline ({ schema_version, recorded_at, findings: [{ file, rule, hash }] }), or null when there is none. */
export function loadSecretsBaseline(root) {
  const data = readJson(secretsBaselinePath(root), null);
  return Array.isArray(data?.findings) ? data : null;
}

/**
 * Record the current findings as accepted. Only file, rule and the line-content hash are stored, never the value.
 * Returns the number of findings recorded.
 */
export function writeSecretsBaseline(root, findings) {
  const entries = findings
    .map((f) => ({ file: f.file, rule: f.rule, hash: f.hash }))
    .sort((a, b) => `${a.file}\0${a.rule}\0${a.hash}`.localeCompare(`${b.file}\0${b.rule}\0${b.hash}`));
  atomicWriteJson(secretsBaselinePath(root), { schema_version: 1, recorded_at: nowIso(), findings: entries });
  return entries.length;
}

/**
 * Split findings into { fresh, known }: a known finding matches a baseline entry with the same file, rule and line
 * hash. Matching is by count, so a second copy of an accepted line is still reported.
 */
export function applySecretsBaseline(findings, baseline) {
  const allowance = new Map();
  for (const entry of baseline?.findings || []) {
    const key = `${entry.file}\0${entry.rule}\0${entry.hash}`;
    allowance.set(key, (allowance.get(key) || 0) + 1);
  }
  const fresh = [];
  const known = [];
  for (const f of findings) {
    const key = `${f.file}\0${f.rule}\0${f.hash}`;
    if ((allowance.get(key) || 0) > 0) {
      allowance.set(key, allowance.get(key) - 1);
      known.push(f);
    } else {
      fresh.push(f);
    }
  }
  return { fresh, known };
}
