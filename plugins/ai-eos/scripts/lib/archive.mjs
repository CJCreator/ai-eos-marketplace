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
import { stopActiveBatches } from './settle-batch.mjs';
import { stripNonContent } from './requirements.mjs';
import { loadState, newState } from './state.mjs';
import { restoreBaseWorkspace } from './worktree.mjs';

// Artifacts that describe the repository rather than one workflow: kept for the next feature.
const KEPT_MARKDOWN = new Set(['requirements.md', 'repo-analysis.md', 'architecture.md', 'risks.md', 'decisions.md']);
const RUNTIME_JSON = ['approvals', 'locks', 'recovery', 'findings', 'touched'];
// Workflow records without a workspace() key (incremental code review).
const RUNTIME_DOT_FILES = ['review.json', 'adhoc.json', 'verify-clock.json', 'speculative.json', 'snapshots.json', 'integration.json', 'run.json', 'dispatch-hold.json', 'replan-allowance.json'];
// Runtime directories (copies of user files made for rollback): removed on reset and never copied to the archive.
// settle/ holds the batch files and logs of `tasks settle` workers (lib/settle-batch.mjs).
const RUNTIME_DOT_DIRS = ['speculative', 'snapshots', 'settle'];
// Names under .ai-eos/ the archive never copies: rollback snapshots hold raw copies of user files (possibly .env
// files), and lock/tmp files are process churn.
const NOT_ARCHIVED = new Set([...RUNTIME_DOT_DIRS, 'speculative.json', 'snapshots.json']);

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

function copyInto(src, dest, keep = null) {
  if (!exists(src)) return false;
  // Node 20 on Windows hands the filter namespaced paths (\\?\C:\...), Node 22 and later plain ones. Compare both in
  // the namespaced form: against a plain src, path.relative returns the whole namespaced path and nothing is skipped.
  const base = path.toNamespacedPath(path.resolve(src));
  fs.cpSync(src, dest, {
    recursive: true,
    filter: keep ? (from) => { const rel = path.relative(base, path.toNamespacedPath(from)).split(path.sep).join('/'); return !rel || keep(rel); } : undefined,
  });
  return true;
}

/**
 * The finished archive of workflow `id` ({ dir (relative to root), final_state }), or null. A directory counts only
 * when its archive.json (written after the copy) names this workflow id: a copy a crash interrupted does not.
 */
export function completeArchive(root, id) {
  const base = path.join(workspace(root).eng, 'archive');
  let names;
  try { names = fs.readdirSync(base); } catch { return null; }
  for (const n of names.filter((x) => x === id || x.startsWith(`${id}-`)).sort().reverse()) {
    try {
      const a = JSON.parse(fs.readFileSync(path.join(base, n, 'archive.json'), 'utf8'));
      if (a?.workflow_id === id) return { dir: path.relative(root, path.join(base, n)).replace(/\\/g, '/'), final_state: a.final_state ?? null };
    } catch { /* not this one */ }
  }
  return null;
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
  // ws.state is replaced in place below, never removed first: a crash must not leave the workspace without a state.
  for (const target of [ws.tasks, `${ws.dot}/prompts.jsonl`, `${ws.dot}/events.jsonl`, ...rotatedEventFiles(root), `${ws.dot}/usage.json`]) rm(target);
  // analysis/ and drafts/ hold the fan-out fragments and plan drafts (P11/P12) of this workflow.
  for (const d of [ws.reports, ws.evidence, ws.checkpoints, `${ws.dot}/analysis`, `${ws.dot}/drafts`, ...RUNTIME_DOT_DIRS.map((n) => `${ws.dot}/${n}`)]) rm(d, true);
  for (const lock of fs.existsSync(ws.dot) ? fs.readdirSync(ws.dot).filter((f) => f.endsWith('.lock') || f.endsWith('.tmp')) : []) rm(path.join(ws.dot, lock));
  if (failed.length) {
    const where = archivedTo ? `Archive copied to ${archivedTo} but the` : 'The';
    throw new Error(`${where} live workspace could not be fully reset (close programs holding these files and run \`aieos archive --force --reason "retry"\`): ${failed.join('; ')}`);
  }
  atomicWriteJson(ws.state, newState({ workflowId }));
  initWorkspace(root);
  reset.push('.ai-eos (state, tasks, approvals, locks, recovery, findings, touched, integration, snapshots, speculative, review, adhoc, prompts, events, usage, reports, evidence, checkpoints, analysis, drafts)');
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
  // A settle worker must not keep verifying into a workflow that is being archived (it would also notice the change).
  stopActiveBatches(root, 'workflow archived');
  const stamp = nowIso().replace(/[:.]/g, '-');
  let dir = path.join(ws.eng, 'archive', id);
  // A re-run after a crash (the live workspace is only replaced at the very end): reuse the finished copy of this
  // workflow, discard an unfinished one (no archive.json yet), and only otherwise pick a new directory.
  const existing = completeArchive(root, id);
  const reuse = existing !== null;
  if (reuse) dir = path.join(root, existing.dir);
  else if (exists(dir)) {
    if (exists(path.join(dir, 'archive.json'))) dir = `${dir}-${stamp}`;
    else fs.rmSync(dir, { recursive: true, force: true });
  }
  if (!reuse) ensureDir(dir);

  // 1. Copy everything: Markdown artifacts, config, and the engine records (including evidence logs).
  const copied = [];
  if (!reuse) {
    for (const name of ENGINEERING_FILES) {
      if (copyInto(ws.md(name), path.join(dir, name))) copied.push(name);
    }
    if (copyInto(ws.config, path.join(dir, 'ai-eos.config.json'))) copied.push('ai-eos.config.json');
    // The copied .gitignore stays: logs, prompts, touch records and the like were git-ignored in the live
    // workspace and must not become committable just because the workflow was archived.
    if (copyInto(ws.dot, path.join(dir, '.ai-eos'), (rel) => !NOT_ARCHIVED.has(rel.split('/')[0]) && !/\.(lock|tmp)$/.test(rel))) {
      copied.push('.ai-eos/');
    }
  }
  // Agents' scratch notes belong to the workflow they were written in.
  const notes = path.join(ws.eng, 'notes');
  if (!reuse && copyInto(notes, path.join(dir, 'notes'))) {
    copied.push('notes/');
  }
  // archive.json is written last: its presence means the copy is complete (see completeArchive).
  if (!reuse) {
    atomicWriteJson(path.join(dir, 'archive.json'), {
      workflow_id: id, archived_at: nowIso(), final_state: state.state, reason,
      tasks: Object.fromEntries(Object.entries(state.tasks || {}).map(([k, v]) => [k, v.state])),
    });
  }
  try { fs.rmSync(notes, { recursive: true, force: true }); } catch { /* ignore */ }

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
