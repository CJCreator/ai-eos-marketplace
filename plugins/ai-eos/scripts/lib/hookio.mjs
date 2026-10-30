// Shared plumbing for hook entry scripts: stdin parsing, root resolution, output contract.
// Contract (verified against Claude Code 2.1.314): exit 0 + optional JSON on stdout;
// PreToolUse decisions via hookSpecificOutput.permissionDecision; Stop/SubagentStop via
// top-level decision:"block". Internal errors exit 1; guard hooks are registered with
// onFailure:"block" so a crash fails closed.
import path from 'node:path';
import { readJson, readStdinJson } from './io.mjs';
import { canonicalPath, isUncPath, normalizeAbs, resolveProjectRoot } from './paths.mjs';

export function hookRoot(input) {
  return resolveProjectRoot({ cwd: typeof input.cwd === 'string' ? input.cwd : process.cwd() });
}

/** Canonical absolute path for a tool-supplied path (aliases, ADS and 8.3 names resolved). */
export function absFromInput(input, file, root) {
  const raw = String(file);
  if (isUncPath(raw)) return { abs: raw.replace(/\\/g, '/'), unc: true };
  const joined = path.isAbsolute(raw) || /^(\\\\|\/\/)\?/.test(raw) ? raw : path.join(typeof input.cwd === 'string' ? input.cwd : root, raw);
  const abs = canonicalPath(joined);
  return { abs, unc: isUncPath(abs) };
}

/** Read engine JSON without letting a corrupted file lock every tool call. */
export function safeJson(file, fallback) {
  try {
    return { value: readJson(file, fallback), corrupt: false };
  } catch {
    return { value: fallback, corrupt: true };
  }
}

export function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

export function preToolDecision(decision, reason) {
  emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } });
}

export async function runHook(name, fn) {
  let input;
  try {
    input = await readStdinJson();
  } catch (err) {
    process.stderr.write(`AI-EOS ${name}: unreadable hook input (${err.message})\n`);
    process.exitCode = 1;
    return;
  }
  try {
    await fn(input);
  } catch (err) {
    process.stderr.write(`AI-EOS ${name} hook error: ${err.message}\n`);
    process.exitCode = 1;
  }
}

export { normalizeAbs };
