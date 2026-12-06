// Secret detection and redaction. Findings never include the full secret value.
// A secrets baseline (engineering/.ai-eos/secrets-baseline.json) records the findings a project accepts as false
// positives, by file, rule and line content; `aieos scan secrets` reports only findings outside it as new.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWriteJson, nowIso, readJson, sha256Text } from './io.mjs';
import { toPosix, workspace } from './paths.mjs';

// ---- Linear scanners. The 80d32e5 regexes for credential-url, jwt and name-value-secret fail from every start inside one
// long run of token characters, and each failed start rescans the run, so they are quadratic. Each scanner below returns
// the same matches (in the same order, with the same index) as its regex, found in one pass over the text.
const WORD = /[A-Za-z0-9_]/;
const LETTER = /[A-Za-z]/;
const SPACE = /\s/;
const SCHEME_CHAR = /[A-Za-z0-9+.-]/;

// A token character as the string-level scanners see it: [A-Za-z0-9_-].
const isToken = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;

/** runEnds[i]: where the run of token characters starting at i ends (i itself when text[i] is not one). */
function runEnds(text) {
  const end = new Int32Array(text.length + 1);
  end[text.length] = text.length;
  for (let i = text.length - 1; i >= 0; i--) end[i] = isToken(text.charCodeAt(i)) ? end[i + 1] : i;
  return end;
}

/** runStarts[i]: where the run of token characters containing i begins (i itself when text[i] is not one). */
function runStarts(text) {
  const start = new Int32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    start[i] = isToken(text.charCodeAt(i)) && i > 0 && isToken(text.charCodeAt(i - 1)) ? start[i - 1] : i;
  }
  start[text.length] = text.length;
  return start;
}

/** next[i]: the first index at or after i whose character satisfies `stop`, or text.length. */
function nextStops(text, stop) {
  const next = new Int32Array(text.length + 1);
  next[text.length] = text.length;
  for (let i = text.length - 1; i >= 0; i--) next[i] = stop(text[i]) ? i : next[i + 1];
  return next;
}

/** String.prototype.replace for a scanner's matches: the replacer gets the arguments a regex replace gives. */
function replaceMatches(text, matches, replacer) {
  let out = '';
  let last = 0;
  for (const m of matches) {
    out += text.slice(last, m.index) + replacer(...m, m.index, text);
    last = m.index + m[0].length;
  }
  return out + text.slice(last);
}

/** A rule whose matches come from `scan(text)` (regex-style arrays with an index). `re` works with String.replace. */
function scanRule(id, severity, scan, extra = {}) {
  return { id, severity, scan, ...extra, re: { [Symbol.replace]: (text, replacer) => replaceMatches(text, scan(text), replacer) } };
}

/** The matches of a rule in one line: from its scanner, or from its global regex. */
function matchesOf(rule, line) {
  if (rule.scan) return rule.scan(line);
  rule.re.lastIndex = 0;
  const out = [];
  let m;
  while ((m = rule.re.exec(line))) out.push(m);
  return out;
}

// credential-url: scheme://user:password@rest. The scheme is a run of [a-z0-9+.-] that starts at a letter at a word
// boundary; the user ends at a ":", the password at an "@", the rest at a quote or whitespace. Each "://" is looked at
// once and the stop positions come from tables, so the scan is linear.
const USER_STOP = /[\s:/@'"]/;
const PASSWORD_STOP = /[\s@'"]/;
const REST_STOP = /[\s'"]/;

function scanCredentialUrls(text) {
  const matches = [];
  if (!text.includes('://')) return matches;
  let passwordEnds = null;
  let restEnds = null;
  let lastEnd = 0;
  for (let p = text.indexOf('://'); p !== -1; p = text.indexOf('://', p + 1)) {
    if (p < lastEnd) continue;
    let s = p;
    while (s > lastEnd && SCHEME_CHAR.test(text[s - 1])) s--;
    let start = -1;
    for (let i = s; i < p && start < 0; i++) if (LETTER.test(text[i]) && (i === 0 || !WORD.test(text[i - 1]))) start = i;
    if (start < 0) continue;
    let colon = p + 3;
    while (colon < text.length && !USER_STOP.test(text[colon])) colon++;
    if (colon === p + 3 || text[colon] !== ':') continue;
    passwordEnds ??= nextStops(text, (ch) => PASSWORD_STOP.test(ch));
    const at = passwordEnds[colon + 1];
    if (at === colon + 1 || text[at] !== '@') continue;
    restEnds ??= nextStops(text, (ch) => REST_STOP.test(ch));
    const end = restEnds[at + 1];
    if (end === at + 1) continue;
    const m = [text.slice(start, end), text.slice(colon + 1, at)];
    m.index = start;
    matches.push(m);
    lastEnd = end;
  }
  return matches;
}

// jwt: eyJ<part>.eyJ<part>.<part>, each part 10 or more of [A-Za-z0-9_-], the first at a word boundary.
function scanJwt(text) {
  const matches = [];
  let ends = null;
  let lastEnd = 0;
  for (let p = text.indexOf('eyJ'); p !== -1; p = text.indexOf('eyJ', p + 1)) {
    if (p < lastEnd || (p > 0 && WORD.test(text[p - 1]))) continue;
    ends ??= runEnds(text);
    const e1 = ends[p + 3];
    if (e1 - (p + 3) < 10 || text[e1] !== '.' || !text.startsWith('eyJ', e1 + 1)) continue;
    const e2 = ends[e1 + 4];
    if (e2 - (e1 + 4) < 10 || text[e2] !== '.') continue;
    const e3 = ends[e2 + 1];
    if (e3 - (e2 + 1) < 10) continue;
    const m = [text.slice(p, e3)];
    m.index = p;
    matches.push(m);
    lastEnd = e3;
  }
  return matches;
}

// name-value-secret: \b[A-Za-z0-9_-]*(secret word)[A-Za-z0-9_-]*\s*=\s*(?![$(<])([^\s;&|'"]{6,}). The match starts at the
// first word character of a run of token characters that holds a secret word. Every word in one run decides the same
// way (the run's end is the same), so a run is decided once.
const NAME_WORD = /password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential/gi;
const VALUE_STOP = /[\s;&|'"]/;

function scanNameValue(text) {
  const matches = [];
  let starts = null;
  let ends = null;
  let valueEnds = null;
  let lastEnd = 0;
  let lastRun = -1;
  for (const word of text.matchAll(NAME_WORD)) {
    starts ??= runStarts(text);
    const run = starts[word.index];
    if (run === lastRun) continue;
    lastRun = run;
    let s = run;
    while (!WORD.test(text[s])) s++;
    if (s < lastEnd) continue;
    ends ??= runEnds(text);
    let j = ends[word.index];
    while (j < text.length && SPACE.test(text[j])) j++;
    if (text[j] !== '=') continue;
    j++;
    while (j < text.length && SPACE.test(text[j])) j++;
    if (text[j] === '$' || text[j] === '(' || text[j] === '<') continue;
    valueEnds ??= nextStops(text, (ch) => VALUE_STOP.test(ch));
    const end = valueEnds[j];
    if (end - j < 6) continue;
    const m = [text.slice(s, end), text.slice(j, end)];
    m.index = s;
    matches.push(m);
    lastEnd = end;
  }
  return matches;
}

// `secret`: the capture group that holds the secret value (the placeholder test applies to it, never to the whole
// match: a host such as db.example.org must not excuse a real password). Without it the whole match is the secret.
const SECRET_RULES = [
  { id: 'private-key', severity: 'high', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'aws-access-key-id', severity: 'high', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_])/g },
  { id: 'aws-secret-access-key', severity: 'high', re: /\b(?:aws_)?secret_?access_?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi, secret: 1 },
  { id: 'aws-session-token', severity: 'high', re: /\baws_session_token["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{16,})["']?/gi, secret: 1 },
  { id: 'github-token', severity: 'high', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})(?![A-Za-z0-9_])/g },
  { id: 'gitlab-token', severity: 'high', re: /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_])/g },
  { id: 'slack-token', severity: 'high', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_])/g },
  { id: 'slack-webhook', severity: 'high', re: /\bhooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]{12,}/g },
  { id: 'stripe-key', severity: 'high', re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g },
  { id: 'google-api-key', severity: 'high', re: /\bAIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_])/g },
  { id: 'anthropic-key', severity: 'high', re: /\bsk-ant-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_])/g },
  { id: 'openai-key', severity: 'high', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_])/g },
  { id: 'npm-token', severity: 'high', re: /\bnpm_[A-Za-z0-9]{36,}(?![A-Za-z0-9_])/g },
  { id: 'npmrc-auth-token', severity: 'high', re: /_authToken\s*=\s*["']?([^\s"']{8,})/g, secret: 1 },
  { id: 'sendgrid-key', severity: 'high', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_])/g },
  { id: 'huggingface-token', severity: 'high', re: /\bhf_[A-Za-z0-9]{30,}(?![A-Za-z0-9_])/g },
  { id: 'twilio-key', severity: 'high', re: /\bSK[0-9a-f]{32}(?![A-Za-z0-9_])/g },
  { id: 'azure-account-key', severity: 'high', re: /\bAccountKey=([A-Za-z0-9+/=]{40,})/g, secret: 1 },
  scanRule('jwt', 'medium', scanJwt),
  scanRule('credential-url', 'high', scanCredentialUrls, { secret: 1 }),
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
  scanRule('name-value-secret', undefined, scanNameValue, { secret: 1 }),
  // The relaxed final stage. It runs after every rule above, so it only adds redactions those rules left out: a token
  // followed by "_" or a letter, or a longer tail. The prefix and the body must look like a real token (the body is
  // what the placeholder test sees), and the trailing token characters are part of the token. findSecrets uses the
  // rules above only, so this stage adds no finding to the source scan.
  { id: 'github-token', severity: 'high', re: /\bgh[pousr]_([A-Za-z0-9]{36,})[A-Za-z0-9_]*/g, secret: 1 },
  { id: 'slack-token', severity: 'high', re: /\bxox[abprs]-([A-Za-z0-9-]{10,})[A-Za-z0-9_-]*/g, secret: 1 },
  { id: 'stripe-key', severity: 'high', re: /\b[rs]k_(?:live|test)_([A-Za-z0-9]{20,})[A-Za-z0-9_]*/g, secret: 1 },
  { id: 'google-api-key', severity: 'high', re: /\bAIza([0-9A-Za-z_-]{35})[0-9A-Za-z_-]*/g, secret: 1 },
  { id: 'npm-token', severity: 'high', re: /\bnpm_([A-Za-z0-9]{36,})[A-Za-z0-9_]*/g, secret: 1 },
  { id: 'huggingface-token', severity: 'high', re: /\bhf_([A-Za-z0-9]{30,})[A-Za-z0-9_]*/g, secret: 1 },
  // Once more after the token rules: a token they redacted leaves a marker, and the marker's colon can complete a
  // "user:password@" shape the first credential-url pass could not see. One pass then reaches a fixed point.
  scanRule('credential-url', 'high', scanCredentialUrls, { secret: 1 }),
];

// A whole PEM/PGP block, header through END line (or to the end of a truncated text).
const KEY_BLOCK = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g;

// Values that look like secrets but are placeholders.
// The bracket forms are bounded (200 characters, no nested brackets): an unbounded [^>]+ or [^}]+ rescans the rest of a
// long value from every "<" or "${", which is quadratic. Realistic placeholders (<your-password>, ${PASSWORD},
// ${DB_PASS:-x}) are far shorter than the bound.
const PLACEHOLDER = /(?:x{6,}|\*{4,}|<[^<>]{1,200}>|\$\{[^{}]{1,200}\}|changeme|example|placeholder|dummy|your[_-]|redacted|test[_-]?(?:key|token|secret))/i;
// A [REDACTED:<rule>] marker inserted by an earlier rule is not part of the value (its word "redacted" is no placeholder).
// Rule ids are short, so the marker body is bounded too (an unbounded one rescans from every "[REDACTED:").
const REDACTED_MARKER = /\[REDACTED:[^\]]{0,100}\]/g;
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
    let hash = null; // the line's hash is computed once, for the first finding on it
    for (const rule of SECRET_RULES) {
      for (const m of matchesOf(rule, line)) {
        if (!isPlaceholder(secretOf(rule, m))) {
          hash ??= lineHash(line);
          findings.push({ rule: rule.id, severity: rule.severity, line: i + 1, preview: preview(m[1] || m[0]), hash });
        }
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
