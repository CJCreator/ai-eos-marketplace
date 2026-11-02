import { latestByCheck, listEvidence, verificationMode } from '../lib/checks.mjs';
import { anyOverlap } from '../lib/glob.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { treeFingerprint } from '../lib/fingerprint.mjs';
import { loadConfig } from '../lib/config.mjs';
import { recoveryLevel, resolveModel } from '../lib/models.mjs';
import { loadPlan, taskById } from '../lib/plan.mjs';
import { loadRecovery } from '../lib/recovery.mjs';
import { renderPacket } from '../lib/packet.mjs';
import { validateReport } from '../lib/reports.mjs';
import { loadState, setTaskState, taskState } from '../lib/state.mjs';
import { loadReport } from '../lib/trace.mjs';

// States the orchestrator may set by hand. VERIFIED only via `task done`; REPORTED only via report capture.
const MANUAL = ['READY', 'BLOCKED', 'PENDING'];

export async function run({ root, args, flags, out }) {
  const [sub, taskId, target] = args;
  if (!sub || !taskId) throw new UsageError('Usage: aieos task packet|show|done <TASK> · aieos task set <TASK> <STATE> --reason <text>');
  const { plan } = loadPlan(root);
  const task = taskById(plan, taskId);
  if (!task) throw new RuleError(`Unknown task ${taskId}`);
  const state = loadState(root);

  if (sub === 'packet') {
    const packet = renderPacket(root, task);
    const { model, reason } = resolveModel(loadConfig(root).config, { agent: task.agent, task, recoveryLevel: recoveryLevel(loadRecovery(root), taskId, state) });
    // Plain output is the packet only (it is passed verbatim as the agent prompt); the model is in --json.
    out.print(packet, { task_id: taskId, agent: task.agent, model, model_reason: reason, packet });
    return 0;
  }
  if (sub === 'show') {
    const data = { task, state: state.tasks[taskId] || { state: 'PENDING' }, report: loadReport(root, taskId) };
    out.print(JSON.stringify(data, null, 2), data);
    return 0;
  }
  if (sub === 'set') {
    if (!MANUAL.includes(target)) {
      throw new UsageError(`task set accepts ${MANUAL.join(', ')}. VERIFIED comes from \`aieos task done\`; REPORTED from the agent's report.`);
    }
    if (!flags.reason || flags.reason === true) throw new UsageError('--reason <text> is required');
    try {
      setTaskState(root, taskId, target, { actor: 'orchestrator', reason: String(flags.reason) });
    } catch (err) {
      throw new RuleError(err.message);
    }
    out.print(`${taskId} -> ${target}`, { ok: true, task_id: taskId, state: target });
    return 0;
  }
  if (sub === 'done') {
    const current = taskState(state, taskId);
    if (current === 'VERIFIED') {
      out.print(`${taskId} is already VERIFIED`, { ok: true, task_id: taskId, state: current });
      return 0;
    }
    const unmet = [];
    if (current !== 'REPORTED') unmet.push(`${taskId} is ${current}; it must be REPORTED by its agent first`);
    const report = loadReport(root, taskId);
    if (!report) {
      unmet.push(`No captured agent report for ${taskId}`);
    } else {
      const { _captured: captured, ...body } = report;
      const errors = validateReport(body, captured?.agent_type);
      if (errors.length) unmet.push(`Report invalid: ${errors.slice(0, 3).join('; ')}`);
      if (body.status !== 'completed') unmet.push(`Report status is "${body.status}"; only "completed" can be verified`);
    }
    const capturedAt = state.tasks[taskId]?.report_captured_at || report?._captured?.at || null;
    const latest = latestByCheck(listEvidence(root));
    const fingerprint = treeFingerprint(root);
    const rolling = verificationMode(root) === 'rolling';
    const scopedCache = new Map();
    // Rolling verification: a PASS taken while other tasks held locks attests to everything outside their owned
    // files. It stays valid while nothing outside that ownership changed, and only for a task that was not itself
    // among the excluded ones (its own files must have been under test).
    const scopedCurrent = (e) => {
      if (!rolling || !e.scoped_fingerprint || !Array.isArray(e.excluded_owned) || !e.excluded_owned.length) return false;
      if ((e.concurrent_tasks || []).includes(taskId)) return false;
      if (anyOverlap(task.files_owned || [], e.excluded_owned, { anchored: true })) return false;
      const key = JSON.stringify(e.excluded_owned);
      if (!scopedCache.has(key)) scopedCache.set(key, treeFingerprint(root, { exclude: e.excluded_owned }));
      return scopedCache.get(key) === e.scoped_fingerprint;
    };
    const evidence = [];
    const concurrentEvidence = [];
    for (const v of task.validation) {
      const e = latest.get(v.check_id);
      if (!e) {
        unmet.push(`${v.check_id} has not been run (aieos check run ${v.check_id})`);
      } else if (e.verdict !== 'PASS') {
        unmet.push(`${v.check_id} latest verdict is ${e.verdict} (${e.evidence_id})`);
      } else if (capturedAt && e.started_at < capturedAt) {
        unmet.push(`${v.check_id} PASS ${e.evidence_id} predates the agent's report; re-run it`);
      } else if (e.tree_fingerprint && e.tree_fingerprint !== fingerprint) {
        if (scopedCurrent(e)) {
          evidence.push(e.evidence_id);
          concurrentEvidence.push(e.evidence_id);
        } else {
          unmet.push(`${v.check_id} PASS ${e.evidence_id} is stale (code changed since); re-run it`);
        }
      } else {
        evidence.push(e.evidence_id);
      }
    }
    if (unmet.length) throw new RuleError(`${taskId} cannot be verified`, unmet);
    const label = (id) => (concurrentEvidence.includes(id) ? `${id} concurrent` : id);
    setTaskState(root, taskId, 'VERIFIED', {
      actor: 'orchestrator',
      reason: task.validation.length ? `evidence ${evidence.map(label).join(', ')}` : `validation waived: ${task.validation_waiver}`,
    });
    out.print(`✓ ${taskId} VERIFIED (${evidence.map(label).join(', ') || 'waiver'})`, { ok: true, task_id: taskId, evidence, concurrent_evidence: concurrentEvidence });
    return 0;
  }
  throw new UsageError(`Unknown subcommand "${sub}"`);
}
