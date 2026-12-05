// Secret detection and redaction. Findings never include the full secret value.
// A secrets baseline (engineering/.ai-eos/secrets-baseline.json) records the findings a project accepts as false
// positives, by file, rule and line content; `aieos scan secrets` reports only findings outside it as new.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWriteJson, nowIso, readJson, sha256Text } from './io.mjs';
import { toPosix, workspace } from './paths.mjs';

// `secret`: the capture group that holds the secret value (the placeholder test applies to it, never to the whole
// match: a host such as db.example.org must not excuse a real password). Without it the whole match is the secret.
const SECRET_RULES = [
  { id: 'private-key', severity: 'high', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'aws-access-key-id', severity: 'high', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_])/g },
  { id: 'aws-secret-access-key', severity: 'high', re: /\b(?:aws_)?secret_?access_?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi, secret: 1 },
  { id: 'aws-session-token', severity: 'high', re: /\baws_session_token["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{16,})["']?/gi, secret: 1 },
  // Variable-length prefixed tokens take the whole run of token characters (no trailing lookahead): a body may end in
  // "-" or "_" and is still redacted, and a run is never cut short. A failed match costs at most its minimum length.
  { id: 'github-token', severity: 'high', re: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{60,})/g },
  { id: 'gitlab-token', severity: 'high', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { id: 'slack-token', severity: 'high', re: /\bxox[abprs]-[A-Za-z0-9_-]{10,}/g },
  { id: 'slack-webhook', severity: 'high', re: /\bhooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]{12,}/g },
  { id: 'stripe-key', severity: 'high', re: /\b[rs]k_(?:live|test)_[A-Za-z0-9_]{20,}/g },
  { id: 'google-api-key', severity: 'high', re: /\bAIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_])/g },
  { id: 'anthropic-key', severity: 'high', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: 'openai-key', severity: 'high', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g },
  { id: 'npm-token', severity: 'high', re: /\bnpm_[A-Za-z0-9_]{36,}/g },
  { id: 'npmrc-auth-token', severity: 'high', re: /_authToken\s*=\s*["']?([^\s"']{8,})/g, secret: 1 },
  { id: 'sendgrid-key', severity: 'high', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { id: 'huggingface-token', severity: 'high', re: /\bhf_[A-Za-z0-9_]{30,}/g },
  { id: 'twilio-key', severity: 'high', re: /\bSK[0-9a-f]{32}(?![A-Za-z0-9_])/g },
  { id: 'azure-account-key', severity: 'high', re: /\bAccountKey=([A-Za-z0-9+/=]{40,})/g, secret: 1 },
  // The scheme and JWT rules start only at the beginning of a run of token characters: a start inside a run (after a
  // dash or dot) would rescan the rest of the run, which made a long input quadratic. Parts are bounded for the same reason.
  { id: 'jwt', severity: 'medium', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { id: 'credential-url', severity: 'high', re: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]{1,256}:([^\s@'"]{1,256})@[^\s'"]+/gi, secret: 1 },
  {
    id: 'generic-secret-assignment',
    severity: 'medium',
    re: /\b(?:api[_-]?key|secret|token|passwd|password|client[_-]?secret|access[_-]?key)\b["']?\s*[:=]\s*["']([^"'\s]{8,})["']/gi,
    secret: 1,
  },
];

// Rules for output and prompts only (logs, reports, payloads). They are too noisy for a source-tree scan
// (`token = await getToken()`), so `findSecrets` does not use them.
const REDACT_ONLY_RULES = [
  { id: 'bearer-header', re: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/g, secret: 1 },
  { id: 'basic-header', re: /\bBasic\s+([A-Za-z0-9+/]{16,}={0,2})/g, secret: 1 },
  { id: 'url-query-secret', re: /[?&](?:password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|apikey|secret|client_secret|signature)=([^&\s'"#]{6,})/gi, secret: 1 },
  { id: 'docker-auth', re: /"auth"\s*:\s*"([A-Za-z0-9+/=]{16,})"/g, secret: 1 },
  {
    id: 'name-value-secret',
    // Starts only at the beginning of a run of name characters (see the note on SECRET_RULES); the name tail is bounded.
    re: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_-]{0,128}\s*=\s*(?![$(<])([^\s;&|'"]{6,})/gi,
    secret: 1,
  },
];

// A whole PEM/PGP block, header through END line (or to the end of a truncated text).
const KEY_BLOCK = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g;

// Values that look like secrets but are placeholders.
// The bracketed forms are bounded so that a long value of '<' characters cannot make the test quadratic.
const PLACEHOLDER = /(?:x{6,}|\*{4,}|<[^>]{1,200}>|\$\{[^}]{1,200}\}|changeme|example|placeholder|dummy|your[_-]|redacted|test[_-]?(?:key|token|secret))/i;
// A [REDACTED:<rule>] marker inserted by an earlier rule is not part of the value (its word "redacted" is no placeholder).
const REDACTED_MARKER = /\[REDACTED:[^\]]*\]/g;
// A value that is only a marker has nothing left to redact.
const isPlaceholder = (value) => {
  const rest = String(value).replace(REDACTED_MARKER, ' ');
  return rest.trim() === '' || PLACEHOLDER.test(rest);
};

export function preview(value) {
  const v = String(value);
  return v.length <= 8 ? '****' : `${v.slice(0, 4)}…(${v.length} chars)`;
}

/** The secret value of a match (the rule's capture group, else the whole match). */
function secretOf(rule, groups) {
  return (rule.secret ? groups[rule.secret] : groups[0]) ?? groups[0];
}

/** Replace anything matching a secret rule with [REDACTED:<rule>]. */
export function redact(text) {
  let out = String(text ?? '').replace(KEY_BLOCK, '[REDACTED:private-key]');
  for (const rule of [...SECRET_RULES, ...REDACT_ONLY_RULES]) {
    out = out.replace(rule.re, (...args) => (isPlaceholder(secretOf(rule, args)) ? args[0] : `[REDACTED:${rule.id}]`));
  }
  return out;
}

/** SHA-256 of a line's content, trimmed: the baseline identifies a finding by it, not by its line number. */
function lineHash(line) {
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
        if (!isPlaceholder(secretOf(rule, m))) {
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
const MAX_BYTES = 1024 * 1024;

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function scanTree(root, { exclude = ['engineering/.ai-eos/evidence/logs'] } = {}) {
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
      if (exclude.some((x) => rel === x || rel.startsWith(x + '/'))) continue;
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
 * A finding without a line hash (a committed env file) is not baselined: it is never an accepted false positive.
 * Returns the number of findings recorded.
 */
export function writeSecretsBaseline(root, findings) {
  const entries = findings
    .filter((f) => f.hash)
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
    if (f.hash && (allowance.get(key) || 0) > 0) {
      allowance.set(key, allowance.get(key) - 1);
      known.push(f);
    } else {
      fresh.push(f);
    }
  }
  return { fresh, known };
}
