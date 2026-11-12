// Which Claude Code is running this hook? Hook payloads carry no version, so it is read from the session
// transcript (every line carries "version"), else from `claude --version`, else from the environment.
// The minimum is defined here once (docs and skills quote it). Unknown is never an error: callers stay silent.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export const MIN_HOST_VERSION = '2.1.314';
/** What the plugin needs from the host, named in the upgrade message. */
export const HOST_FEATURES = 'UserPromptExpansion hooks (typed approvals), onFailure:"block" on PreToolUse guards, and plugin modules';
const VERSION = /(\d+)\.(\d+)\.(\d+)/;
const PROBE_TIMEOUT_MS = 3000;
const TRANSCRIPT_BYTES = 64 * 1024;

/** [major, minor, patch] of the first x.y.z in a string, or null. */
export function parseVersion(text) {
  const m = VERSION.exec(String(text ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** -1, 0 or 1; null when either side has no version. */
export function compareVersions(a, b) {
  const x = Array.isArray(a) ? a : parseVersion(a);
  const y = Array.isArray(b) ? b : parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** Version from the first 64 KB of a JSONL transcript ("version":"2.1.322"), or null. */
export function versionFromTranscript(file) {
  if (typeof file !== 'string' || !file) return null;
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(TRANSCRIPT_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = /"version"\s*:\s*"(\d+\.\d+\.\d+)/.exec(buf.toString('utf8', 0, n));
    return m ? m[1] : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** Version printed by `claude --version` ("2.1.322 (Claude Code)"), or null. Bounded by a 3 s timeout. */
export function versionFromBinary(env = process.env) {
  try {
    const bin = env.CLAUDE_CODE_EXECPATH || 'claude';
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true, shell: process.platform === 'win32' && !env.CLAUDE_CODE_EXECPATH, env });
    if (r.error || r.status !== 0) return null;
    const m = /(\d+\.\d+\.\d+)/.exec(r.stdout || '');
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * The host version as { version, source } or null when unknown. Order: transcript, binary, env (the env value can be
 * stale, so it comes last).
 * @param {{ transcript_path?: string }} input
 */
export function hostVersion(input = {}, { env = process.env, probeBinary = true } = {}) {
  const t = versionFromTranscript(input?.transcript_path);
  if (t) return { version: t, source: 'transcript' };
  if (probeBinary) {
    const b = versionFromBinary(env);
    if (b) return { version: b, source: 'binary' };
  }
  const e = parseVersion(env.CLAUDE_CODE_VERSION);
  return e ? { version: e.join('.'), source: 'env' } : null;
}

/** True only when the version is known and below the minimum. */
export function belowMinimum(version, min = MIN_HOST_VERSION) {
  return compareVersions(version, min) === -1;
}

/** The notice shown at SessionStart for an old host. */
export function oldHostMessage(version) {
  return `AI-EOS needs Claude Code ${MIN_HOST_VERSION} or newer, this is ${version}. Older hosts do not run the plugin's ${HOST_FEATURES} as designed, so the guards may be bypassed or not run. Upgrade Claude Code (claude update) and restart the session.`;
}
