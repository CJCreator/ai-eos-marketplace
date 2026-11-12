// CLI argument parsing: unknown flags and swallowed flags are usage errors; --version; the flag registry covers the code.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { aieos, cleanup, PLUGIN, tempProject } from '../helpers/env.mjs';

const cli = await import(pathToFileURL(path.join(PLUGIN, 'scripts', 'lib', 'cli.mjs')).href);
const dirs = [];
after(() => dirs.forEach(cleanup));
const project = () => { const d = tempProject('node-web'); dirs.push(d); return d; };

test('an unknown flag exits 2 with a did-you-mean suggestion', () => {
  const dir = project();
  const r = aieos(dir, ['check', 'record', 'CHK-001', '--verdit', 'PASS', '--reason', 'x']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Unknown flag --verdit\. Did you mean --verdict\?/);
  const none = aieos(dir, ['state', 'get', '--zzzzzzzzzz']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /Unknown flag --zzzzzzzzzz\./);
  assert.doesNotMatch(none.stderr, /Did you mean/);
});

test('a value flag followed by another flag is a usage error, not a swallowed flag', () => {
  const dir = project();
  const r = aieos(dir, ['state', 'set', 'ANALYZING', '--reason', '--json']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--reason needs a value but is followed by --json/);
  // The explicit form still allows a value that starts with --.
  assert.equal(cli.parseArgs(['x', '--reason=--odd']).flags.reason, '--odd');
});

test('-- passes everything after it through, flags included', () => {
  const { positional, flags } = cli.parseArgs(['guard', 'explain', '--agent', 'ai-eos:x', '--', 'git', 'push', '--force', '--bogus']);
  assert.deepEqual(positional, ['guard', 'explain', 'git', 'push', '--force', '--bogus']);
  assert.equal(flags.agent, 'ai-eos:x');
  assert.equal(flags.force, undefined);
});

test('boolean flags, scoped boolean flags and = values keep working', () => {
  assert.deepEqual(cli.parseArgs(['gate', '--complete', '--json']).flags, { complete: true, json: true });
  assert.equal(cli.parseArgs(['config', 'install-settings', '--check']).flags.check, true);
  assert.equal(cli.parseArgs(['recovery', 'open', '--check', 'CHK-1']).flags.check, 'CHK-1');
  assert.equal(cli.parseArgs(['release', 'prepare', '--version', '1.2.3']).flags.version, '1.2.3');
});

test('--version and `version` print the plugin version', () => {
  const expected = JSON.parse(fs.readFileSync(path.join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8')).version;
  const dir = project();
  for (const args of [['--version'], ['version'], ['--version', '--json']]) {
    const r = aieos(dir, args);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(expected), r.stdout);
  }
  assert.equal(aieos(dir, ['--version', '--json']).json.version, expected);
});

test('help lists doctor, migrate and version', () => {
  for (const word of ['doctor', 'migrate', '--version']) assert.ok(cli.HELP.includes(word), word);
});

test('every flag the code reads is in the registry', () => {
  const missing = new Set();
  const scan = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      if (fs.statSync(full).isDirectory()) { scan(full); continue; }
      if (!f.endsWith('.mjs') || f === 'cli.mjs') continue;
      const text = fs.readFileSync(full, 'utf8');
      for (const m of text.matchAll(/\bflags\??\.([a-zA-Z]+)\b|\bflags\[['"]([a-z][a-z-]*)['"]\]/g)) {
        const name = m[1] || m[2];
        // Camel-case property reads are not flag names (e.g. flags.hasOwnProperty); kebab/lowercase ones are.
        if (!cli.KNOWN_FLAGS.has(name)) missing.add(`${path.relative(PLUGIN, full)}: ${name}`);
      }
    }
  };
  scan(path.join(PLUGIN, 'scripts', 'cmd'));
  scan(path.join(PLUGIN, 'scripts', 'lib'));
  assert.deepEqual([...missing], []);
});
