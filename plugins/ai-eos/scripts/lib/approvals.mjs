// Human approval records, bound to the SHA-256 of the approved artifact.
// Records are written only by the UserPromptExpansion hook (human-typed command), the human-only CLI,
// or, for a plan inside an approved autopilot envelope, `plan check --submit` (source "autopilot",
// bound to the plan hash and naming the policy approval). Agents are denied write access by the guards.
// Types: plan (plan.md + tasks.json), release (release-notes.md), autopilot (the config's autopilot block).
import { spawnSync } from 'node:child_process';
import { autopilotBlockHash, rawAutopilot } from './config.mjs';
import { nowIso, readJson, readText, sha256Text, updateJson } from './io.mjs';
import { workspace } from './paths.mjs';
import { planHash, stripGenerated } from './plan.mjs';

const EMPTY = { approvals: [], last_attempt: null };

export function loadApprovals(root) {
  return readJson(workspace(root).approvals, structuredClone(EMPTY));
}

export function releaseHash(root) {
  const text = readText(workspace(root).md('release-notes.md'), null);
  return text === null ? null : sha256Text(stripGenerated(text));
}

/** Approval hash of the autopilot block in ai-eos.config.json (canonical, without proposed_from/summary). */
export function autopilotHash(root) {
  return autopilotBlockHash(rawAutopilot(root).block);
}

export function artifactHash(root, type) {
  if (type === 'plan') return planHash(root);
  if (type === 'autopilot') return autopilotHash(root);
  return releaseHash(root);
}

export function activeApproval(root, type) {
  const { approvals } = loadApprovals(root);
  for (let i = approvals.length - 1; i >= 0; i--) {
    if (approvals[i].type === type && approvals[i].status === 'active') return approvals[i];
  }
  return null;
}

/** { type, approved, valid, approval, current_hash, reason } */
export function approvalStatus(root, type) {
  const approval = activeApproval(root, type);
  const current = artifactHash(root, type);
  if (!approval) {
    return { type, approved: false, valid: false, approval: null, current_hash: current, reason: `No ${type} approval recorded` };
  }
  if (current === null) {
    return { type, approved: true, valid: false, approval, current_hash: null, reason: `The approved ${type} artifact no longer exists` };
  }
  if (approval.artifact_sha256 !== current) {
    return {
      type, approved: true, valid: false, approval, current_hash: current,
      reason: `The ${type} changed after approval ${approval.id} (approved ${approval.artifact_sha256.slice(0, 12)}, now ${current.slice(0, 12)})`,
    };
  }
  return { type, approved: true, valid: true, approval, current_hash: current, reason: `Approved by ${approval.approver} at ${approval.approved_at} (${approval.id})` };
}

export function gitUserName(root) {
  try {
    const r = spawnSync('git', ['config', 'user.name'], { cwd: root, encoding: 'utf8', timeout: 3000 });
    const name = (r.stdout || '').trim().replace(/^"+|"+$/g, '');
    if (name) return name;
  } catch { /* fall through */ }
  return process.env.USERNAME || process.env.USER || 'unknown';
}

/** Store an attempt outcome so the command skill can report why approval did or did not happen. */
export function recordAttempt(root, type, ok, reason) {
  updateJson(workspace(root).approvals, EMPTY, (data) => {
    data.last_attempt = { at: nowIso(), type, ok, reason };
  });
}

/**
 * Append an approval. Callers must have verified preconditions (see preconditions.mjs).
 * Supersedes any earlier active approval of the same type.
 */
export function addApproval(root, type, { source, sessionId = null, approver, version = null, note, policyId, snapshot }) {
  const hash = artifactHash(root, type);
  if (!hash) throw new Error(`Cannot approve ${type}: artifact missing`);
  return updateJson(workspace(root).approvals, EMPTY, (data) => {
    for (const a of data.approvals) {
      if (a.type === type && a.status === 'active') a.status = 'superseded';
    }
    const id = `APR-${String(data.approvals.length + 1).padStart(3, '0')}`;
    const record = {
      id, type, artifact_sha256: hash, approver: approver || gitUserName(root), approved_at: nowIso(),
      session_id: sessionId, source, status: 'active', version,
    };
    if (note) record.note = note;
    if (policyId) record.policy_id = policyId;
    // autopilot: the approved hashed fields, so a later change can be shown field by field (autopilotStatus).
    if (snapshot && typeof snapshot === 'object') record.snapshot = snapshot;
    data.approvals.push(record);
    data.last_attempt = { at: record.approved_at, type, ok: true, reason: `Recorded ${id}` };
    return record;
  });
}
