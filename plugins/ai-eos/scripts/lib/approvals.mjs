// Human approval records, bound to the SHA-256 of the approved artifact.
// Records are written only by the UserPromptExpansion hook (human-typed command) or
// the human-only CLI; agents are denied write access by the PreToolUse guards.
import { spawnSync } from 'node:child_process';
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

export function artifactHash(root, type) {
  return type === 'plan' ? planHash(root) : releaseHash(root);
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
export function addApproval(root, type, { source, sessionId = null, approver, version = null, note }) {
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
    data.approvals.push(record);
    data.last_attempt = { at: record.approved_at, type, ok: true, reason: `Recorded ${id}` };
    return record;
  });
}
