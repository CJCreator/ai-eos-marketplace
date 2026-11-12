// Versioned workspace files and their migrations.
// Every versioned file (state.json, tasks.json, ai-eos.config.json) carries an integer `schema_version`.
// SCHEMA_VERSIONS (lib/schema.mjs) is the version this plugin reads and writes. A file at an older version is upgraded
// by `aieos migrate` through an ordered chain of single-step migrations; a file at a newer version is refused (the
// plugin is older than the workspace). A missing version counts as 0 (written before versioning). approvals.json,
// evidence and reports carry no version and need no migration.
//
// To introduce schema version N+1 of a file: bump SCHEMA_VERSIONS, add a { from: N, to: N+1, up } entry to
// MIGRATIONS[kind], update the JSON schema, and add a fixture test (tests/unit/migrate.test.mjs shows the pattern).
import fs from 'node:fs';
import path from 'node:path';
import { RuleError } from './errors.mjs';
import { atomicWrite, nowIso, readText, updateJson, withLock } from './io.mjs';
import { addMissingIgnoreEntries, missingIgnoreEntries } from './gitignore.mjs';
import { workspace } from './paths.mjs';
import { SCHEMA_VERSIONS, validateWith, versionProblem } from './schema.mjs';

/** kind -> where the file lives and which schema validates it. */
export const KINDS = {
  state: { schema: 'workflow-state', file: (ws) => ws.state, label: 'state.json' },
  tasks: { schema: 'task', file: (ws) => ws.tasks, label: 'tasks.json' },
  config: { schema: 'config', file: (ws) => ws.config, label: 'ai-eos.config.json' },
};

const stamp = (doc, version) => ({ ...doc, schema_version: version });

/** Ordered single-step migrations per kind. `up` receives a private copy and returns the upgraded document. */
export const MIGRATIONS = {
  state: [
    {
      from: 0,
      to: 1,
      describe: 'add the counters and release blocks introduced with schema version 1 and stamp schema_version',
      up(doc) {
        const next = stamp(doc, 1);
        if (next.tasks === undefined) next.tasks = {};
        if (next.history === undefined) next.history = [];
        if (next.release === undefined) next.release = { status: 'NOT_STARTED', version: null, updated_at: null };
        if (next.counters === undefined) next.counters = {};
        return next;
      },
    },
  ],
  tasks: [
    { from: 0, to: 1, describe: 'stamp schema_version', up: (doc) => stamp(doc, 1) },
  ],
  config: [
    { from: 0, to: 1, describe: 'stamp schema_version', up: (doc) => stamp(doc, 1) },
  ],
};

export function docVersion(doc) {
  return doc && typeof doc === 'object' && doc.schema_version !== undefined ? doc.schema_version : 0;
}

/** Where a document stands: { status: 'current' | 'older' | 'newer' | 'invalid', version, current, message }. */
export function checkVersion(kind, doc, current = SCHEMA_VERSIONS[KINDS[kind].schema]) {
  const version = docVersion(doc);
  if (!Number.isInteger(version) || version < 0) {
    return { status: 'invalid', version, current, message: `${KINDS[kind].label}: schema_version must be a non-negative integer` };
  }
  if (version === current) return { status: 'current', version, current, message: null };
  const message = versionProblem(KINDS[kind].schema, version, KINDS[kind].label);
  return { status: version < current ? 'older' : 'newer', version, current, message };
}

/**
 * Upgrade one document in memory through the migration chain. Pure: the input is not modified.
 * `registry` ({ migrations, current }) exists so tests can prove multi-step chains with a synthetic future version.
 * Throws RuleError on a newer version, a gap in the chain, or a step that does not advance the version.
 */
export function migrateDoc(kind, doc, { migrations = MIGRATIONS[kind], current = SCHEMA_VERSIONS[KINDS[kind].schema] } = {}) {
  const check = checkVersion(kind, doc, current);
  if (check.status === 'newer' || check.status === 'invalid') throw new RuleError(check.message);
  let work = structuredClone(doc);
  let version = check.version;
  const steps = [];
  while (version < current) {
    const step = migrations.find((m) => m.from === version);
    if (!step) throw new RuleError(`${KINDS[kind].label}: no migration from schema version ${version} (this plugin supports ${current})`);
    work = step.up(structuredClone(work));
    if (work?.schema_version !== step.to) throw new RuleError(`${KINDS[kind].label}: migration ${step.from} -> ${step.to} did not set schema_version ${step.to}`);
    steps.push({ from: step.from, to: step.to, describe: step.describe });
    version = step.to;
  }
  return { doc: work, from: check.version, to: version, steps };
}

function rel(ws, file) {
  return path.relative(ws.root, file).replace(/\\/g, '/');
}

function plan(root) {
  const ws = workspace(root);
  return Object.entries(KINDS).map(([kind, def]) => {
    const file = def.file(ws);
    const entry = { kind, file: rel(ws, file), path: file, from: null, to: null, status: 'absent', steps: [], error: null };
    let text;
    try {
      text = readText(file, null);
    } catch (err) {
      return { ...entry, status: 'error', error: err.message };
    }
    if (text === null) return entry;
    let doc;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      return { ...entry, status: 'error', error: `not valid JSON (${err.message}); run \`aieos doctor\`` };
    }
    const check = checkVersion(kind, doc);
    entry.from = check.version;
    entry.to = check.current;
    if (check.status === 'current') return { ...entry, status: 'current', text };
    if (check.status !== 'older') return { ...entry, status: 'error', error: check.message };
    try {
      const migrated = migrateDoc(kind, doc);
      const errors = validateWith(def.schema, migrated.doc);
      if (errors.length) {
        return { ...entry, status: 'error', error: `the migrated document would be invalid: ${errors.slice(0, 5).join('; ')}` };
      }
      return { ...entry, status: 'migrate', steps: migrated.steps, text };
    } catch (err) {
      return { ...entry, status: 'error', error: err.message };
    }
  });
}

/**
 * Upgrade the workspace's versioned files. All files are planned and validated first; nothing is written when any file
 * cannot be migrated (ok: false). Originals are copied to engineering/.ai-eos/migrations/<stamp>/ before they are replaced.
 * An existing engineering/.ai-eos/.gitignore also gets the entries this plugin version needs (never removing a line):
 * `gitignore: { file, missing, added }` (null when the file does not exist; `missing` is what a dry run would add).
 * Returns { ok, dryRun, files: [{ kind, file, from, to, status, steps, error }], gitignore, backup, warnings }.
 * status: 'current' | 'migrate' (dry run) | 'migrated' | 'absent' | 'error'.
 */
export function migrateWorkspace(root, { dryRun = false } = {}) {
  const ws = workspace(root);
  const entries = plan(root);
  const bad = entries.some((e) => e.status === 'error');
  const todo = entries.filter((e) => e.status === 'migrate');
  const warnings = [];
  let backup = null;
  if (!bad && todo.some((e) => e.kind === 'tasks')) {
    warnings.push('tasks.json changed, so its plan hash changed: an existing plan approval no longer matches and the plan must be approved again (/ai-eos:decide approve plan).');
  }
  if (!bad && todo.some((e) => e.kind === 'config' && readText(ws.config, '').includes('"autopilot"'))) {
    warnings.push('ai-eos.config.json changed: re-check the autopilot approval with `aieos approval status`.');
  }
  if (!bad && !dryRun && todo.length) {
    backup = `${rel(ws, ws.dot)}/migrations/${nowIso().replace(/[:.]/g, '-')}`;
    for (const e of todo) {
      atomicWrite(`${ws.root}/${backup}/${path.basename(e.path)}`, e.text);
    }
    for (const e of todo) {
      const apply = (cur) => {
        // Re-derive under the lock so a concurrent writer is not overwritten with a stale snapshot.
        if (checkVersion(e.kind, cur).status !== 'older') return;
        const { doc } = migrateDoc(e.kind, cur);
        const errors = validateWith(KINDS[e.kind].schema, doc);
        if (errors.length) throw new RuleError(`${e.file}: the migrated document would be invalid: ${errors.slice(0, 5).join('; ')}`);
        for (const k of Object.keys(cur)) delete cur[k];
        Object.assign(cur, doc);
      };
      if (e.kind === 'state') updateJson(e.path, null, apply);
      else withLock(`${e.path}.lock`, () => {
        const cur = JSON.parse(fs.readFileSync(e.path, 'utf8'));
        apply(cur);
        atomicWrite(e.path, JSON.stringify(cur, null, 2) + '\n');
      });
      e.status = 'migrated';
    }
  }
  let gitignore = null;
  const ignoreFile = `${ws.dot}/.gitignore`;
  if (!bad) {
    const missing = missingIgnoreEntries(ignoreFile);
    if (missing) {
      gitignore = { file: rel(ws, ignoreFile), missing, added: !dryRun && missing.length ? addMissingIgnoreEntries(ignoreFile) : [] };
    }
  }
  const files = entries.map(({ text: _text, path: _p, ...rest }) => rest);
  return { ok: !bad, dryRun, files, gitignore, backup, warnings };
}
