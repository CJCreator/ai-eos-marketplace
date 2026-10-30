// Minimal zero-dependency lint: syntax check every source file and forbid console.log in src/.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const roots = ['src', 'public', 'scripts', 'test'];
const problems = [];

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : full.endsWith('.js') ? [full] : [];
  });
}

for (const file of roots.flatMap(walk)) {
  const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (check.status !== 0) problems.push(`${file}: syntax error\n${check.stderr}`);
  if (file.startsWith('src') && /console\.log\(/.test(fs.readFileSync(file, 'utf8'))) {
    problems.push(`${file}: console.log is not allowed in src/ (use process.stdout.write)`);
  }
}

if (problems.length) {
  process.stderr.write(`${problems.join('\n')}\n${problems.length} lint problem(s)\n`);
  process.exit(1);
}
process.stdout.write('lint: 0 problems\n');
