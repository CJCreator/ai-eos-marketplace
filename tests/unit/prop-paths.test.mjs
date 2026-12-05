// P19a (dc3ee37): relToRoot gives the same answer whether the project root or the path is named through an alias
// (a symlink here; a junction or 8.3 short name on Windows, /var -> /private/var on macOS), and never a non-null
// answer for a path outside the project (lib/paths.mjs).
// P19b (dc3ee37): a check always runs Python from source: an edit that keeps a module's size and mtime changes the
// verdict of the next run (lib/checks.mjs checkEnv: empty per-run PYTHONPYCACHEPREFIX, PYTHONDONTWRITEBYTECODE=1).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import { runCheck } from '../../plugins/ai-eos/scripts/lib/checks.mjs';
import { normalizeAbs, relToRoot, toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { array, bool, forAll, int, oneOf, pick, record, string } from '../helpers/prop.mjs';
import { cleanup, tempDir, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

describe('P19a relToRoot through an aliased root', () => {
  let base;
  let real;
  let alias;
  let outside;
  before(() => {
    base = normalizeAbs(fs.realpathSync(tempDir('aieos-prop-alias-')));
    dirs.push(base);
    real = `${base}/proj`;
    outside = `${base}/proj-other`;
    for (const d of [`${real}/src/a b`, `${real}/é/中`, `${outside}/src`]) fs.mkdirSync(d, { recursive: true });
    alias = `${base}/link`;
    fs.symlinkSync(real, alias, 'dir');
    fs.symlinkSync(outside, `${base}/link-other`, 'dir');
  });

  // Path segments: existing and missing names, unicode, spaces, `.` and `..`. No backslash: on POSIX path.resolve
  // reads it as part of a name (so `a\b/..` is resolved as one segment) and normalizeAbs turns it into a separator
  // afterwards; that mixed reading is a question of its own (the todo test below), not of aliases.
  const segment = oneOf(
    pick(['src', 'a b', 'é', '中', 'x.js', '.env', 'new', '.', '..', 'proj', 'proj-other', 'link']),
    string({ chars: 'abé .-', minLength: 1, maxLength: 4 }),
  );
  const input = record({ segments: array(segment, { maxLength: 5 }), rootAlias: bool(), pathBase: pick(['real', 'alias', 'other', 'otherAlias']), relative: bool() });

  test('the same answer through the alias as on real paths; null for every path outside the project', () => {
    forAll(input, ({ segments, rootAlias, pathBase, relative }) => {
      const tail = segments.join('/');
      const baseDir = { real, alias, other: outside, otherAlias: `${base}/link-other` }[pathBase];
      const root = rootAlias ? alias : real;
      const p = relative && pathBase === (rootAlias ? 'alias' : 'real') ? tail || '.' : `${baseDir}/${tail}`;
      // The reference: both sides on real paths (resolved through the file system, `..` applied after symlinks the way
      // path.resolve does it: lexically).
      // The engine reads a backslash as a separator (Windows hook payloads), so the reference does too.
      const lexical = normalizeAbs(toPosix(path.isAbsolute(p) ? p : `${root}/${p}`));
      const realPath = lexical.startsWith(`${alias}/`) || lexical === alias ? real + lexical.slice(alias.length)
        : lexical.startsWith(`${base}/link-other`) ? outside + lexical.slice(`${base}/link-other`.length) : lexical;
      const insideReal = realPath === real || realPath.startsWith(`${real}/`);
      const expected = insideReal ? realPath.slice(real.length + 1) : null;
      assert.equal(relToRoot(p, root), expected, `relToRoot(${JSON.stringify(p)}, ${JSON.stringify(root)})`);
    }, { runs: 400 });
  });

  test('a backslash next to a slash gives the same answer through the alias', { todo: 'PROP: relToRoot("<root>/\\\\/src", "<root>") is "//src" (normalizeAbs turns the backslash into a slash after path.resolve, so the empty segment stays) while relToRoot("<alias>/\\\\/src", "<root>") is "src"' }, () => {
    assert.equal(relToRoot(`${real}/\\/src`, real), relToRoot(`${alias}/\\/src`, real));
  });
});

const PYTHON = ['python3', 'python'].find((cmd) => spawnSync(cmd, ['-c', 'import sys; sys.exit(0)'], { encoding: 'utf8' }).status === 0);

describe('P19b a check never runs stale Python bytecode', () => {
  test('after an edit that keeps size and mtime, the next check run sees the new code (6 runs: each spawns two checks)', { skip: !PYTHON && 'python is not installed' }, () => {
    const dir = tempProject(null);
    dirs.push(dir);
    write(dir, 'engineering/ai-eos.config.json', {
      schema_version: 1, require_plan_approval: false, mandatory_categories: ['unit'],
      checks: [{ check_id: 'CHK-PY', name: 'python module', command: `${PYTHON} -c "import mod, sys; sys.exit(mod.CODE)"`, category: 'unit', mandatory: false }],
    });
    const verdict = () => runCheck(dir, 'CHK-PY').verdict;
    // Two module bodies of the same length: CODE = 0 (PASS) or CODE = 1 (FAIL), padded with a comment.
    forAll(record({ first: int(0, 1), pad: int(0, 40), stamp: int(1_600_000_000, 1_700_000_000) }), ({ first, pad, stamp }) => {
      const body = (code) => `CODE = ${code}  # ${'x'.repeat(pad)}\n`;
      const file = path.join(dir, 'mod.py');
      fs.rmSync(path.join(dir, '__pycache__'), { recursive: true, force: true });
      fs.writeFileSync(file, body(first));
      fs.utimesSync(file, stamp, stamp);
      assert.equal(verdict(), first === 0 ? 'PASS' : 'FAIL');
      fs.writeFileSync(file, body(1 - first)); // same size
      fs.utimesSync(file, stamp, stamp); // same mtime
      assert.equal(verdict(), first === 0 ? 'FAIL' : 'PASS', 'the verdict follows the edited source');
    }, { runs: 6, shrinkBudget: 10 });
  });
});
