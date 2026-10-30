// PreCompact: write a workflow checkpoint before context is compacted. Never blocks.
import { writeCheckpoint } from '../../scripts/lib/checkpoint.mjs';
import { hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace } from '../../scripts/lib/paths.mjs';

runHook('pre-compact', async (input) => {
  const root = hookRoot(input);
  if (!hasWorkspace(root)) return;
  writeCheckpoint(root, { trigger: input.trigger || null, sessionId: input.session_id || null });
});
