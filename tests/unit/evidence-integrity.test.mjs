// Evidence integrity: human-only category waivers, genuine-evidence validation at the gate, content-based
// fingerprints (no HEAD, git-ignore decides, src/build counts), whole-tree freshness at the gate, relative cwd,
// the evidence cache and run-many rendering checks.md once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { listEvidence, recordHumanWaiver } from '../../plugins/ai-eos/scripts/lib/checks.mjs';
import { treeFingerprint } from '../../plugins/ai-eos/scripts/lib/fingerprint.mjs';
import { evaluateGate } from '../../plugins/ai-eos/scripts/lib/gate.mjs';
import { aieos, cleanup, tempDir, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const git = (dir, ...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });

function project({ checks, categories = ['unit'] } = {}) {
  const dir = tempProject(null);
  dirs.push(dir);
  write(dir, 'engineering/ai-eos.config.json', {
    schema_version: 1, require_plan_approval: false, mandatory_categories: categories,
    checks: checks || [{ check_id: 'CHK-UT', name: 'unit', command: 'node -e "process.exit(0)"', category: 'unit', mandatory: true }],
  });
  write(dir, 'src/app.js', 'export const x = 1;\n');
  write(dir, 'src/build/gen.js', 'export const g = 1;\n');
  write(dir, 'README.md', '# demo\n');
  return dir;
}
const unmet = (dir) => evaluateGate(dir).unmet.join('\n');
const evFile = (dir, id) => path.join(dir, `engineering/.ai-eos/evidence/${id}.json`);

describe('mandatory-category waiver is human-only', () => {
  test('check record refuses NOT APPLICABLE for a mandatory category; other categories keep working', () => {
    const dir = project({ checks: [] });
    const r = aieos(dir, ['check', 'record', 'CHK-XX', '--verdict', 'NOT APPLICABLE', '--category', 'unit', '--reason', 'no unit tests here']);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /only the developer may waive/);
    assert.match(r.stdout + r.stderr, /\/ai-eos:decide waive unit/);
    assert.match(r.stdout + r.stderr, /inbox/);
    assert.equal(aieos(dir, ['check', 'record', 'CHK-XX', '--verdict', 'NOT APPLICABLE', '--category', 'security', '--reason', 'nothing to scan']).code, 0);
    assert.match(unmet(dir), /Mandatory category "unit"/);
  });

  test('a human waiver satisfies the category; a forged marker on a model record does not', () => {
    const dir = project({ checks: [] });
    const e = recordHumanWaiver(dir, 'unit', 'Prototype, developer accepts no unit tests', { approver: 'dev', sessionId: 's1' });
    assert.equal(e.recorded_by, 'aieos human waiver');
    assert.equal(e.waived_by.source, 'UserPromptExpansion');
    assert.equal(e.waived_by.approver, 'dev');
    assert.equal(e.cwd, '.');
    assert.doesNotMatch(unmet(dir), /Mandatory category "unit"/);

    const forged = project({ checks: [] });
    assert.equal(aieos(forged, ['check', 'record', 'CHK-XX', '--verdict', 'NOT APPLICABLE', '--category', 'security', '--reason', 'nothing to scan']).code, 0);
    const rec = JSON.parse(fs.readFileSync(evFile(forged, 'EV-0001'), 'utf8'));
    rec.category = 'unit';
    write(forged, 'engineering/.ai-eos/evidence/EV-0001.json', rec);
    assert.match(unmet(forged), /Mandatory category "unit"/, 'a plain NOT APPLICABLE never counts');
    rec.waived_by = { source: 'UserPromptExpansion', approver: 'me', at: new Date().toISOString() };
    write(forged, 'engineering/.ai-eos/evidence/EV-0001.json', rec);
    assert.match(unmet(forged), /Mandatory category "unit"/, 'the marker without recorded_by "aieos human waiver" never counts');
  });
});

describe('the gate validates PASS evidence', () => {
  test('a genuine run satisfies the gate; cwd is project-relative', () => {
    const dir = project();
    const r = aieos(dir, ['check', 'run', 'CHK-UT', '--json']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.evidence.cwd, '.');
    assert.doesNotMatch(unmet(dir), /CHK-UT|category/);
  });

  test('a forged PASS without a fingerprint, or not from check run, is rejected', () => {
    const dir = project();
    assert.equal(aieos(dir, ['check', 'run', 'CHK-UT']).code, 0);
    const rec = JSON.parse(fs.readFileSync(evFile(dir, 'EV-0001'), 'utf8'));
    delete rec.tree_fingerprint;
    write(dir, 'engineering/.ai-eos/evidence/EV-0001.json', rec);
    assert.match(unmet(dir), /CHK-UT PASS EV-0001 is not accepted: it has no tree fingerprint/);
    assert.match(unmet(dir), /Mandatory category "unit"/);
    rec.tree_fingerprint = treeFingerprint(dir);
    rec.recorded_by = 'aieos check record';
    write(dir, 'engineering/.ai-eos/evidence/EV-0001.json', rec);
    assert.match(unmet(dir), /CHK-UT PASS EV-0001 is not accepted: it was not recorded by `aieos check run`/);
  });

  test('a log that no longer matches its sha256 is rejected; a missing log is tolerated', () => {
    const dir = project();
    const r = aieos(dir, ['check', 'run', 'CHK-UT', '--json']);
    const log = path.join(dir, r.json.evidence.log_path);
    const original = fs.readFileSync(log, 'utf8');
    fs.writeFileSync(log, `${original}\ntampered\n`);
    assert.match(unmet(dir), /CHK-UT PASS EV-0001 is not accepted: its log .* does not match/);
    fs.unlinkSync(log);
    assert.doesNotMatch(unmet(dir), /CHK-UT/);
  });

  test('a check whose paths still match cannot satisfy the final gate once other code changed', () => {
    const dir = project({ checks: [{ check_id: 'CHK-UT', name: 'unit', command: 'node -e "process.exit(0)"', category: 'unit', mandatory: true, paths: ['src/app.js'] }] });
    assert.equal(aieos(dir, ['check', 'run', 'CHK-UT']).code, 0);
    assert.doesNotMatch(unmet(dir), /CHK-UT/);
    write(dir, 'README.md', '# changed\n');
    assert.match(unmet(dir), /CHK-UT PASS EV-0001 is stale.*re-run it/);
    // ...but the same PASS is still reusable during the run.
    const reuse = aieos(dir, ['check', 'run', 'CHK-UT', '--if-stale', '--json']);
    assert.equal(reuse.json.reused, true);
    assert.equal(reuse.json.fresh_by, 'paths');
  });
});

describe('fingerprint', () => {
  test('source under a directory named build counts; ignored output and engineering/ do not', () => {
    const dir = project();
    write(dir, '.gitignore', 'out/\n');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-UT']).code, 0);
    const base = treeFingerprint(dir);
    assert.match(base, /^git2:/);
    write(dir, 'out/artifact.bin', 'x');
    write(dir, 'engineering/notes.md', 'x');
    assert.equal(treeFingerprint(dir), base, 'git-ignored output and engineering/ are not code');
    write(dir, 'src/build/gen.js', 'export const g = 2;\n');
    assert.notEqual(treeFingerprint(dir), base);
    assert.match(unmet(dir), /CHK-UT PASS EV-0001 is stale/);
  });

  test('an untracked file named *.log or under dist/ is real content in git mode', () => {
    const dir = project();
    const base = treeFingerprint(dir);
    write(dir, 'src/dist/a.js', '1');
    const a = treeFingerprint(dir);
    assert.notEqual(a, base);
    write(dir, 'notes.log', 'x');
    assert.notEqual(treeFingerprint(dir), a);
  });

  test('a commit with identical content does not stale evidence', () => {
    const dir = project();
    git(dir, 'add', '-A');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-UT']).code, 0);
    const before = treeFingerprint(dir);
    git(dir, 'commit', '-qm', 'one');
    assert.equal(treeFingerprint(dir), before, 'tracked after commit');
    assert.doesNotMatch(unmet(dir), /CHK-UT|category/);
    // modified-then-committed content is identical to modified-uncommitted content
    write(dir, 'src/app.js', 'export const x = 2;\n');
    const dirty = treeFingerprint(dir);
    git(dir, 'commit', '-qam', 'two');
    assert.equal(treeFingerprint(dir), dirty);
    git(dir, 'mv', 'README.md', 'README2.md');
    const moved = treeFingerprint(dir);
    git(dir, 'commit', '-qm', 'three');
    assert.equal(treeFingerprint(dir), moved);
    fs.unlinkSync(path.join(dir, 'src/app.js'));
    assert.notEqual(treeFingerprint(dir), moved, 'a deleted file counts');
  });

  test('walk fallback (no git): only top-level build dirs and node_modules/.git/__pycache__ are skipped', () => {
    const dir = tempDir('aieos-fp-walk-');
    dirs.push(dir);
    write(dir, 'src/app.js', '1');
    const base = treeFingerprint(dir);
    assert.match(base, /^fs2:/);
    write(dir, 'build/out.js', 'x');
    write(dir, 'src/node_modules/m/i.js', 'x');
    write(dir, 'src/__pycache__/a.txt', 'x');
    assert.equal(treeFingerprint(dir), base);
    write(dir, 'src/build/gen.js', 'x');
    assert.notEqual(treeFingerprint(dir), base);
  });
});

describe('evidence listing and run-many', () => {
  test('listEvidence picks up an in-place rewrite and new files (cache never trusts stale data)', () => {
    const dir = project();
    assert.equal(aieos(dir, ['check', 'run', 'CHK-UT']).code, 0);
    assert.equal(listEvidence(dir)[0].verdict, 'PASS');
    const rec = JSON.parse(fs.readFileSync(evFile(dir, 'EV-0001'), 'utf8'));
    rec.verdict = 'FAIL';
    rec.actual_result = `${rec.actual_result} (edited)`;
    write(dir, 'engineering/.ai-eos/evidence/EV-0001.json', rec);
    assert.equal(listEvidence(dir)[0].verdict, 'FAIL');
    assert.equal(aieos(dir, ['check', 'run', 'CHK-UT']).code, 0);
    assert.equal(listEvidence(dir).length, 2);
  });

  test('run-many renders checks.md once for the batch and it lists every check', () => {
    const dir = project({
      checks: ['A', 'B', 'C'].map((n) => ({ check_id: `CHK-${n}${n}`, name: `check ${n}`, command: 'node -e "process.exit(0)"', category: 'unit', mandatory: false })),
    });
    const r = aieos(dir, ['check', 'run-many', 'CHK-AA', 'CHK-BB', 'CHK-CC', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const md = fs.readFileSync(path.join(dir, 'engineering/checks.md'), 'utf8');
    for (const n of ['A', 'B', 'C']) assert.match(md, new RegExp(`CHK-${n}${n} \\|.*PASS`));
  });
});
