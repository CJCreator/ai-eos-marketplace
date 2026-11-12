// Stop: completion validation. Blocks (once) when the workflow claims COMPLETED while gates
// fail, or when a failed mandatory check has no recovery record (failures must not be hidden).
import { buildCatalog, latestByCheck, listEvidence } from '../../scripts/lib/checks.mjs';
import { evaluateGate } from '../../scripts/lib/gate.mjs';
import { emit, hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { hasWorkspace } from '../../scripts/lib/paths.mjs';
import { loadRecovery } from '../../scripts/lib/recovery.mjs';
import { loadState, setWorkflowState } from '../../scripts/lib/state.mjs';

runHook('stop', async (input) => {
  const root = hookRoot(input);
  if (!hasWorkspace(root)) return;
  if (input.stop_hook_active) {
    // The block below was already used once and the session ends anyway. Do not leave the record claiming a
    // completion the gate rejects: a workflow marked COMPLETED whose gate fails goes back to VERIFYING.
    try {
      if (loadState(root).state === 'COMPLETED') {
        const gate = evaluateGate(root);
        if (!gate.ok) {
          setWorkflowState(root, 'VERIFYING', { actor: 'engine:gate', reason: `the completion gate no longer passes at session end: ${gate.unmet.slice(0, 3).join('; ')}` });
          emit({ systemMessage: `AI-EOS: the workflow is no longer COMPLETED (back to VERIFYING): ${gate.unmet[0]}.` });
        }
      }
    } catch { /* the second stop never fails the session */ }
    return;
  }
  const state = loadState(root);
  const unmet = [];

  if (state.state === 'COMPLETED') {
    const gate = evaluateGate(root);
    if (!gate.ok) unmet.push(...gate.unmet.map((u) => `Marked COMPLETED but: ${u}`));
  }
  if (['IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING', 'COMPLETED'].includes(state.state)) {
    const catalog = buildCatalog(root);
    const tracked = new Set(loadRecovery(root).items.filter((i) => i.status !== 'RESOLVED').map((i) => i.check_id));
    for (const e of latestByCheck(listEvidence(root)).values()) {
      if (e.verdict === 'FAIL' && catalog.get(e.check_id)?.mandatory && !tracked.has(e.check_id)) {
        // A concurrent FAIL (taken while other tasks were editing) cannot open a recovery item: it must be re-run.
        unmet.push(e.concurrent
          ? `${e.check_id} FAILED (${e.evidence_id}) while ${(e.concurrent_tasks || []).join(', ') || 'other tasks'} ${e.concurrent_tasks?.length === 1 ? 'was' : 'were'} running; re-run it (aieos check run ${e.check_id}) once they have reported`
          : `${e.check_id} FAILED (${e.evidence_id}) and has no recovery record`);
      }
    }
  }
  if (unmet.length) {
    emit({
      decision: 'block',
      reason: `AI-EOS completion validation: unresolved items must be recorded, not hidden:\n- ${unmet.join('\n- ')}\n` +
        'Open a recovery item (aieos recovery open --check <CHK> --category <c>), fix and re-run (a concurrent FAIL: just re-run it), or report the workflow as not complete. Do not claim success.',
    });
  }
});
