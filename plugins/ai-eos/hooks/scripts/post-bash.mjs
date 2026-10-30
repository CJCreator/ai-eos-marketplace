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

runHook('post-bash', async (input) => {
  const command = input.tool_input?.command;
  if (typeof command !== 'string' || !command.trim()) return;
  const root = hookRoot(input);
  if (!hasWorkspace(root)) return;
  const targets = shellWriteTargets(command, { toolName: input.tool_name, root, relToRoot: (abs) => relToRoot(abs, root) })
    .filter((rel) => !rel.startsWith('engineering/.ai-eos/') && fs.existsSync(`${root}/${rel}`) && fs.statSync(`${root}/${rel}`).isFile());
  if (!targets.length) return;
  const actor = actorOf(input.agent_type, input.agent_id);
  const locks = safeJson(workspace(root).locks, { locks: [] }).value?.locks || [];
  const lock = actor.agentId ? locks.find((l) => l.agent_id === actor.agentId) : null;
  const { config } = loadConfig(root);
  const problems = [];
  for (const rel of targets) {
    recordTouch(root, { path: rel, agentType: actor.agentType, agentId: actor.agentId, tool: input.tool_name, taskId: lock?.task_id });
    if (config.syntax_checks) {
      const err = syntaxError(`${root}/${rel}`, rel);
      if (err) problems.push(`${rel}: ${err}`);
    }
  }
  if (problems.length) {
    process.stderr.write(`AI-EOS syntax check failed after a shell edit:\n${problems.join('\n')}\nFix these files before continuing (prefer the Write/Edit tools for file changes).`);
    process.exitCode = 2;
  }
});
