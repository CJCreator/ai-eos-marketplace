// `aieos doctor [--repair] [--json]`: diagnose (and with --repair, fix) a workspace that commands refuse to load.
// Runs without a valid workspace: it reads files itself and never goes through loadState.
// --repair restores state.json from state.json.bak when the main file is corrupt or missing, and removes stale
// lock/tmp files. It never modifies evidence, reports or approvals content, and never deletes reservations.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, lockStaleReason, nowIso, readJson, withLock } from '../lib/io.mjs';
import { addMissingIgnoreEntries, missingIgnoreEntries } from '../lib/gitignore.mjs';
import { checkVersion } from '../lib/migrate.mjs';
import { pluginRoot, toPosix, workspace } from '../lib/paths.mjs';
import { validateWith } from '../lib/schema.mjs';
import { deadBatches, repairDeadBatches } from '../lib/settle-batch.mjs';

const TMP_STALE_MS = 60 * 1000;
const RESERVATION_STALE_MS = 10 * 60 * 1000;
const MIN_NODE = 20;

function relOf(ws, p) {
  return path.relative(ws.root, p).replace(/\\/g, '/');
}

function walk(dir, visit, { skip = () => false, recursive = true } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    // Forward slashes, like every path in workspace(): callers compare these with ws.state, ws.logs and the rest.
    const full = toPosix(path.join(dir, e.name));
    if (e.isDirectory()) {
      if (recursive && !skip(full)) walk(full, visit, { skip, recursive });
    } else visit(full, e.name);
  }
}

function ageMs(p) {
  try {
    return Date.now() - fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

function pluginVersion() {
  try {
    return readJson(path.join(pluginRoot(), '.claude-plugin', 'plugin.json'), {}).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Which schema validates a JSON file under the workspace, by its path relative to engineering/.ai-eos. */
function schemaFor(ws, file) {
  if (file === ws.state) return { name: 'workflow-state', kind: 'state' };
  if (file === ws.tasks) return { name: 'task', kind: 'tasks' };
  if (file === ws.config) return { name: 'config', kind: 'config' };
  if (file === ws.approvals) return { name: 'approval' };
  if (path.dirname(file) === ws.evidence && /^EV-\d{4,}\.json$/.test(path.basename(file))) return { name: 'evidence' };
  return null;
}

function summarize(state) {
  const tasks = Object.keys(state.tasks || {}).length;
  return `workflow ${state.workflow_id} in ${state.state}, ${tasks} task(s), ${state.history?.length ?? 0} history entries, last updated ${state.updated_at}`;
}

export function runDoctor(root, { repair = false } = {}) {
  const ws = workspace(root);
  const findings = [];
  const actions = [];
  const add = (level, code, message, extra = {}) => findings.push({ level, code, message, ...extra });

  // Environment.
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE) add('error', 'node-version', `Node ${process.versions.node} is too old; AI-EOS needs Node ${MIN_NODE} or newer`);
  else add('ok', 'node-version', `Node ${process.versions.node}`);
  const git = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (git.error || git.status !== 0) add('warn', 'git', 'git is not available on PATH (worktrees, branch guards and change detection need it)');
  else add('ok', 'git', git.stdout.trim());
  add('ok', 'plugin-version', `ai-eos plugin ${pluginVersion()}`);

  if (!fs.existsSync(ws.dot)) {
    add('warn', 'workspace', `No workspace at ${relOf(ws, ws.dot)}; run \`aieos init\``);
    return { ok: !findings.some((f) => f.level === 'error'), repaired: false, findings, actions };
  }

  // JSON files: parse + schema + version.
  const stateBak = `${ws.state}.bak`;
  let stateProblem = null;
  const jsonFiles = [];
  walk(ws.dot, (full, name) => {
    if (name.endsWith('.json')) jsonFiles.push(full);
  }, { skip: (d) => d === ws.logs || d.endsWith('/migrations') });
  if (fs.existsSync(ws.config)) jsonFiles.push(ws.config);
  if (!fs.existsSync(ws.state)) stateProblem = `${relOf(ws, ws.state)} is missing`;

  for (const file of jsonFiles.sort()) {
    const label = relOf(ws, file);
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      add('error', 'json-parse', `${label} is not valid JSON: ${err.message}`, { file: label });
      if (file === ws.state) stateProblem = `${label} is not valid JSON`;
      continue;
    }
    const schema = schemaFor(ws, file);
    if (!schema) continue;
    if (schema.kind) {
      const v = checkVersion(schema.kind, doc);
      if (v.status !== 'current') {
        const hint = v.status === 'older' ? 'run `aieos migrate`' : v.status === 'newer' ? 'update the ai-eos plugin' : 'fix the file';
        add('error', 'version', `${v.message} (${hint})`, { file: label, version: v.version, current: v.current });
        continue; // a version mismatch is never repaired by restoring a backup: migrate, or update the plugin

      }
    }
    const errors = validateWith(schema.name, doc);
    if (errors.length) {
      add('error', 'schema', `${label} does not match its schema: ${errors.slice(0, 3).join('; ')}${errors.length > 3 ? ` (+${errors.length - 3} more)` : ''}`, { file: label });
      if (file === ws.state) stateProblem = `${label} does not match its schema`;
    } else {
      add('ok', 'json', `${label} valid`, { file: label });
    }
  }

  // Stale locks / temp files / reservations.
  const staleFiles = [];
  const visit = (full, name) => {
    const label = relOf(ws, full);
    if (/\.lock(\.break)?$/.test(name) || /\.lock\.stale\.[^/]+$/.test(name)) {
      const reason = /\.lock\.stale\./.test(name) ? 'leftover of a broken lock' : lockStaleReason(full, 15000);
      if (reason) {
        add('warn', 'stale-lock', `${label} is stale (${reason})`, { file: label, fixable: true });
        staleFiles.push(full);
      }
    } else if (/\.tmp$/.test(name) && ageMs(full) > TMP_STALE_MS) {
      add('warn', 'stale-tmp', `${label} is a leftover temp file (${Math.round(ageMs(full) / 1000)}s old)`, { file: label, fixable: true });
      staleFiles.push(full);
    } else if (/^EV-\d{4,}\.reserved$/.test(name)) {
      const done = fs.existsSync(full.replace(/\.reserved$/, '.json'));
      if (done) {
        add('warn', 'reservation-done', `${label} sits next to its finished evidence (harmless leftover; not removed)`, { file: label });
      } else if (ageMs(full) > RESERVATION_STALE_MS) {
        add('warn', 'orphan-reservation', `${label} reserved an evidence id but no evidence was written (a check run died); the id is skipped. Not removed: evidence is never modified by doctor`, { file: label });
      }
    }
  };
  walk(ws.dot, visit, { skip: (d) => d === ws.logs });
  walk(ws.eng, (full, name) => { if (name.startsWith('ai-eos.config.json.')) visit(full, name); }, { recursive: false });

  // Settle batches (`tasks settle` workers): a queued or running batch whose worker is gone (or whose workflow ended).
  let deadWorkers;
  try { deadWorkers = deadBatches(root); } catch { deadWorkers = []; }
  for (const d of deadWorkers) {
    add('warn', 'dead-settle-worker', `settle batch ${d.id} is ${d.status} but its worker is gone (${d.reason}${d.pid ? `, pid ${d.pid}` : ''}); its tasks stay REPORTED: run \`aieos tasks settle\` again (\`aieos doctor --repair\` marks the batch failed)`, { file: `${relOf(ws, ws.dot)}/settle/${d.id}.json`, fixable: true });
  }

  // .gitignore of the workspace: entries a newer plugin version needs (runtime files that would otherwise show up in git).
  const ignoreFile = `${ws.dot}/.gitignore`;
  let missingIgnore;
  try { missingIgnore = missingIgnoreEntries(ignoreFile) ?? []; } catch { missingIgnore = []; }
  if (missingIgnore.length) {
    add('warn', 'gitignore', `${relOf(ws, ignoreFile)} lacks ${missingIgnore.length} entr${missingIgnore.length === 1 ? 'y' : 'ies'} for runtime files: ${missingIgnore.join(', ')} (\`aieos migrate\` or \`aieos doctor --repair\` adds them)`, { file: relOf(ws, ignoreFile), fixable: true, missing: missingIgnore });
  }

  // Repair.
  let repaired = false;
  if (repair) {
    if (deadWorkers.length) {
      try {
        const ids = repairDeadBatches(root);
        if (ids.length) {
          actions.push({ action: 'settle-batch', message: `Marked settle batch ${ids.join(', ')} failed (its worker is gone)` });
          repaired = true;
        }
      } catch (err) {
        add('error', 'repair-failed', `Could not update the settle batches: ${err.message}`);
      }
    }
    if (missingIgnore.length) {
      try {
        const added = addMissingIgnoreEntries(ignoreFile);
        if (added.length) {
          actions.push({ action: 'gitignore', message: `Added ${added.join(', ')} to ${relOf(ws, ignoreFile)}` });
          repaired = true;
        }
      } catch (err) {
        add('error', 'repair-failed', `Could not update ${relOf(ws, ignoreFile)}: ${err.message}`);
      }
    }
    for (const full of staleFiles) {
      try {
        fs.unlinkSync(full);
        actions.push({ action: 'remove', message: `Removed ${relOf(ws, full)}` });
        repaired = true;
      } catch (err) {
        if (err.code !== 'ENOENT') add('error', 'repair-failed', `Could not remove ${relOf(ws, full)}: ${err.message}`);
      }
    }
  }
  if (stateProblem) {
    let bak = null;
    try {
      bak = JSON.parse(fs.readFileSync(stateBak, 'utf8'));
    } catch { /* no usable backup */ }
    const bakErrors = bak ? validateWith('workflow-state', bak) : ['no readable backup'];
    const bakVersion = bak ? checkVersion('state', bak) : null;
    const usable = bak && bakVersion.status === 'current' && bakErrors.length === 0;
    if (usable) {
      add('warn', 'state-restorable', `${stateProblem}; state.json.bak is valid (${summarize(bak)})`, { fixable: true, file: relOf(ws, ws.state) });
      if (repair) {
        const kept = `${ws.state}.corrupt-${nowIso().replace(/[:.]/g, '-')}`;
        withLock(`${ws.state}.lock`, () => {
          if (fs.existsSync(ws.state)) fs.copyFileSync(ws.state, kept);
          atomicWrite(ws.state, JSON.stringify(bak, null, 2) + '\n');
        });
        repaired = true;
        actions.push({
          action: 'restore-state',
          message: `Restored ${relOf(ws, ws.state)} from ${relOf(ws, stateBak)}: ${summarize(bak)}. Lost: every change made after ${bak.updated_at} (the backup holds the state before the last write, so at most the most recent transition or task update). The unreadable file was kept as ${fs.existsSync(kept) ? relOf(ws, kept) : '(nothing: state.json was missing)'}.`,
        });
      }
    } else {
      const why = bak ? (bakVersion.status !== 'current' ? bakVersion.message : bakErrors.slice(0, 2).join('; ')) : 'state.json.bak is missing or unreadable';
      add('error', 'state-unrecoverable', `${stateProblem} and it cannot be restored automatically (${why}). Restore engineering/.ai-eos/state.json from git history or a copy, or move it aside and run \`aieos init\` to start a new workflow (its history is lost).`, { file: relOf(ws, ws.state) });
    }
  }
  // After a repair the remaining state of the world is what counts: re-run read-only checks once.
  let remaining = findings.filter((f) => f.level === 'error');
  if (repaired) {
    const after = runDoctor(root, { repair: false });
    remaining = after.findings.filter((f) => f.level === 'error');
    return { ok: remaining.length === 0, repaired, findings: after.findings, actions };
  }
  return { ok: remaining.length === 0, repaired, findings, actions };
}

const ICON = { ok: 'ok  ', warn: 'warn', error: 'FAIL' };

export async function run({ root, flags, out }) {
  const repair = Boolean(flags.repair);
  const result = runDoctor(root, { repair });
  const shown = result.findings.filter((f) => f.level !== 'ok' || !f.file);
  const lines = [
    ...shown.map((f) => `${ICON[f.level]} ${f.message}`),
    ...(result.actions.length ? ['', 'Repairs made:', ...result.actions.map((a) => `- ${a.message}`)] : []),
  ];
  const fixable = result.findings.some((f) => f.fixable);
  if (!repair && fixable) lines.push('', 'Run `aieos doctor --repair` to fix what is marked repairable (it prints exactly what it restores and what is lost).');
  const okCount = result.findings.filter((f) => f.level === 'ok' && f.file).length;
  lines.push(`${okCount} workspace file(s) valid. ${result.ok ? 'No errors.' : 'Errors remain.'}`);
  out.print(lines.join('\n'), result);
  return result.ok ? 0 : 1;
}
