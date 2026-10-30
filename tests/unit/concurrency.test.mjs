// Concurrent writers (parallel hook processes) must not corrupt JSON state or reuse IDs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { cleanup, PLUGIN, tempDir } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

function runNode(code) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(err))));
  });
}

test('20 parallel processes each append to one JSON file without loss', async () => {
  const dir = tempDir();
  dirs.push(dir);
  const file = path.join(dir, 'counter.json').replace(/\\/g, '/');
  const io = pathToFileURL(path.join(PLUGIN, 'scripts', 'lib', 'io.mjs')).href;
  const code = (n) => `import { updateJson } from '${io}'; for (let i = 0; i < 10; i++) updateJson('${file}', { entries: [] }, (d) => { d.entries.push('${n}-' + i); });`;
  await Promise.all(Array.from({ length: 20 }, (_, n) => runNode(code(n))));
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(data.entries.length, 200);
  assert.equal(new Set(data.entries).size, 200);
});
