// Build: copy the static frontend and its modules into dist/.
import fs from 'node:fs';
import path from 'node:path';

const out = 'dist';
fs.rmSync(out, { recursive: true, force: true });
for (const [from, to] of [['public', out], ['src/frontend', path.join(out, 'src', 'frontend')]]) {
  fs.cpSync(from, to, { recursive: true });
}
if (!fs.existsSync(path.join(out, 'index.html'))) {
  process.stderr.write('build failed: dist/index.html missing\n');
  process.exit(1);
}
process.stdout.write(`build: wrote ${out}/\n`);
