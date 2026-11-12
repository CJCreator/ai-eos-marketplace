// Secret detection and redaction. Findings never include the full secret value.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { toPosix } from './paths.mjs';

// `secret`: the capture group that holds the secret value (the placeholder test applies to it, never to the whole
// match: a host such as db.example.org must not excuse a real password). Without it the whole match is the secret.
export const SECRET_RULES = [
  { id: 'private-key', severity: 'high', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'aws-access-key-id', severity: 'high', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'aws-secret-access-key', severity: 'high', re: /\b(?:aws_)?secret_?access_?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi, secret: 1 },
  { id: 'aws-session-token', severity: 'high', re: /\baws_session_token["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{16,})["']?/gi, secret: 1 },
  { id: 'github-token', severity: 'high', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { id: 'gitlab-token', severity: 'high', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'slack-token', severity: 'high', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'slack-webhook', severity: 'high', re: /\bhooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]{12,}/g },
  { id: 'stripe-key', severity: 'high', re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{20,}\b/g },
  { id: 'google-api-key', severity: 'high', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'anthropic-key', severity: 'high', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'openai-key', severity: 'high', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/g },
  { id: 'npm-token', severity: 'high', re: /\bnpm_[A-Za-z0-9]{36,}\b/g },
  { id: 'npmrc-auth-token', severity: 'high', re: /_authToken\s*=\s*["']?([^\s"']{8,})/g, secret: 1 },
  { id: 'sendgrid-key', severity: 'high', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { id: 'huggingface-token', severity: 'high', re: /\bhf_[A-Za-z0-9]{30,}\b/g },
  { id: 'twilio-key', severity: 'high', re: /\bSK[0-9a-f]{32}\b/g },
  { id: 'azure-account-key', severity: 'high', re: /\bAccountKey=([A-Za-z0-9+/=]{40,})/g, secret: 1 },
  { id: 'jwt', severity: 'medium', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: 'credential-url', severity: 'high', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:([^\s@'"]+)@[^\s'"]+/gi, secret: 1 },
  {
    id: 'generic-secret-assignment',
    severity: 'medium',
    re: /\b(?:api[_-]?key|secret|token|passwd|password|client[_-]?secret|access[_-]?key)\b["']?\s*[:=]\s*["']([^"'\s]{8,})["']/gi,
    secret: 1,
  },
];

// Rules for output and prompts only (logs, reports, payloads). They are too noisy for a source-tree scan
// (`token = await getToken()`), so `findSecrets` does not use them.
export const REDACT_ONLY_RULES = [
  { id: 'bearer-header', re: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/g, secret: 1 },
  { id: 'basic-header', re: /\bBasic\s+([A-Za-z0-9+/]{16,}={0,2})/g, secret: 1 },
  { id: 'url-query-secret', re: /[?&](?:password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|apikey|secret|client_secret|signature)=([^&\s'"#]{6,})/gi, secret: 1 },
  { id: 'docker-auth', re: /"auth"\s*:\s*"([A-Za-z0-9+/=]{16,})"/g, secret: 1 },
  {
    id: 'name-value-secret',
    re: /\b[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_-]*\s*=\s*(?![$(<])([^\s;&|'"]{6,})/gi,
    secret: 1,
  },
];

// A whole PEM/PGP block, header through END line (or to the end of a truncated text).
const KEY_BLOCK = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g;

// Values that look like secrets but are placeholders.
const PLACEHOLDER = /(?:x{6,}|\*{4,}|<[^>]+>|\$\{[^}]+\}|changeme|example|placeholder|dummy|your[_-]|redacted|test[_-]?(?:key|token|secret))/i;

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
    out = out.replace(rule.re, (...args) => (PLACEHOLDER.test(secretOf(rule, args)) ? args[0] : `[REDACTED:${rule.id}]`));
  }
  return out;
}

export function findSecrets(text) {
  const findings = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line))) {
        if (!PLACEHOLDER.test(secretOf(rule, m))) {
          findings.push({ rule: rule.id, severity: rule.severity, line: i + 1, preview: preview(m[1] || m[0]) });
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
