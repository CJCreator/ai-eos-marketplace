// Close out a workflow: copy every record of it to engineering/archive/<workflow_id>/, mark the
// requirements it verified as implemented, and reset the live workspace for the next feature.
// Nothing is deleted from history: the archive keeps evidence, reports, logs, state and approvals.
import fs from 'node:fs';
import path from 'node:path';
import { buildTrace } from './trace.mjs';
import { appendEvent, rotatedEventFiles } from './events.mjs';
import { ENGINEERING_FILES, initWorkspace } from './init.mjs';
import { atomicWrite, atomicWriteJson, ensureDir, exists, nowIso, readText } from './io.mjs';
import { pluginRoot, workspace } from './paths.mjs';
import { stripNonContent } from './requirements.mjs';
import { loadState, newState } from './state.mjs';
import { restoreBaseWorkspace } from './worktree.mjs';

// Artifacts that describe the repository rather than one workflow: kept for the next feature.
const KEPT_MARKDOWN = new Set(['requirements.md', 'repo-analysis.md', 'architecture.md', 'risks.md', 'decisions.md']);
const RUNTIME_JSON = ['approvals', 'locks', 'recovery', 'findings', 'touched'];
// Workflow records without a workspace() key (incremental code review).
const RUNTIME_DOT_FILES = ['review.json', 'adhoc.json', 'verify-clock.json'];

/** Rewrite `| Status | <old> |` to `implemented` inside the sections of the given requirement IDs. */
export function markRequirementsImplemented(text, ids) {
  const wanted = new Set(ids);
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const changed = [];
  let current = null;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(`{3,}|~{3,})/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const h = /^#{2,4}\s+(REQ-\d{3,})\b/.exec(line);
    if (h) {
      current = h[1];
      continue;
    }
    if (/^#{1,2}\s/.test(line)) {
      current = null;
      continue;
    }
    if (!current || !wanted.has(current)) continue;
    const row = /^(\|\s*Status\s*\|\s*)([^|]*?)(\s*\|\s*)$/i.exec(line);
    if (row && !/^(implemented|verified)$/i.test(row[2].trim())) {
      lines[i] = `${row[1]}implemented${row[3]}`;
      changed.push(current);
    }
  }
  return { text: lines.join('\n'), changed: [...new Set(changed)] };
}

function copyInto(src, dest) {
  if (!exists(src)) return false;
  fs.cpSync(src, dest, { recursive: true });
  return true;
}

/**
 * Reset the live workspace for a new workflow: workflow-specific Markdown back to templates, every
 * workflow record removed, a fresh DRAFT state (optionally with a given workflow id). Returns what was reset.
 * Throws when a file cannot be removed (Windows holds files open), naming them.
 */
export function resetLiveWorkspace(root, { workflowId, archivedTo = null } = {}) {
  const ws = workspace(root);
  const templates = path.join(pluginRoot(), 'templates', 'engineering');
  const reset = [];
  for (const name of ENGINEERING_FILES) {
    if (KEPT_MARKDOWN.has(name)) continue;
    atomicWrite(ws.md(name), fs.readFileSync(path.join(templates, name), 'utf8'));
    reset.push(name);
  }
  // Windows can hold files open briefly (editors, indexers): retry, and never report a reset that did not happen.
  const failed = [];
  const rm = (target, recursive = false) => {
    try { fs.rmSync(target, { recursive, force: true, maxRetries: 10, retryDelay: 50 }); } catch (err) { failed.push(`${path.relative(root, target)}: ${err.code || err.message}`); }
  };
  for (const key of RUNTIME_JSON) rm(ws[key]);
  for (const name of RUNTIME_DOT_FILES) rm(`${ws.dot}/${name}`);
  for (const target of [ws.tasks, ws.state, `${ws.dot}/prompts.jsonl`, `${ws.dot}/events.jsonl`, ...rotatedEventFiles(root), `${ws.dot}/usage.json`]) rm(target);
  // analysis/ and drafts/ hold the fan-out fragments and plan drafts (P11/P12) of this workflow.
  for (const d of [ws.reports, ws.evidence, ws.checkpoints, `${ws.dot}/analysis`, `${ws.dot}/drafts`]) rm(d, true);
  for (const lock of fs.existsSync(ws.dot) ? fs.readdirSync(ws.dot).filter((f) => f.endsWith('.lock') || f.endsWith('.tmp')) : []) rm(path.join(ws.dot, lock));
  if (failed.length) {
    const where = archivedTo ? `Archive copied to ${archivedTo} but the` : 'The';
    throw new Error(`${where} live workspace could not be fully reset (close programs holding these files and run \`aieos archive --force --reason "retry"\`): ${failed.join('; ')}`);
  }
  atomicWriteJson(ws.state, newState({ workflowId }));
  initWorkspace(root);
  reset.push('.ai-eos (state, tasks, approvals, locks, recovery, findings, touched, review, adhoc, prompts, events, usage, reports, evidence, checkpoints, analysis, drafts)');
  return reset;
}

/**
 * Archive the current workflow. Returns { archive_dir, workflow_id, implemented, kept, reset }.
 * Preconditions are the caller's (cmd/archive.mjs): COMPLETED, or --force.
 */
export function archiveWorkflow(root, { reason = '' } = {}) {
  const ws = workspace(root);
  const state = loadState(root);
  const id = state.workflow_id || `WF-${nowIso().slice(0, 10)}`;
  const stamp = nowIso().replace(/[:.]/g, '-');
  let dir = path.join(ws.eng, 'archive', id);
  if (exists(dir)) dir = `${dir}-${stamp}`;
  ensureDir(dir);

  // 1. Copy everything: Markdown artifacts, config, and the engine records (including evidence logs).
  const copied = [];
  for (const name of ENGINEERING_FILES) {
    if (copyInto(ws.md(name), path.join(dir, name))) copied.push(name);
  }
  if (copyInto(ws.config, path.join(dir, 'ai-eos.config.json'))) copied.push('ai-eos.config.json');
  if (copyInto(ws.dot, path.join(dir, '.ai-eos'))) {
    copied.push('.ai-eos/');
    // The live workspace ignores runtime churn; the archive keeps everything, so drop the copied ignore file.
    try { fs.rmSync(path.join(dir, '.ai-eos', '.gitignore'), { force: true }); } catch { /* ignore */ }
  }
  // Agents' scratch notes belong to the workflow they were written in.
  const notes = path.join(ws.eng, 'notes');
  if (copyInto(notes, path.join(dir, 'notes'))) {
    copied.push('notes/');
    try { fs.rmSync(notes, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  atomicWriteJson(path.join(dir, 'archive.json'), {
    workflow_id: id, archived_at: nowIso(), final_state: state.state, reason,
    tasks: Object.fromEntries(Object.entries(state.tasks || {}).map(([k, v]) => [k, v.state])),
  });

  // 2. Requirements verified by this workflow become `implemented` (closed; new work needs new REQ IDs).
  const trace = buildTrace(root);
  const verified = Object.entries(trace.verdicts).filter(([, v]) => v === 'VERIFIED').map(([k]) => k);
  const reqFile = ws.md('requirements.md');
  const current = readText(reqFile, null);
  let implemented = [];
  if (current !== null && verified.length) {
    const r = markRequirementsImplemented(current, verified);
    // Keep the file's line endings (CRLF checkouts would otherwise see whole-file churn).
    if (r.changed.length) atomicWrite(reqFile, current.includes('\r\n') ? r.text.replace(/\n/g, '\r\n') : r.text);
    implemented = r.changed;
  }

  // 3. Reset the live workspace: workflow-specific Markdown back to templates, records emptied.
  const reset = resetLiveWorkspace(root, { archivedTo: path.relative(root, dir) });
  const archiveDir = path.relative(root, dir).replace(/\\/g, '/');
  // The close-out is the first line of the new workspace's log so the live view sees it.
  appendEvent(root, 'archive', { workflow_id: id, archive_dir: archiveDir, final_state: state.state });
  // In an `aieos worktree` checkout the live workspace goes back to the base commit's content, so the
  // feature branch carries only engineering/archive/<workflow_id>/ back and merges without workspace conflicts.
  const worktree = restoreBaseWorkspace(root);

  return {
    archive_dir: archiveDir,
    workflow_id: id,
    final_state: state.state,
    copied,
    implemented,
    kept: [...KEPT_MARKDOWN],
    reset,
    new_workflow_id: worktree ? null : loadState(root)?.workflow_id ?? null,
    worktree,
  };
}

export { stripNonContent };
