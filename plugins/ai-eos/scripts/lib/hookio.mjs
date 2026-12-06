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

// While a guard runs, its output is held here and written only when it finishes without an error (see runGuard).
let held = null;

export function emit(obj) {
  if (held) held.push(JSON.stringify(obj));
  else process.stdout.write(JSON.stringify(obj));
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

/**
 * The actor a guard input names: 'main', 'agent', or null when it cannot be determined (agent_type or agent_id present but
 * not a string, or an input that is not an object). Only well-formed identities are trusted.
 */
export function guardActorKind(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { agent_type: type, agent_id: id } = input;
  // A non-string identity field: nobody can tell whether this call comes from an agent.
  if ((type !== undefined && type !== null && typeof type !== 'string') || (id !== undefined && id !== null && typeof id !== 'string')) return null;
  return type && id ? 'agent' : 'main';
}

/**
 * Run a guard hook (guard-bash, guard-write, guard-read) fail closed. Anything the guard cannot read or finish is judged
 * UNKNOWN: unreadable, empty or non-object stdin (which also exits 1), an identity that is not a string, a tool_input the hook's `check`
 * rejects (it returns a reason) and any exception deny for agents and ask for the main session; when the actor cannot be
 * determined the call is denied. The hook's own output is written only if it finishes without an error.
 */
export async function runGuard(name, fn, check) {
  let input = null;
  let why = null;
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    // Empty stdin: there is no call the guard could judge.
    if (!raw) why = 'empty hook input';
    else input = JSON.parse(raw);
  } catch (err) {
    why = `unreadable hook input (${err.message})`;
  }
  const kind = why ? null : guardActorKind(input);
  // Not an object, or an identity that is not a string: deny, since the actor is unknown.
  if (!why && !kind) why = 'malformed hook input (not an object, or agent_type/agent_id not a string)';
  // No tool_input at all: no tool call to judge (an empty payload, as the hook contract has it), so no opinion.
  if (!why && input.tool_input === undefined) return;
  // A tool_input the hook cannot read (null, not an object, a non-string path or command).
  if (!why) {
    const ti = input.tool_input;
    // A cwd that is not a plain path: the guard cannot tell which project (and which rules) the call is in.
    if (input.cwd !== undefined && input.cwd !== null && (typeof input.cwd !== 'string' || input.cwd.includes('\0'))) why = 'cwd is not a plain path';
    else if (!ti || typeof ti !== 'object' || Array.isArray(ti)) why = 'tool_input is missing or not an object';
    else why = check ? check(ti, input) : null;
  }
  if (!why) {
    held = [];
    try {
      await fn(input);
      const out = held;
      held = null;
      for (const line of out) process.stdout.write(line);
      return;
    } catch (err) {
      held = null;
      why = `internal error (${err.message})`;
    }
  }
  process.stderr.write(`AI-EOS ${name}: ${why}\n`);
  // Unreadable input, or no actor, also exits 1 (the hook contract): hooks.json registers the guards with onFailure "block".
  if (kind === null) process.exitCode = 1;
  const decision = kind === 'main' ? 'ask' : 'deny';
  const tail = kind === 'main' ? 'confirm the call yourself.' : 'the call is denied.';
  preToolDecision(decision, `AI-EOS guard (${name}) could not judge this call: ${why}; ${tail}`);
}

export { normalizeAbs };
