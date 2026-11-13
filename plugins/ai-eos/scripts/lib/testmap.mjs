// Scoped test selection: the test files that cover a set of changed files, so a check can run only those.
// A changed file that matches the check's `test_glob` is a test and maps to itself. A source file maps to the test
// files that exist by convention (see candidatesFor). A `coverage_map` command (with `{files}`) is run with the sources
// and adds the test paths it prints. A source with no test is `uncovered`: the caller then runs the full command.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from './config.mjs';
import { normalizeScopeFiles } from './checks.mjs';
import { matchAny } from './glob.mjs';
import { loadPlan } from './plan.mjs';

const JS_EXTS = (ext) => [...new Set([ext, 'js', 'ts'].filter(Boolean))];
const isFile = (abs) => {
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
};
const listNames = (abs) => {
  try {
    return fs.readdirSync(abs, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
};
const norm = (f) => String(f).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');

/** The directory suffixes of a source directory: "a/b/c" -> ["a/b/c", "b/c", "c", ""] (rel paths under test/ or tests/). */
function relDirs(dir) {
  const parts = dir ? dir.split('/') : [];
  const out = [];
  for (let i = 0; i <= parts.length; i++) out.push(parts.slice(i).join('/'));
  return [...new Set(out)];
}

/**
 * Convention candidates of a source file (POSIX, root relative). Existing ones are the tests it maps to:
 *   dir/foo.{test,spec}.{ext,js,ts}     dir/__tests__/foo[._-]*     test(s)/<rel>/foo.{test,spec}.*
 *   dir/test_foo.py                     tests/<rel>/test_foo.py      dir/foo_test.py     dir/*_test.go (Go)
 */
function candidatesFor(source, { listDir }) {
  const dir = source.includes('/') ? source.slice(0, source.lastIndexOf('/')) : '';
  const base = source.slice(dir.length ? dir.length + 1 : 0);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot + 1) : '';
  const join = (...parts) => parts.filter((p) => p !== '').join('/');
  const out = [];
  for (const kind of ['test', 'spec']) {
    for (const e of JS_EXTS(ext)) out.push(join(dir, `${stem}.${kind}.${e}`));
  }
  for (const name of listDir(join(dir, '__tests__'))) {
    const rest = name.slice(stem.length);
    if (name.startsWith(stem) && (rest === '' || /^[._-]/.test(rest))) out.push(join(dir, '__tests__', name));
  }
  for (const root of ['test', 'tests']) {
    for (const rel of relDirs(dir)) {
      for (const kind of ['test', 'spec']) {
        for (const e of JS_EXTS(ext)) out.push(join(root, rel, `${stem}.${kind}.${e}`));
      }
      out.push(join(root, rel, `test_${stem}.py`));
    }
  }
  out.push(join(dir, `test_${stem}.py`), join(dir, `${stem}_test.py`));
  if (ext === 'go') for (const name of listDir(dir)) if (name.endsWith('_test.go')) out.push(join(dir, name));
  return [...new Set(out)];
}

/**
 * Which tests cover the changed files of one check.
 * `check` carries the optional `test_glob` (string array: what counts as a test file) and `coverage_map` (a command
 * with `{files}`). `exists(rel)` says whether a root-relative file exists (default: the file system under `root`).
 * `coverage: false` skips the coverage_map command (task verification reads the recorded covers instead).
 * Returns { tests, covers, uncovered, mapped_by }: the selected test files, the changed files they cover, the changed
 * files with no test, and how they were mapped ('convention', 'coverage_map', 'convention+coverage_map', or null).
 */
export function testsFor(root, check, changed, { exists = (p) => isFile(path.join(root, p)), coverage = true } = {}) {
  const globs = Array.isArray(check?.test_glob) ? check.test_glob.filter(Boolean) : [];
  const isTest = (f) => globs.length > 0 && matchAny(f, globs);
  const listDir = (rel) => listNames(path.join(root, rel));
  const files = [...new Set((changed || []).map(norm).filter(Boolean))].sort();
  const tests = new Set();
  const covers = new Set();
  const mapped = new Set();
  const sources = [];
  for (const f of files) {
    if (isTest(f)) {
      tests.add(f);
      covers.add(f);
      mapped.add('convention');
      continue;
    }
    sources.push(f);
    const found = candidatesFor(f, { listDir }).filter((c) => exists(c) && (!globs.length || isTest(c)));
    if (found.length) {
      found.forEach((c) => tests.add(c));
      covers.add(f);
      mapped.add('convention');
    }
  }
  const uncovered = sources.filter((f) => !covers.has(f));
  const command = typeof check?.coverage_map === 'string' ? check.coverage_map : '';
  if (coverage && command.includes('{files}') && uncovered.length) {
    // The command runs with every changed source, quoted and validated like `check run --files` (normalizeScopeFiles: a
    // file the shells cannot quote safely maps nothing, so it stays uncovered and the scoped run is refused). A non-zero
    // exit maps nothing. Test paths it prints count when they exist, pass the same validation and match test_glob; when it
    // prints at least one, the sources it was given are covered by them.
    let quoted = null;
    try {
      quoted = normalizeScopeFiles(root, sources).map((f) => `"${f}"`).join(' ');
    } catch { /* an unquotable source path: nothing is mapped */ }
    const r = quoted === null ? null : spawnSync(command.split('{files}').join(quoted), { cwd: root, shell: true, encoding: 'utf8', timeout: 120000, windowsHide: true });
    if (r && r.status === 0) {
      const printed = [...new Set(String(r.stdout || '').split(/\r?\n/).map(norm).filter(Boolean))].filter((p) => {
        try {
          return normalizeScopeFiles(root, [p])[0] === p && exists(p) && (!globs.length || isTest(p));
        } catch {
          return false;
        }
      });
      if (printed.length) {
        printed.forEach((p) => tests.add(p));
        for (const f of uncovered) covers.add(f);
        mapped.add('coverage_map');
      }
    }
  }
  const coveredNow = [...covers].sort();
  return {
    tests: [...tests].sort(),
    covers: coveredNow,
    uncovered: files.filter((f) => !covers.has(f)),
    mapped_by: mapped.size ? [...mapped].sort().join('+') : null,
  };
}

/**
 * The test spec of a check: `test_glob` and `coverage_map` from the config check or the first task validation entry
 * that declares them. Returns { test_glob, coverage_map } (either may be undefined).
 */
export function testSpecFor(root, checkId) {
  const { config } = loadConfig(root);
  const { plan } = loadPlan(root);
  const entries = [
    ...(config?.checks || []).filter((c) => c.check_id === checkId),
    ...(plan?.tasks || []).flatMap((t) => (t.validation || []).filter((v) => v.check_id === checkId)),
  ];
  const spec = { test_glob: undefined, coverage_map: undefined };
  for (const e of entries) {
    if (!spec.test_glob && Array.isArray(e.test_glob) && e.test_glob.length) spec.test_glob = e.test_glob;
    if (!spec.coverage_map && typeof e.coverage_map === 'string' && e.coverage_map) spec.coverage_map = e.coverage_map;
  }
  return spec;
}
