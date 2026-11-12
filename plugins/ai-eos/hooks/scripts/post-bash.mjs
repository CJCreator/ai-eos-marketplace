// PostToolUse(Bash|PowerShell): record files written through the shell (redirects, sed -i, cp,
// tee …) as touched by the acting agent, so integration checks see shell edits as well as
// Write/Edit tool edits. Syntax checks run on the written files. Never blocks.
import fs from 'node:fs';
import { hookRoot, runHook, safeJson } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace, relToRoot, workspace } from '../../scripts/lib/paths.mjs';
import { actorOf, shellWriteTargets } from '../../scripts/lib/policy.mjs';
import { syntaxError } from '../../scripts/lib/syntax.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { recordTouch } from '../../scripts/lib/touched.mjs';
import { appendEvent, summarize } from '../../scripts/lib/events.mjs';
import { redact } from '../../scripts/lib/secrets.mjs';

// Shell commands carry secrets unquoted (`TOKEN=abc npm run deploy`, `--password abc`), which the
// generic rules in secrets.mjs (quoted assignments) do not catch.
const SHELL_SECRET_NAME = '(?:api[_-]?key|secret|token|passwd|password|client[_-]?secret|access[_-]?key|credential)';
const SHELL_SECRET_RULES = [
  new RegExp(`(\\b[A-Za-z0-9_-]*${SHELL_SECRET_NAME}[A-Za-z0-9_-]*\\s*=\\s*)[^\\s;&|]+`, 'gi'),
  new RegExp(`(--?[A-Za-z0-9_-]*${SHELL_SECRET_NAME}[A-Za-z0-9_-]*(?:\\s+|=))[^\\s;&|-][^\\s;&|]*`, 'gi'),
];

function redactShell(command) {
  let out = redact(command);
  for (const re of SHELL_SECRET_RULES) out = out.replace(re, '$1[REDACTED]');
  return out;
}

/** Log the command to events.jsonl for the live view. Observer only: never affects the hook result. */
function logCommand(root, input, command, actor, lock) {
  try {
    if (/\baieos\.mjs\b/.test(command)) return; // engine calls would drown the log
    appendEvent(root, 'tool', {
      tool: input.tool_name || 'Bash',
      agent_type: actor.agentType || 'main',
      agent_id: actor.agentId,
      task_id: lock?.task_id ?? null,
      summary: summarize(redactShell(command), 120),
    });
  } catch { /* observer only */ }
}

runHook('post-bash', async (input) => {
  const command = input.tool_input?.command;
  if (typeof command !== 'string' || !command.trim()) return;
  const root = hookRoot(input);
  if (!hasWorkspace(root)) return;
  const actor = actorOf(input.agent_type, input.agent_id);
  const locks = safeJson(workspace(root).locks, { locks: [] }).value?.locks || [];
  const lock = actor.agentId ? locks.find((l) => l.agent_id === actor.agentId) : null;
  logCommand(root, input, command, actor, lock);
  // Written files and deleted ones: a shell `rm` leaves no file behind, but the integration gate must still see who removed it.
  const targets = shellWriteTargets(command, { toolName: input.tool_name, root, relToRoot: (abs) => relToRoot(abs, root) })
    .filter((rel) => !rel.startsWith('engineering/.ai-eos/') && !/[*?[\]{}$`]/.test(rel))
    .map((rel) => {
      let st = null;
      try { st = fs.statSync(`${root}/${rel}`); } catch { /* deleted (or never created) */ }
      return { rel, exists: Boolean(st), isFile: Boolean(st?.isFile()), isDir: Boolean(st?.isDirectory()) };
    })
    .filter((t) => !t.isDir);
  if (!targets.length) return;
  const { config } = loadConfig(root);
  const problems = [];
  for (const { rel, isFile } of targets) {
    recordTouch(root, { path: rel, agentType: actor.agentType, agentId: actor.agentId, tool: input.tool_name, taskId: lock?.task_id });
    // The syntax check only makes sense for a file that still exists.
    if (config.syntax_checks && isFile) {
      const err = syntaxError(`${root}/${rel}`, rel);
      if (err) problems.push(`${rel}: ${err}`);
    }
  }
  if (problems.length) {
    process.stderr.write(`AI-EOS syntax check failed after a shell edit:\n${problems.join('\n')}\nFix these files before continuing (prefer the Write/Edit tools for file changes).`);
    process.exitCode = 2;
  }
});
