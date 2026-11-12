// Notifications outside the terminal (1.9.0, item 6): a parked decision, a BLOCKED or COMPLETED workflow, an
// overdue task or a budget threshold reaches the developer through the channels of `notify` in
// ai-eos.config.json, so an unattended run needs no one at the keyboard.
//
//   notify: { channels: [ { type: 'command', run: '<shell command>' | ['argv', …], timeout_s? }
//                       | { type: 'webhook', url_env: 'ENV_VAR_NAME', timeout_s? }
//                       | { type: 'desktop' } ],
//             on: ['decision', 'blocked', 'completed', 'overdue', 'budget'], max_per_hour, code_ttl_minutes }
//
// - command: the payload is written to the command's stdin as one JSON object. A string without shell syntax
//   (and every argv array) runs without a shell; a string with pipes, redirections or quoting runs in the
//   platform shell.
// - webhook: POSTs the payload as JSON. The URL is a secret-like value, so the config names the environment
//   variable that holds it (`url_env`); the schema refuses a URL in the file.
// - desktop: best effort (notify-send, osascript, PowerShell); skipped silently when the tool is missing.
//
// Delivery never blocks and never throws: the caller records a `queued` line in engineering/.ai-eos/notify.jsonl
// (gitignored; it is also the de-duplication and rate-limit record) and hands the job to a detached Node process
// (this file run with --deliver), which writes one result line per channel. AIEOS_NOTIFY_SYNC=1 delivers in a
// child process the caller waits for (tests). Each item notifies once; a state event once per transition.
//
// Reply codes: a notification for an inbox item carries a one-time 4-character code (`D-003 · reply code 7F2K`).
// The caller (lib/inbox.mjs) stores it on the item; the prompt hook accepts `/ai-eos:decide D-003 allow 7F2K`
// only while the code matches and has not expired. The code is proof of intent, not a new authority: the answer
// is still the developer's typed input, recorded by the UserPromptExpansion hook.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { ensureDir, nowIso, readJson, withLock } from './io.mjs';
import { workspace } from './paths.mjs';
import { redact } from './secrets.mjs';

export const NOTIFY_EVENTS = ['decision', 'blocked', 'completed', 'overdue', 'budget'];
export const NOTIFY_DEFAULTS = Object.freeze({ channels: [], on: [...NOTIFY_EVENTS], max_per_hour: 30, code_ttl_minutes: 1440 });
export const NOTIFY_LOG = 'notify.jsonl';
/** Reply-code alphabet: no vowels (no words), no 0/1/O/I (no misreading). A code always has a digit and a letter. */
export const CODE_ALPHABET = '23456789BCDFGHJKLMNPQRSTVWXZ';
export const CODE_RE = /^(?=.*[2-9])(?=.*[A-Z])[2-9A-Z]{4}$/;
const DEFAULT_TIMEOUT_S = 10;
const ROTATE_BYTES = 1024 * 1024;
const TEXT_MAX = 400;
const SELF = fileURLToPath(import.meta.url);

export function notifyLogPath(root) {
  return `${workspace(root).dot}/${NOTIFY_LOG}`;
}

/** The effective `notify` block: null when no channel is configured (nothing is ever sent). */
export function notifySettings(config) {
  const n = config?.notify;
  if (!n || typeof n !== 'object' || !Array.isArray(n.channels) || !n.channels.length) return null;
  return {
    channels: n.channels.filter((c) => c && typeof c === 'object' && ['command', 'webhook', 'desktop'].includes(c.type)),
    on: Array.isArray(n.on) ? n.on.filter((e) => NOTIFY_EVENTS.includes(e)) : [...NOTIFY_EVENTS],
    max_per_hour: Number.isFinite(n.max_per_hour) ? n.max_per_hour : NOTIFY_DEFAULTS.max_per_hour,
    code_ttl_minutes: Number.isFinite(n.code_ttl_minutes) ? n.code_ttl_minutes : NOTIFY_DEFAULTS.code_ttl_minutes,
  };
}

/** A fresh reply code: 4 characters of CODE_ALPHABET with at least one digit and one letter. */
export function newReplyCode(random = crypto.randomInt) {
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[random(CODE_ALPHABET.length)];
    if (CODE_RE.test(code)) return code;
  }
}

/** Does this typed token look like a reply code (so the hook checks it instead of reading it as text)? */
export function looksLikeCode(token) {
  return CODE_RE.test(String(token ?? '').toUpperCase());
}

/** The worktree (feature) this checkout belongs to, from its pointer; null in the main checkout. */
export function featureName(root) {
  try {
    const p = readJson(`${workspace(root).dot}/worktree.json`, null);
    return p && typeof p.name === 'string' ? p.name : null;
  } catch {
    return null;
  }
}

const clip = (s, n = TEXT_MAX) => {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

function readLog(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

function appendLog(root, lines) {
  const file = notifyLogPath(root);
  ensureDir(path.dirname(file));
  try {
    if (fs.statSync(file).size > ROTATE_BYTES) fs.renameSync(file, `${file.slice(0, -'.jsonl'.length)}.1.jsonl`);
  } catch { /* no log yet */ }
  fs.appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
}

/**
 * Decide whether to send and record the decision (one `queued`, `duplicate` or `rate_limited` line), under the
 * log's lock. `key` de-duplicates: a key already queued is never sent again, unless `windowMs` is set and the
 * last one is older than that. Returns 'queued' | 'duplicate' | 'rate_limited'.
 */
function admit(root, settings, { event, key, item = null, windowMs = null }, now = Date.now()) {
  const file = notifyLogPath(root);
  ensureDir(path.dirname(file));
  return withLock(`${file}.lock`, () => {
    const log = readLog(file);
    const queued = log.filter((l) => l.status === 'queued');
    const same = queued.filter((l) => l.key === key);
    let status = 'queued';
    if (same.length && (windowMs === null || now - Date.parse(same.at(-1).at) < windowMs)) status = 'duplicate';
    else if (queued.filter((l) => now - Date.parse(l.at) < 3600_000).length >= settings.max_per_hour) status = 'rate_limited';
    appendLog(root, [{ at: new Date(now).toISOString(), event, key, item, status }]);
    return status;
  });
}

/** The payload every channel receives (stdin JSON, webhook body, desktop text). */
export function buildPayload(root, { event, title, text, item = null, reply = null, code = null }) {
  const feature = featureName(root);
  return {
    source: 'ai-eos',
    event,
    // The payload leaves the machine (webhook, command): a token quoted in a failure summary must not go with it.
    title: clip(redact(title), 120),
    text: clip(redact(text)),
    project: path.basename(root),
    feature,
    worktree: feature ? root : null,
    item: item ? { ...item, summary: typeof item.summary === 'string' ? redact(item.summary) : item.summary } : item,
    reply_code: code,
    reply,
    at: nowIso(),
  };
}

/**
 * Send one notification: admit it (de-duplicate, rate-limit), then deliver it in the background.
 * Returns { status, payload } ('off' when the event is not configured). Never throws.
 */
export function send(root, { event, key, title, text, item = null, reply = null, code = null, windowMs = null, config = null }) {
  try {
    const settings = notifySettings(config || loadConfig(root).config);
    if (!settings || !settings.on.includes(event) || !settings.channels.length) return { status: 'off', payload: null };
    const status = admit(root, settings, { event, key, item: item?.id ?? null, windowMs });
    if (status !== 'queued') return { status, payload: null };
    const payload = buildPayload(root, { event, title, text, item, reply, code });
    dispatchJob(root, { root, key, payload, channels: settings.channels });
    return { status, payload };
  } catch {
    return { status: 'error', payload: null };
  }
}

/** Hand a job to the delivery process: detached and unreferenced, or waited for under AIEOS_NOTIFY_SYNC=1. */
function dispatchJob(root, job) {
  const env = { ...process.env, AIEOS_NOTIFY_JOB: JSON.stringify(job) };
  const args = [SELF, '--deliver'];
  if (process.env.AIEOS_NOTIFY_SYNC === '1') {
    const budget = job.channels.reduce((n, c) => n + (Number(c.timeout_s) || DEFAULT_TIMEOUT_S), 0) * 1000 + 5000;
    spawnSync(process.execPath, args, { env, stdio: 'ignore', timeout: budget, windowsHide: true });
    return;
  }
  const child = spawn(process.execPath, args, { env, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* logged by nobody: the queued line stays without a result */ });
  child.unref();
}

/** The notification of a newly parked inbox item, and the reply code it carries. Returns { code, expires_at } or null. */
export function notifyItem(root, item, { config = null } = {}) {
  try {
    const cfg = config || loadConfig(root).config;
    const settings = notifySettings(cfg);
    const event = item.kind === 'budget' ? 'budget' : 'decision';
    if (!settings || !settings.on.includes(event)) return null;
    const code = newReplyCode();
    const feature = featureName(root);
    const option = item.kind === 'budget' ? 'raise <usd>' : (item.recommended || (item.options || [])[0] || '<answer>');
    const reply = `/ai-eos:decide ${item.id} ${option} ${code}`;
    const where = feature ? ` · in worktree ${feature}` : '';
    const opts = (item.options || []).join(' | ') || 'free-text answer';
    const text = `${item.id} · reply code ${code}${where}: ${item.summary} (options: ${opts}). Answer by typing ${reply} in a Claude Code session of this ${feature ? 'worktree' : 'repository'}.`;
    const result = send(root, {
      event, key: `item:${item.id}:${item.created_at}`, title: `AI-EOS decision ${item.id}${feature ? ` (${feature})` : ''}`, text,
      item: { id: item.id, kind: item.kind, summary: item.summary, options: item.options || [], recommended: item.recommended ?? null },
      reply, code, config: cfg,
    });
    if (result.status !== 'queued') return null;
    return { code, issued_at: nowIso(), expires_at: new Date(Date.now() + settings.code_ttl_minutes * 60000).toISOString() };
  } catch {
    return null;
  }
}

/** BLOCKED / COMPLETED workflow transitions (called by lib/state.mjs after the record is written). Never throws. */
export function notifyTransition(root, { from, to, reason = '' }) {
  if (to !== 'BLOCKED' && to !== 'COMPLETED') return null;
  try {
    let wf = null;
    let n = 0;
    try {
      const s = readJson(workspace(root).state, null);
      wf = s?.workflow_id ?? null;
      n = Array.isArray(s?.history) ? s.history.length : 0;
    } catch { /* unreadable state: still notify */ }
    const feature = featureName(root);
    const event = to === 'BLOCKED' ? 'blocked' : 'completed';
    const text = to === 'BLOCKED'
      ? `Workflow ${wf ?? ''} is BLOCKED (from ${from}): ${reason || 'see /ai-eos:status'}. Look at it with /ai-eos:status${feature ? ` in worktree ${feature}` : ''}.`
      : `Workflow ${wf ?? ''} COMPLETED${feature ? ` in worktree ${feature}` : ''}: ${reason || 'all completion gates passed'}.`;
    return send(root, { event, key: `state:${wf}:${to}:${n}`, title: `AI-EOS ${to}${feature ? ` (${feature})` : ''}`, text }).status;
  } catch {
    return null;
  }
}

/** Generic engine event (overdue, budget threshold): `key` de-duplicates. Never throws. */
export function notifyEvent(root, event, { key, title, text, config = null }) {
  return send(root, { event, key, title, text, config }).status;
}

// ---------------------------------------------------------------- detection (1.9.1)

export const WEBHOOK_ENV = 'AIEOS_NOTIFY_WEBHOOK';

/** Is `cmd` an executable on PATH? (The only part of detection that touches the file system.) */
export function whichOnPath(cmd, env = process.env, platform = process.platform) {
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32' ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)] : [''];
  for (const dir of String(env.PATH || env.Path || '').split(sep).filter(Boolean)) {
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(dir, cmd + ext)).isFile()) return true;
      } catch { /* not here */ }
    }
  }
  return false;
}

/**
 * Channels this machine can use without any configuration: pure apart from the injectable `which(cmd)`.
 * Returns { channels: [{type:'desktop'} | {type:'webhook', url_env}], notes: [string] }.
 * - desktop: notify-send (linux, with a desktop session in env), osascript (darwin), powershell (win32).
 * - webhook: the AIEOS_NOTIFY_WEBHOOK variable holds an https URL (or http to localhost); the URL itself is
 *   never returned, only the variable's name.
 */
export function detectChannels(env = process.env, platform = process.platform, which = (c) => whichOnPath(c, env, platform)) {
  const channels = [];
  const notes = [];
  const tool = { linux: 'notify-send', darwin: 'osascript', win32: 'powershell' }[platform];
  if (!tool) notes.push(`no desktop notifier for platform ${platform}`);
  else if (!which(tool)) notes.push(`desktop: ${tool} not found`);
  else if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.DBUS_SESSION_BUS_ADDRESS) notes.push('desktop: no desktop session in this environment');
  else channels.push({ type: 'desktop' });
  if (env[WEBHOOK_ENV]) {
    const { url, error } = webhookUrl({ url_env: WEBHOOK_ENV }, env);
    if (url) channels.push({ type: 'webhook', url_env: WEBHOOK_ENV });
    else notes.push(`webhook: ${error}`);
  } else {
    notes.push(`webhook: ${WEBHOOK_ENV} is not set`);
  }
  return { channels, notes };
}

/** Channels of `detected` not already present in `existing` (same type and, for webhooks, same url_env). */
export function newChannels(existing, detected) {
  const have = Array.isArray(existing) ? existing : [];
  return detected.filter((d) => !have.some((c) => c && c.type === d.type && (d.type !== 'webhook' || c.url_env === d.url_env)));
}

/** One test notification through `channels`, delivered in this process; returns the per-channel results. */
export async function sendTest(root, channels) {
  const payload = buildPayload(root, { event: 'decision', title: 'AI-EOS test notification', text: 'This is a test from `aieos notify test`. If you can read it, this channel works.' });
  return deliver({ root, key: `test:${Date.now()}`, payload, channels });
}

// ---------------------------------------------------------------- delivery (the detached process)

/** Does a command string need a shell (pipes, redirections, quoting, variables, globs)? */
export function needsShell(run) {
  return /[|&;<>()$`"'\\*?~\n{}[\]]/.test(run);
}

function runProcess(cmd, args, { input = null, timeoutMs, shell = false, env = process.env }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    let child;
    try {
      child = spawn(cmd, args, { shell, env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    } catch (err) {
      finish({ ok: false, code: null, error: err.code || err.message });
      return;
    }
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish({ ok: false, code: null, error: 'timeout' }); }, timeoutMs);
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-300); });
    child.on('error', (err) => { clearTimeout(timer); finish({ ok: false, code: null, error: err.code || err.message }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ ok: code === 0, code, error: code === 0 ? null : clip(stderr, 200) || `exit ${code}` }); });
    child.stdin.on('error', () => { /* the command did not read stdin */ });
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function deliverCommand(channel, payload) {
  const timeoutMs = (Number(channel.timeout_s) || DEFAULT_TIMEOUT_S) * 1000;
  const input = `${JSON.stringify(payload)}\n`;
  if (Array.isArray(channel.run)) {
    if (!channel.run.length) return { status: 'failed', detail: 'empty run' };
    const r = await runProcess(channel.run[0], channel.run.slice(1), { input, timeoutMs });
    return { status: r.ok ? 'sent' : 'failed', detail: r.error };
  }
  const run = String(channel.run || '').trim();
  if (!run) return { status: 'failed', detail: 'empty run' };
  const r = needsShell(run)
    ? await runProcess(run, [], { input, timeoutMs, shell: true })
    : await runProcess(run.split(/\s+/)[0], run.split(/\s+/).slice(1), { input, timeoutMs });
  return { status: r.ok ? 'sent' : 'failed', detail: r.error };
}

/** Webhook URL from the environment variable `url_env` names; only https, or http to the local machine. */
export function webhookUrl(channel, env = process.env) {
  const name = channel?.url_env;
  if (typeof name !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(name)) return { url: null, error: 'url_env must name an environment variable' };
  const raw = env[name];
  if (!raw) return { url: null, error: `environment variable ${name} is not set` };
  let u;
  try { u = new URL(raw); } catch { return { url: null, error: `${name} is not a URL` }; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return { url: null, error: `${name} must be an https URL` };
  return { url: u.toString(), error: null };
}

async function deliverWebhook(channel, payload) {
  const { url, error } = webhookUrl(channel);
  if (!url) return { status: 'skipped', detail: error };
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      signal: AbortSignal.timeout((Number(channel.timeout_s) || DEFAULT_TIMEOUT_S) * 1000),
    });
    return { status: res.ok ? 'sent' : 'failed', detail: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { status: 'failed', detail: clip(err?.name === 'TimeoutError' ? 'timeout' : err?.message || String(err), 200) };
  }
}

/** The desktop notifier for this platform: [cmd, args] with the text passed through the environment. */
export function desktopCommand(platform = process.platform) {
  if (platform === 'darwin') return ['osascript', ['-e', 'display notification (system attribute "AIEOS_NOTIFY_TEXT") with title (system attribute "AIEOS_NOTIFY_TITLE")']];
  if (platform === 'win32') {
    const ps = 'Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(8000, $env:AIEOS_NOTIFY_TITLE, $env:AIEOS_NOTIFY_TEXT, "Info"); Start-Sleep -Seconds 9; $n.Dispose()';
    return ['powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]];
  }
  return ['notify-send', ['--app-name=AI-EOS', '--', '$TITLE', '$TEXT']];
}

async function deliverDesktop(channel, payload) {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.DBUS_SESSION_BUS_ADDRESS) {
    return { status: 'skipped', detail: 'no desktop session' };
  }
  const [cmd, rawArgs] = desktopCommand();
  const args = rawArgs.map((a) => (a === '$TITLE' ? payload.title : a === '$TEXT' ? payload.text : a));
  const env = { ...process.env, AIEOS_NOTIFY_TITLE: payload.title, AIEOS_NOTIFY_TEXT: payload.text };
  const r = await runProcess(cmd, args, { timeoutMs: (Number(channel.timeout_s) || DEFAULT_TIMEOUT_S) * 1000 + (process.platform === 'win32' ? 10000 : 0), env });
  if (!r.ok && r.error === 'ENOENT') return { status: 'skipped', detail: `${cmd} not available` };
  return { status: r.ok ? 'sent' : 'failed', detail: r.error };
}

/** Deliver one job to every channel, logging one line per channel. Exported for tests; never throws. */
export async function deliver(job) {
  const results = [];
  for (const [i, channel] of (job.channels || []).entries()) {
    let r;
    try {
      if (channel.type === 'command') r = await deliverCommand(channel, job.payload);
      else if (channel.type === 'webhook') r = await deliverWebhook(channel, job.payload);
      else if (channel.type === 'desktop') r = await deliverDesktop(channel, job.payload);
      else r = { status: 'skipped', detail: `unknown channel type ${channel.type}` };
    } catch (err) {
      r = { status: 'failed', detail: clip(err?.message || String(err), 200) };
    }
    results.push({ at: nowIso(), event: job.payload?.event ?? null, key: job.key, item: job.payload?.item?.id ?? null, channel: i, type: channel.type, status: r.status, detail: r.detail ?? null });
  }
  try { if (job.root) appendLog(job.root, results); } catch { /* the log is best effort */ }
  return results;
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[2] === '--deliver' && process.argv[1] && real(process.argv[1]) === real(SELF)) {
  let job = null;
  try { job = JSON.parse(process.env.AIEOS_NOTIFY_JOB || 'null'); } catch { job = null; }
  delete process.env.AIEOS_NOTIFY_JOB;
  if (job) {
    deliver(job).then(() => { process.exitCode = 0; }, () => { process.exitCode = 0; });
  }
}
