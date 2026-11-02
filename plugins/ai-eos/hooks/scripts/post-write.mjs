// PostToolUse(Write|Edit|NotebookEdit): record the touched file, run the configured
// formatter on that file only, and a fast syntax check. Never runs test suites.
// Trust model: format.commands come from the project's committed ai-eos.config.json (changes to
// it require developer approval), comparable to project hooks accepted with workspace trust.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolveShell } from '../../scripts/lib/checks.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { matchAny } from '../../scripts/lib/glob.mjs';
import { absFromInput, emit, hookRoot, runHook, safeJson } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace, relToRoot, workspace } from '../../scripts/lib/paths.mjs';
import { actorOf } from '../../scripts/lib/policy.mjs';
import { syntaxError } from '../../scripts/lib/syntax.mjs';
import { recordTouch } from '../../scripts/lib/touched.mjs';
import { appendEvent } from '../../scripts/lib/events.mjs';

/** Quote a path for the shell that will run the formatter, so it is never expanded. */
function quoteFor(shell, value) {
  if (shell === true && process.platform === 'win32') return `"${value.replace(/"/g, '')}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

runHook('post-write', async (input) => {
  const ti = input.tool_input || {};
  const file = ti.file_path || ti.notebook_path;
  if (!file) return;
  const root = hookRoot(input);
  if (!hasWorkspace(root)) return;
  const { abs, unc } = absFromInput(input, file, root);
  const rel = unc ? null : relToRoot(abs, root);
  if (rel === null || !fs.existsSync(abs)) return;
  const actor = actorOf(input.agent_type, input.agent_id);
  const locks = safeJson(workspace(root).locks, { locks: [] }).value?.locks || [];
  const lock = actor.agentId ? locks.find((l) => l.agent_id === actor.agentId) : null;
  recordTouch(root, { path: rel, agentType: actor.agentType, agentId: actor.agentId, tool: input.tool_name, taskId: lock?.task_id });
  try {
    // Live view observer: a failure here never changes the hook's result.
    appendEvent(root, 'tool', {
      tool: input.tool_name || 'Write',
      agent_type: actor.agentType || 'main',
      agent_id: actor.agentId,
      task_id: lock?.task_id ?? null,
      summary: `${input.tool_name || 'Write'} ${rel}`,
    });
  } catch { /* observer only */ }

  const { config } = loadConfig(root);
  const notes = [];
  if (config.format.enabled && !rel.startsWith('engineering/')) {
    for (const [glob, template] of Object.entries(config.format.commands || {})) {
      if (!matchAny(rel, [glob])) continue;
      const shell = resolveShell();
      const cmd = template.replace(/\{file\}/g, quoteFor(shell, abs));
      const r = spawnSync(cmd, { cwd: root, shell, encoding: 'utf8', timeout: (config.format.timeout_s || 15) * 1000, windowsHide: true });
      if (r.status !== 0) notes.push(`Formatter for ${rel} exited ${r.status}: ${(r.stderr || r.stdout || '').trim().slice(0, 400)}`);
      break;
    }
  }
  if (config.syntax_checks) {
    const err = syntaxError(abs, rel);
    if (err) {
      process.stderr.write(`AI-EOS syntax check failed for ${rel}:\n${err}\nFix this file before continuing.`);
      process.exitCode = 2;
      return;
    }
  }
  if (notes.length) emit({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notes.join('\n') } });
});
