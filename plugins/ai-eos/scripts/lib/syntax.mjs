// Fast single-file syntax checks for the PostToolUse hook (milliseconds, no test suites).
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const JSONC = /(^|\/)(tsconfig[^/]*|jsconfig[^/]*|\.eslintrc[^/]*|devcontainer)\.json$|\.jsonc$|(^|\/)\.vscode\//i;

function python() {
  for (const candidate of ['python3', 'python']) {
    const r = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    if (r.status === 0 && /Python 3/.test(`${r.stdout}${r.stderr}`)) return candidate;
  }
  return null;
}

/** Returns an error message, or null when the file parses (or its type is not checked). */
export function syntaxError(abs, rel) {
  if (/\.json$/i.test(rel) && !JSONC.test(rel)) {
    try {
      JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      return err.message;
    }
    return null;
  }
  if (/\.(mjs|cjs|js)$/i.test(rel)) {
    const r = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (r.status !== 0) {
      const msg = (r.stderr || '').trim();
      // JSX/Flow in .js files is not plain JavaScript; node --check cannot judge it.
      if (/Unexpected token '<'|Unexpected token ':'|Cannot use import statement|import declarations may only/.test(msg)) return null;
      return msg.split('\n').slice(0, 8).join('\n');
    }
    return null;
  }
  if (/\.py$/i.test(rel)) {
    const py = python();
    if (!py) return null;
    const r = spawnSync(py, ['-c', 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8-sig").read(), sys.argv[1])', abs], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    if (r.status !== 0) return (r.stderr || '').trim().split('\n').slice(-4).join('\n');
  }
  return null;
}
