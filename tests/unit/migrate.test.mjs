// Schema versioning: older workspaces are upgraded by `aieos migrate`, newer ones are refused.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { aieos, cleanup, PLUGIN, tempProject } from '../helpers/env.mjs';

const lib = (name) => import(pathToFileURL(path.join(PLUGIN, 'scripts', 'lib', name)).href);
const dirs = [];
after(() => dirs.forEach(cleanup));

function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}
const statePath = (dir) => path.join(dir, 'engineering', '.ai-eos', 'state.json');
const readState = (dir) => JSON.parse(fs.readFileSync(statePath(dir), 'utf8'));

/** A version-0 state: no schema_version beyond 0, no counters, no release block. */
function writeV0(dir) {
  const s = readState(dir);
  delete s.counters;
  delete s.release;
  s.schema_version = 0;
  fs.writeFileSync(statePath(dir), JSON.stringify(s, null, 2));
  return s;
}

test('a v0 state is refused with a pointer to `aieos migrate`, and left untouched', () => {
  const dir = project();
  writeV0(dir);
  const before = fs.readFileSync(statePath(dir), 'utf8');
  const r = aieos(dir, ['state', 'get']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /schema version 0, older than the version 1/);
  assert.match(r.stderr, /aieos migrate/);
  assert.equal(fs.readFileSync(statePath(dir), 'utf8'), before);
});

test('migrate --dry-run previews, migrate upgrades and keeps a backup of the original', () => {
  const dir = project();
  const v0 = writeV0(dir);
  const dry = aieos(dir, ['migrate', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.dryRun, true);
  const entry = dry.json.files.find((f) => f.kind === 'state');
  assert.equal(entry.status, 'migrate');
  assert.deepEqual([entry.from, entry.to], [0, 1]);
  assert.equal(readState(dir).schema_version, 0, 'dry run writes nothing');

  const real = aieos(dir, ['migrate', '--json']);
  assert.equal(real.code, 0, real.stderr);
  assert.equal(real.json.files.find((f) => f.kind === 'state').status, 'migrated');
  const s = readState(dir);
  assert.equal(s.schema_version, 1);
  assert.deepEqual(s.counters, {});
  assert.deepEqual(s.release, { status: 'NOT_STARTED', version: null, updated_at: null });
  assert.equal(s.workflow_id, v0.workflow_id, 'existing content is preserved');
  const backups = fs.readdirSync(path.join(dir, 'engineering', '.ai-eos', 'migrations'));
  assert.equal(backups.length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'engineering', '.ai-eos', 'migrations', backups[0], 'state.json'), 'utf8'));
  assert.equal(saved.schema_version, 0);

  assert.equal(aieos(dir, ['state', 'get']).code, 0, 'commands work after migrating');
  const again = aieos(dir, ['migrate']);
  assert.match(again.stdout, /Nothing to migrate/);
});

test('a state written by a newer plugin is refused: the plugin is older than the workspace', () => {
  const dir = project();
  const s = readState(dir);
  s.schema_version = 2;
  fs.writeFileSync(statePath(dir), JSON.stringify(s, null, 2));
  const r = aieos(dir, ['state', 'get']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /newer than the version 1 this plugin supports/);
  assert.match(r.stderr, /Update the ai-eos plugin/);
  const m = aieos(dir, ['migrate']);
  assert.equal(m.code, 1);
  assert.match(m.stderr, /newer than/);
  assert.equal(readState(dir).schema_version, 2, 'migrate never downgrades');
  // Writers refuse too, so an old plugin cannot rewrite a newer file.
  const w = aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'x']);
  assert.notEqual(w.code, 0);
  assert.equal(readState(dir).schema_version, 2);
});

test('migrate refuses everything when one file cannot be migrated and writes nothing', () => {
  const dir = project();
  writeV0(dir);
  const cfg = path.join(dir, 'engineering', 'ai-eos.config.json');
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  c.schema_version = 7;
  fs.writeFileSync(cfg, JSON.stringify(c));
  const r = aieos(dir, ['migrate', '--json']);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /refused/);
  assert.equal(readState(dir).schema_version, 0);
});

test('config and tasks without schema_version are upgraded by stamping it', () => {
  const dir = project();
  const cfg = path.join(dir, 'engineering', 'ai-eos.config.json');
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  delete c.schema_version;
  fs.writeFileSync(cfg, JSON.stringify(c));
  const r = aieos(dir, ['migrate', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).schema_version, 1);
});

test('migrateDoc chains single-step migrations in order (synthetic v1 -> v3 registry)', async () => {
  const { migrateDoc } = await lib('migrate.mjs');
  const registry = {
    current: 3,
    migrations: [
      { from: 1, to: 2, describe: 'rename a to b', up: (d) => ({ ...d, schema_version: 2, b: d.a, a: undefined }) },
      { from: 2, to: 3, describe: 'wrap b', up: (d) => ({ ...d, schema_version: 3, b: { value: d.b } }) },
    ],
  };
  const input = { schema_version: 1, a: 'x' };
  const r = migrateDoc('state', input, registry);
  assert.deepEqual([r.from, r.to], [1, 3]);
  assert.equal(r.steps.length, 2);
  assert.deepEqual(r.doc.b, { value: 'x' });
  assert.deepEqual(input, { schema_version: 1, a: 'x' }, 'input is not modified');
  assert.throws(() => migrateDoc('state', { schema_version: 4 }, registry), /newer/);
  assert.throws(() => migrateDoc('state', { schema_version: 0 }, registry), /no migration from schema version 0/);
  assert.throws(() => migrateDoc('state', { schema_version: 1 }, { current: 2, migrations: [{ from: 1, to: 2, up: (d) => d }] }), /did not set schema_version/);
});

test('validateWith reports a version problem on its own, not a pile of structural errors', async () => {
  const { validateWith } = await lib('schema.mjs');
  const errors = validateWith('workflow-state', { schema_version: 5 });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /newer/);
  assert.match(validateWith('task', { plan_id: 'PLAN-001', tasks: [] })[0], /older.*aieos migrate/);
});
