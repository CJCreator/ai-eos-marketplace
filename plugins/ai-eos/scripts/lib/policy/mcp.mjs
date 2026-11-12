// MCP tool policy (PreToolUse matcher mcp__.*). Pure decision function used by hooks/scripts/guard-mcp.mjs.
//   - inside a workspace, a call whose input references engineering/.ai-eos (any tool) is denied: the engine
//     records are written only by the aieos CLI and the developer's typed commands;
//   - a tool whose name says it changes something (create, delete, send, merge, …) is an `ask`
//     (category mcp_mutation) unless the developer listed it in guards.mcp_allow_tools;
//   - read-only looking tools, and everything outside a workspace, get no opinion.
// A tool name is a guess about intent, not a boundary: dispatcher tools that take the real operation as an
// argument are only caught by the `method`/`action`/`operation` input field check.
import { matchAny } from '../glob.mjs';
import { isSecretPath, NOCASE, targetTouchesEngine } from './paths.mjs';

export const MUTATING_TOKENS = new Set([
  'write', 'create', 'update', 'delete', 'remove', 'push', 'merge', 'edit', 'move', 'send', 'post', 'put', 'patch', 'set', 'add',
  'insert', 'append', 'upload', 'publish', 'deploy', 'run', 'exec', 'execute', 'invoke', 'trigger', 'apply', 'commit', 'fork', 'close',
  'rename', 'replace', 'drop', 'trash', 'forward', 'reply', 'comment', 'label', 'archive', 'enable', 'disable', 'submit', 'resolve',
  'approve', 'cancel', 'start', 'stop', 'kill', 'import', 'reset', 'grant', 'revoke', 'invite',
]);

const ENGINE_REF = /(^|[^\w])(\.?\/)?engineering\/\.ai-eos(\/|$|[^\w-])/i;
const METHOD_FIELDS = ['method', 'action', 'operation', 'command', 'verb'];
const MAX_DEPTH = 8;
const MAX_STRINGS = 2000;
const MAX_BYTES = 64 * 1024;

/** Lower-case tokens of the tool's own name (the part after the last `__`): split on _ - and camelCase. */
export function toolTokens(toolName) {
  const last = String(toolName || '').split('__').pop() || '';
  return last.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((t) => t.toLowerCase());
}

/** The first mutating verb in a tool name, or null. */
export function mutatingVerb(toolName) {
  return toolTokens(toolName).find((t) => MUTATING_TOKENS.has(t)) || null;
}

/** Strings (keys and values) of a tool input, bounded in depth, count and size. */
export function collectStrings(value) {
  const out = [];
  let bytes = 0;
  const take = (s) => {
    if (out.length >= MAX_STRINGS || bytes >= MAX_BYTES) return false;
    out.push(s);
    bytes += s.length;
    return true;
  };
  const walk = (v, depth) => {
    if (depth > MAX_DEPTH || out.length >= MAX_STRINGS || bytes >= MAX_BYTES) return;
    if (typeof v === 'string') take(v);
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (!take(k)) return;
        walk(x, depth + 1);
      }
    }
  };
  walk(value, 0);
  return out;
}

function normalize(s) {
  let t = String(s).replace(/\\/g, '/');
  if (/%[0-9a-f]{2}/i.test(t)) {
    try { t = decodeURIComponent(t); } catch { /* keep the raw text */ }
  }
  return t.replace(/^file:\/\/(localhost)?/i, '').replace(/\\/g, '/');
}

/** First string of the input that names engine records (or, with `extra`, a secret path); null when none. */
export function findProtectedReference(toolInput, { relToRoot = null, extraSecret = [] } = {}) {
  for (const raw of collectStrings(toolInput)) {
    const s = normalize(raw);
    if (ENGINE_REF.test(s)) return { kind: 'engine', value: raw };
    if (relToRoot && /[\\/]/.test(s) && s.length < 1024 && !/\s/.test(s.trim())) {
      let rel = null;
      try { rel = relToRoot(s); } catch { rel = null; }
      if (rel !== null && rel !== undefined && rel !== '' && targetTouchesEngine(rel)) return { kind: 'engine', value: raw };
      if (rel !== null && rel !== undefined && rel !== '' && isSecretPath(rel, extraSecret)) return { kind: 'secret', value: raw };
    }
  }
  return null;
}

function inputVerb(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return null;
  for (const f of METHOD_FIELDS) {
    const v = toolInput[f];
    if (typeof v === 'string' && v.length < 80) {
      const hit = toolTokens(v).find((t) => MUTATING_TOKENS.has(t));
      if (hit) return { field: f, verb: hit };
    }
  }
  return null;
}

const clip = (s) => String(s).replace(/\s+/g, ' ').slice(0, 80);

/**
 * Decide one MCP tool call. Returns { decision, reasons, tags, concerns } or null (no opinion).
 * @param {{ toolName: string, toolInput?: object, actor?: object, hasWorkspace: boolean, config?: object, relToRoot?: (p: string) => string|null }} p
 */
export function mcpDecision({ toolName, toolInput = {}, actor = null, hasWorkspace, config = {}, relToRoot = null }) {
  if (!hasWorkspace) return null;
  const name = String(toolName || '');
  const ref = findProtectedReference(toolInput, { relToRoot, extraSecret: config?.guards?.extra_secret_paths || [] });
  if (ref?.kind === 'engine') {
    return {
      decision: 'deny', tags: ['engine'], concerns: [],
      reasons: [`${name} references the AI-EOS engine records (engineering/.ai-eos). They are written only by the aieos CLI and the developer's typed /ai-eos: commands, and are not reachable through MCP tools.`],
    };
  }
  if (ref?.kind === 'secret') {
    return {
      decision: 'deny', tags: ['secret'], concerns: [],
      reasons: [`${name} references a secret file (${clip(ref.value)}); secrets are kept out of tool calls.`],
    };
  }
  const verb = mutatingVerb(name);
  const via = verb ? null : inputVerb(toolInput);
  if (!verb && !via) return null;
  const allow = Array.isArray(config?.guards?.mcp_allow_tools) ? config.guards.mcp_allow_tools : [];
  if (allow.length && matchAny(name, allow, { nocase: NOCASE })) return null;
  const why = verb ? `its name says it changes something ("${verb}")` : `its ${via.field} "${via.verb}" says it changes something`;
  if (actor?.kind === 'aieos-readonly') {
    return {
      decision: 'deny', tags: ['other'], concerns: [],
      reasons: [`${name}: read-only AI-EOS agents may not call tools that change something (${why}).`],
    };
  }
  const reason = `${name} is an MCP tool that may change something outside this repository (${why}). Allow it once, or list it in guards.mcp_allow_tools to stop asking.`;
  return { decision: 'ask', tags: ['other'], reasons: [reason], concerns: [{ category: 'mcp_mutation', reason, paths: null }] };
}
