// PreToolUse(Read|Grep): keep secret files out of the model's context. Paths are canonicalized
// (8.3 names, alternate data streams, \\?\ prefixes) and Grep globs are tested against secret names.
import { DEFAULTS, loadGuardConfig } from '../../scripts/lib/config.mjs';
import { absFromInput, hookRoot, preToolDecision, runGuard } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace } from '../../scripts/lib/paths.mjs';
import { globTouchesSecrets, readDecision } from '../../scripts/lib/policy.mjs';

runGuard('guard-read', async (input) => {
  const ti = input.tool_input;
  const root = hookRoot(input);
  const config = hasWorkspace(root) ? loadGuardConfig(root).config : structuredClone(DEFAULTS); // an invalid config keeps its readable secret lists
  const extra = config.guards.extra_secret_paths || [];
  const target = input.tool_name === 'Grep' ? ti.path : ti.file_path;
  if (target) {
    const { abs } = absFromInput(input, target, root);
    const d = readDecision({ abs, config });
    if (d.decision) return preToolDecision(d.decision, `AI-EOS guard: ${d.reason}`);
  }
  if (input.tool_name === 'Grep' && ti.glob && ti.glob.split(/[,{}]/).some((g) => g.trim() && globTouchesSecrets(g.trim(), extra))) {
    return preToolDecision('deny', `AI-EOS guard: searching inside secret files (${ti.glob}) is blocked.`);
  }
  return undefined;
}, (ti) => {
  // A path, pattern or glob that is not a string (or a path with a NUL byte) names nothing the guard can check.
  for (const key of ['file_path', 'path', 'glob']) {
    const v = ti[key];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.includes('\0'))) return `tool_input.${key} is not a plain string`;
  }
  return null;
});
