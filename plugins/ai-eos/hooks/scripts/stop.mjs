// Stop: completion validation and actionable work. Blocks (once) when the workflow claims COMPLETED while gates
// fail, when a failed mandatory check has no recovery record (failures must not be hidden), or when the workflow is
// active (READY, IN_PROGRESS, INTEGRATING, VERIFYING, RECOVERING) and work is left to dispatch or settle.
// When it does not block and agents are still running, it records a `stall` event.
import { actionableWork } from '../../scripts/lib/actionable.mjs';
import { buildCatalog, latestByCheck, listEvidence } from '../../scripts/lib/checks.mjs';
import { notifyStuck } from '../../scripts/lib/bulkapprove.mjs';
import { appendEvent } from '../../scripts/lib/events.mjs';
import { evaluateGate } from '../../scripts/lib/gate.mjs';
import { emit, hookRoot, runHook } from '../../scripts/lib/hookio.mjs';
import { loadLocks } from '../../scripts/lib/locks.mjs';
import { hasWorkspace } from '../../scripts/lib/paths.mjs';
import { loadRecovery } from '../../scripts/lib/recovery.mjs';
import { activeBatch } from '../../scripts/lib/settle-batch.mjs';
import { loadState, setWorkflowState } from '../../scripts/lib/state.mjs';

const ACTIVE = ['READY', 'IN_PROGRESS', 'INTEGRATING', 'VERIFYING', 'RECOVERING'];

/** A turn ends without a block in an active workflow: announce stuck approvals, and leave a `stall` event when agents still hold locks (a live view and the report show it). Never throws. */
function recordStall(root, workflowState) {
  try {
    if (!ACTIVE.includes(workflowState)) return;
    // Approvals that have waited 30+ minutes: one notification with a one-time code (never throws, never blocks).
    try { notifyStuck(root); } catch { /* a notification must not change the hook's result */ }
    const running = loadLocks(root).locks;
    if (running.length) appendEvent(root, 'stall', { state: workflowState, locks: running.map((l) => l.task_id) });
  } catch { /* observer only */ }
}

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
      recordStall(root, loadState(root).state);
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
  if (ACTIVE.includes(state.state)) {
    const work = actionableWork(root);
    const named = (id) => unmet.some((u) => u.startsWith(`${id} FAILED`));
    if (work.dispatchable.length) unmet.push(`Tasks ready but not dispatched: ${work.dispatchable.join(', ')} (aieos tasks dispatch)`);
    if (work.settle.length) {
      // A background settle batch is already verifying them: wait for it instead of starting another settle.
      let batch = null;
      try { batch = activeBatch(root); } catch { /* a broken batch file never fails the hook */ }
      unmet.push(batch
        ? `Reported tasks not yet settled: ${work.settle.join(', ')} (settle batch ${batch.id} is ${batch.status}: wait for it with aieos tasks settle --wait)`
        : `Reported tasks not yet settled: ${work.settle.join(', ')} (aieos tasks settle)`);
    }
    for (const id of work.failing.filter((c) => !named(c))) unmet.push(`${id} FAILED and has no recovery record`);
  }
  if (unmet.length) {
    emit({
      decision: 'block',
      reason: `AI-EOS completion validation: unresolved items must be recorded, not hidden:\n- ${unmet.join('\n- ')}\n` +
        'Dispatch or settle the listed tasks, open a recovery item (aieos recovery open --check <CHK> --category <c>), ' +
        'fix and re-run (a concurrent FAIL: just re-run it), or report the workflow as not complete. Do not claim success.',
    });
    return;
  }
  recordStall(root, state.state);
});
