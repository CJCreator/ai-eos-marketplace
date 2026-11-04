// `aieos analyze needs --kind architecture` (1.10.0): the architecture analyst is skipped only when
// engineering/architecture.md exists and the survey's recorded commit is still current; anything undeterminable means needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, test } from 'node:test';
import { architectureNeeds, isIgnoredChange, recordedSurveyCommit } from '../../plugins/ai-eos/scripts/lib/analysis-needs.mjs';
import { aieos, cleanup, read, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const ARCH = '# Architecture\n\n## Context\n\nA small HTTP service with a static frontend.\n\n## Components and module boundaries\n\n| Component | Responsibility |\n|---|---|\n| server | routes (src/server/app.js:1) |\n';
const SURVEY = '<!-- ai-eos:survey:start -->\n<!-- REPO-001 -->\n## Shard S1\n\nSurvey body.\n<!-- ai-eos:survey:end -->\n';

const git = (dir, args) => spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
function commitAll(dir, message = 'work') {
  assert.equal(git(dir, ['add', '-A']).status, 0);
  const r = git(dir, ['commit', '-q', '-m', message]);
  assert.equal(r.status, 0, r.stderr);
  return git(dir, ['rev-parse', 'HEAD']).stdout.trim();
}

/** A committed project whose survey records HEAD and whose architecture.md is real: the fresh baseline. */
function analysed({ summary = (sha) => `# Repository analysis\n\n## Summary\n\nA small service. Analysed commit: ${sha}\n\n${SURVEY}` } = {}) {
  const dir = tempProject('node-web');
  dirs.push(dir);
  write(dir, 'engineering/architecture.md', ARCH);
  write(dir, 'engineering/repo-analysis.md', SURVEY);
  const sha = commitAll(dir, 'baseline');
  write(dir, 'engineering/repo-analysis.md', summary(sha));
  return { dir, sha };
}
const needs = (dir) => aieos(dir, ['analyze', 'needs', '--json']);

describe('recordedSurveyCommit', () => {
  test('reads the hidden marker and the prose line, ignores the survey region, else null', () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    assert.equal(recordedSurveyCommit(`x\n<!-- ai-eos:survey-commit: ${sha} -->\ny`), sha);
    assert.equal(recordedSurveyCommit(`## Summary\n\nAnalysed commit: ${sha}\n`), sha);
    assert.equal(recordedSurveyCommit('Analyzed commit `a1b2c3d` (main)'), 'a1b2c3d', 'American spelling, backticks, short sha');
    assert.equal(recordedSurveyCommit('**Analysed commit:** `a1b2c3d4e5f6`'), 'a1b2c3d4e5f6');
    assert.equal(recordedSurveyCommit('surveyed commit - a1b2c3d4'), 'a1b2c3d4');
    assert.equal(recordedSurveyCommit('Analysed at commit a1b2c3d4'), 'a1b2c3d4');
    assert.equal(recordedSurveyCommit('Surveyed git SHA: a1b2c3d4'), 'a1b2c3d4');
    assert.equal(recordedSurveyCommit('Analyzed HEAD: `a1b2c3d4`'), 'a1b2c3d4');
    assert.equal(recordedSurveyCommit('The last commit a1b2c3d4 changed the router.'), null, 'only an analysed/surveyed commit counts');
    assert.equal(recordedSurveyCommit(`${SURVEY.replace('Survey body.', `Analysed commit: ${sha}`)}`), null, 'a sha inside the survey region is analyst text, not the record');
    assert.equal(recordedSurveyCommit(`<!-- ai-eos:survey-commit: ${sha} -->\n${SURVEY}`), sha, 'the marker outranks everything');
    for (const none of ['', null, undefined, 'No commit recorded.', 'Analysed commit: unknown', 'Analysed commit: abc12']) assert.equal(recordedSurveyCommit(none), null, String(none));
  });
});

describe('isIgnoredChange', () => {
  test('documentation, tests, engineering/ and build output do not count; source and manifests do', () => {
    for (const rel of ['README.md', 'docs/guide.png', 'doc/a.txt', 'documentation/x.js', 'CHANGELOG.md', 'notes/todo.txt', 'test/api.test.js', 'tests/unit/a.mjs', 'src/__tests__/x.js', 'src/a.spec.ts', 'src/a.test.tsx', 'e2e/flow.js',
      'engineering/requirements.md', 'engineering/.ai-eos/state.json', 'node_modules/x/index.js', 'dist/app.js', 'src/dist/gen.js', 'coverage/lcov.info']) {
      assert.equal(isIgnoredChange(rel), true, rel);
    }
    for (const rel of ['src/server/app.js', 'package.json', 'lib/util.mjs', 'public/index.html', 'src/db/schema.prisma', 'migrations/001.sql', 'testing/helper.js', 'src/contest.js', '.github/workflows/ci.yml', 'Dockerfile']) {
      assert.equal(isIgnoredChange(rel), false, rel);
    }
    assert.equal(isIgnoredChange('src\\server\\readme.md'), true, 'Windows separators are normalized');
  });
});

describe('architectureNeeds: needed only when it cannot be skipped safely', () => {
  test('not needed: architecture.md exists and nothing but docs, tests and engineering/ changed since the surveyed commit', () => {
    const { dir, sha } = analysed();
    const r = needs(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.kind, 'architecture');
    assert.equal(r.json.needed, false);
    assert.equal(r.json.survey_commit, sha);
    assert.deepEqual(r.json.changed, []);
    assert.match(r.json.reason, new RegExp(`no source file changed since the surveyed commit ${sha.slice(0, 7)}`));
    assert.match(aieos(dir, ['analyze', 'needs']).stdout, /^not needed: engineering\/architecture\.md exists/);
    // Documentation, a test and an engineering file change: still current.
    write(dir, 'docs/notes.md', 'More docs.\n');
    write(dir, 'README.md', 'Edited readme.\n');
    write(dir, 'test/api.test.js', `${read(dir, 'test/api.test.js')}\n// more tests\n`);
    write(dir, 'engineering/risks.md', '# Risks\n');
    const again = needs(dir).json;
    assert.equal(again.needed, false, again.reason);
    // Committed doc and test changes do not make it stale either.
    commitAll(dir, 'docs and tests');
    assert.equal(needs(dir).json.needed, false);
  });

  test('needed: a source file was modified, added (untracked), staged, deleted or committed after the surveyed commit', () => {
    const edits = {
      modified: (dir) => write(dir, 'src/server/app.js', `${read(dir, 'src/server/app.js')}\n// change\n`),
      untracked: (dir) => write(dir, 'src/server/routes.js', 'export const routes = [];\n'),
      staged: (dir) => { write(dir, 'src/frontend/new.js', 'export const x = 1;\n'); assert.equal(git(dir, ['add', 'src/frontend/new.js']).status, 0); },
      deleted: (dir) => fs.rmSync(path.join(dir, 'src/server/store.js')),
      committed: (dir) => { write(dir, 'src/server/store.js', `${read(dir, 'src/server/store.js')}\n// committed change\n`); commitAll(dir, 'feature'); },
      manifest: (dir) => write(dir, 'package.json', `${read(dir, 'package.json').replace(/\n}\s*$/, ',\n  "x": 1\n}')}\n`),
    };
    for (const [name, edit] of Object.entries(edits)) {
      const { dir, sha } = analysed();
      edit(dir);
      const r = needs(dir).json;
      assert.equal(r.needed, true, `${name}: ${r.reason}`);
      assert.equal(r.survey_commit, sha);
      assert.ok(r.changed.length >= 1 && r.changed.every((f) => !isIgnoredChange(f)), `${name}: ${r.changed}`);
      assert.match(r.reason, new RegExp(`^${r.changed.length} source file\\(s\\) changed since the surveyed commit ${sha.slice(0, 7)}: `), name);
    }
  });

  test('needed: the reason lists at most 5 files, `changed` at most 20', () => {
    const { dir } = analysed();
    for (let i = 0; i < 25; i++) write(dir, `src/gen/f${String(i).padStart(2, '0')}.js`, `export const n = ${i};\n`);
    const r = needs(dir).json;
    assert.equal(r.needed, true);
    assert.equal(r.changed.length, 20);
    assert.match(r.reason, /^25 source file\(s\) changed .*: src\/gen\/f00\.js, src\/gen\/f01\.js, src\/gen\/f02\.js, src\/gen\/f03\.js, src\/gen\/f04\.js, …$/);
  });

  test('needed when architecture.md is missing, blank or still the template', () => {
    const { dir } = analysed();
    fs.rmSync(path.join(dir, 'engineering/architecture.md'));
    assert.match(needs(dir).json.reason, /architecture\.md does not exist/);
    write(dir, 'engineering/architecture.md', '  \n');
    assert.equal(needs(dir).json.needed, true);
    const fresh = tempProject('node-web');
    dirs.push(fresh);
    write(fresh, 'engineering/repo-analysis.md', `Analysed commit: ${'a'.repeat(40)}\n${SURVEY}`);
    assert.equal(fs.existsSync(path.join(fresh, 'engineering/architecture.md')), true, 'init creates the template');
    const r = needs(fresh).json;
    assert.equal(r.needed, true);
    assert.match(r.reason, /architecture\.md is still the template/);
  });

  test('needed when freshness cannot be determined: no survey, no recorded commit, an unknown commit, no git', () => {
    const noSurvey = analysed({ summary: (sha) => `# Repository analysis\n\nAnalysed commit: ${sha}\n` });
    const a = needs(noSurvey.dir).json;
    assert.equal(a.needed, true);
    assert.match(a.reason, /freshness cannot be determined: repo-analysis\.md holds no survey/);

    const noCommit = analysed({ summary: () => `# Repository analysis\n\n## Summary\n\nA small service.\n\n${SURVEY}` });
    const b = needs(noCommit.dir).json;
    assert.equal(b.needed, true);
    assert.match(b.reason, /records no analysed commit/);
    assert.equal(b.survey_commit, null);

    const unknown = analysed({ summary: () => `Analysed commit: ${'deadbeef'.repeat(5)}\n${SURVEY}` });
    const c = needs(unknown.dir).json;
    assert.equal(c.needed, true);
    assert.match(c.reason, /the surveyed commit deadbeefdead is not in this repository/);

    const noGit = tempProject('node-web', { git: false });
    dirs.push(noGit);
    write(noGit, 'engineering/architecture.md', ARCH);
    write(noGit, 'engineering/repo-analysis.md', `Analysed commit: ${'a1b2c3d'.padEnd(40, '0')}\n${SURVEY}`);
    const d = needs(noGit).json;
    assert.equal(d.needed, true, d.reason);
    assert.match(d.reason, /freshness cannot be determined/);
  });

  test('a recorded commit in a hidden marker works the same, and a commit that is only an ancestor still compares against the tree', () => {
    const { dir, sha } = analysed({ summary: (s) => `<!-- ai-eos:survey-commit: ${s} -->\n${SURVEY}` });
    assert.equal(needs(dir).json.needed, false);
    assert.equal(needs(dir).json.survey_commit, sha);
    write(dir, 'src/server/app.js', `${read(dir, 'src/server/app.js')}\n// later\n`);
    commitAll(dir, 'later');
    assert.equal(needs(dir).json.needed, true, 'HEAD moved past the surveyed commit with a source change');
  });
});

describe('aieos analyze needs: CLI', () => {
  test('--kind architecture is the default and the only kind; text and JSON shapes', () => {
    const { dir } = analysed();
    const text = aieos(dir, ['analyze', 'needs']);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^not needed: /);
    const explicit = aieos(dir, ['analyze', 'needs', '--kind', 'architecture', '--json']);
    assert.deepEqual(Object.keys(explicit.json).sort(), ['changed', 'kind', 'needed', 'ok', 'reason', 'survey_commit']);
    assert.equal(typeof explicit.json.needed, 'boolean');
    assert.equal(typeof explicit.json.reason, 'string');
    write(dir, 'src/server/app.js', `${read(dir, 'src/server/app.js')}\n// change\n`);
    const stale = aieos(dir, ['analyze', 'needs', '--json']);
    assert.equal(stale.code, 0, 'needed is an answer, not a failure: the exit code stays 0');
    assert.equal(stale.json.needed, true);
    assert.match(aieos(dir, ['analyze', 'needs']).stdout, /^needed: 1 source file\(s\) changed/);
    const bad = aieos(dir, ['analyze', 'needs', '--kind', 'security']);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--kind must be one of: architecture/);
    assert.match(aieos(dir, ['analyze', 'nope']).stderr, /analyze needs \[--kind architecture\]/);
  });

  test('it is read-only: nothing under engineering/ changes', () => {
    const { dir } = analysed();
    const walk = (rel) => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((e) => (e.isDirectory() ? walk(`${rel}/${e.name}`) : [`${rel}/${e.name}:${fs.readFileSync(path.join(dir, rel, e.name), 'utf8').length}`]));
    const snapshot = () => walk('engineering').join('\n');
    const before = snapshot();
    aieos(dir, ['analyze', 'needs']);
    aieos(dir, ['analyze', 'needs', '--json']);
    assert.equal(snapshot(), before);
  });
});
