// Corruption recovery: state.json.bak is kept on every write; `aieos doctor --repair` restores from it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { aieos, cleanup, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
function project() {
  const dir = tempProject('node-web');
  dirs.push(dir);
  return dir;
}
const dot = (dir) => path.join(dir, 'engineering', '.ai-eos');
const statePath = (dir) => path.join(dot(dir), 'state.json');

test('every state write keeps the previous good copy as state.json.bak', () => {
  const dir = project();
  const first = JSON.parse(fs.readFileSync(statePath(dir), 'utf8'));
  assert.equal(aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'go']).code, 0);
  const bak = JSON.parse(fs.readFileSync(`${statePath(dir)}.bak`, 'utf8'));
  const now = JSON.parse(fs.readFileSync(statePath(dir), 'utf8'));
  // One command may write state several times (transition, then the progress refresh): the copy is the write before the last.
  assert.equal(bak.workflow_id, first.workflow_id);
  assert.equal(now.state, 'ANALYZING');
  assert.ok(bak.history.length >= first.history.length && bak.history.length <= now.history.length);
  assert.match(fs.readFileSync(path.join(dot(dir), '.gitignore'), 'utf8'), /^state\.json\.bak$/m);
});

test('a corrupt state.json is diagnosed by doctor and restored by doctor --repair, saying what was lost', () => {
  const dir = project();
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'one']);
  aieos(dir, ['state', 'set', 'PLANNING', '--reason', 'two']); // .bak now holds ANALYZING
  fs.writeFileSync(statePath(dir), '{"schema_version": 1, "workflow_id": "WF-x", "sta');

  const broken = aieos(dir, ['state', 'get']);
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /Invalid JSON/);
  assert.match(broken.stderr, /aieos doctor/);

  const diag = aieos(dir, ['doctor', '--json']);
  assert.equal(diag.code, 1);
  assert.ok(diag.json.findings.some((f) => f.code === 'json-parse' && f.file.endsWith('state.json')));
  assert.ok(diag.json.findings.some((f) => f.code === 'state-restorable' && f.fixable));
  assert.equal(fs.readFileSync(statePath(dir), 'utf8').startsWith('{"schema_version": 1, "workflow_id": "WF-x", "sta'), true, 'diagnosis writes nothing');

  const fix = aieos(dir, ['doctor', '--repair']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  assert.match(fix.stdout, /Restored engineering\/\.ai-eos\/state\.json from engineering\/\.ai-eos\/state\.json\.bak/);
  assert.match(fix.stdout, /Lost: every change made after/);
  const kept = fs.readdirSync(dot(dir)).filter((f) => f.startsWith('state.json.corrupt-'));
  assert.equal(kept.length, 1, 'the unreadable file is kept, not destroyed');
  assert.ok(['ANALYZING', 'PLANNING'].includes(JSON.parse(fs.readFileSync(statePath(dir), 'utf8')).state));
  assert.equal(aieos(dir, ['state', 'get']).code, 0);
});

test('a missing state.json with a valid backup is restorable, and doctor needs no valid workspace', () => {
  const dir = project();
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'one']);
  fs.unlinkSync(statePath(dir));
  const r = aieos(dir, ['doctor', '--repair', '--json']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.repaired, true);
  assert.ok(fs.existsSync(statePath(dir)));
});

test('without a usable backup doctor reports the problem and never invents state', () => {
  const dir = project();
  fs.writeFileSync(statePath(dir), 'not json');
  const r = aieos(dir, ['doctor', '--repair', '--json']);
  assert.equal(r.code, 1);
  assert.ok(r.json.findings.some((f) => f.code === 'state-unrecoverable'));
  assert.equal(fs.readFileSync(statePath(dir), 'utf8'), 'not json');
});

test('a schema version mismatch is not "repaired" from the backup', () => {
  const dir = project();
  aieos(dir, ['state', 'set', 'ANALYZING', '--reason', 'one']);
  const s = JSON.parse(fs.readFileSync(statePath(dir), 'utf8'));
  s.schema_version = 9;
  fs.writeFileSync(statePath(dir), JSON.stringify(s));
  const r = aieos(dir, ['doctor', '--repair', '--json']);
  assert.equal(r.code, 1);
  assert.ok(r.json.findings.some((f) => f.code === 'version'));
  assert.equal(JSON.parse(fs.readFileSync(statePath(dir), 'utf8')).schema_version, 9);
});

test('doctor --repair removes stale lock and tmp files but leaves evidence and approvals alone', () => {
  const dir = project();
  const old = new Date(Date.now() - 3600e3);
  const lock = path.join(dot(dir), 'events.jsonl.lock');
  const tmp = path.join(dot(dir), 'state.json.4242.abcd1234.tmp');
  fs.writeFileSync(lock, 'garbage');
  fs.writeFileSync(tmp, '{}');
  fs.utimesSync(lock, old, old);
  fs.utimesSync(tmp, old, old);
  const ev = path.join(dot(dir), 'evidence', 'EV-0001.reserved');
  fs.writeFileSync(ev, 'x');
  fs.utimesSync(ev, old, old);
  const approvalsBefore = fs.readFileSync(path.join(dot(dir), 'approvals.json'), 'utf8');

  const diag = aieos(dir, ['doctor', '--json']);
  assert.equal(diag.code, 0, 'stale files are warnings, not errors');
  const codes = diag.json.findings.map((f) => f.code);
  assert.ok(codes.includes('stale-lock') && codes.includes('stale-tmp') && codes.includes('orphan-reservation'));
  assert.ok(fs.existsSync(lock));

  const fix = aieos(dir, ['doctor', '--repair', '--json']);
  assert.equal(fix.code, 0);
  assert.ok(!fs.existsSync(lock) && !fs.existsSync(tmp));
  assert.ok(fs.existsSync(ev), 'orphan reservations are reported, never deleted');
  assert.equal(fs.readFileSync(path.join(dot(dir), 'approvals.json'), 'utf8'), approvalsBefore);
});

test('doctor on a healthy workspace passes', () => {
  const dir = project();
  const r = aieos(dir, ['doctor']);
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /No errors/);
});

const OLD_IGNORE = '# my own\nlocks.json\nmy-local-notes.txt\nevents.jsonl\n';

test('doctor warns about missing .gitignore entries and --repair appends them without removing user lines', () => {
  const dir = project();
  const file = path.join(dot(dir), '.gitignore');
  fs.writeFileSync(file, OLD_IGNORE);
  const diag = aieos(dir, ['doctor', '--json']);
  const f = diag.json.findings.find((x) => x.code === 'gitignore');
  assert.ok(f, JSON.stringify(diag.json.findings));
  assert.equal(f.level, 'warn');
  assert.equal(f.fixable, true);
  for (const e of ['state.json.bak', 'snapshots.json', 'snapshots/', 'integration.json', 'migrations/']) assert.ok(f.missing.includes(e), e);
  assert.ok(!f.missing.includes('locks.json'));
  assert.equal(fs.readFileSync(file, 'utf8'), OLD_IGNORE, 'diagnosis writes nothing');

  const fix = aieos(dir, ['doctor', '--repair', '--json']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  assert.ok(fix.json.actions.some((a) => a.action === 'gitignore'));
  assert.ok(!fix.json.findings.some((x) => x.code === 'gitignore'), 'clean after the repair');
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.startsWith(OLD_IGNORE.trimEnd()), 'user lines kept in place');
  assert.match(after, /^state\.json\.bak$/m);
  assert.match(after, /^snapshots\/$/m);
  assert.equal(after.split('\n').filter((l) => l === 'locks.json').length, 1, 'no duplicates');
});

test('aieos migrate (and --dry-run) completes an existing .gitignore', () => {
  const dir = project();
  const file = path.join(dot(dir), '.gitignore');
  fs.writeFileSync(file, OLD_IGNORE);
  const dry = aieos(dir, ['migrate', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.ok(dry.json.gitignore.missing.includes('state.json.bak'));
  assert.deepEqual(dry.json.gitignore.added, []);
  assert.equal(fs.readFileSync(file, 'utf8'), OLD_IGNORE);

  const run = aieos(dir, ['migrate', '--json']);
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.ok(run.json.gitignore.added.includes('snapshots/'));
  assert.match(aieos(dir, ['migrate']).stdout, /Nothing to migrate/);
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.includes('my-local-notes.txt'));
  assert.match(after, /^migrations\/$/m);
});
