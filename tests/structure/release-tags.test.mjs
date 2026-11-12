// Release tags (1.9.1): the template's marketplace ref must resolve, so CI creates v<version> and the pin is checked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PLUGIN, REPO } from '../helpers/env.mjs';

const read = (...p) => fs.readFileSync(path.join(REPO, ...p), 'utf8');
const json = (...p) => JSON.parse(read(...p));

test('release-tags workflow has the required structure', () => {
  const wf = read('.github', 'workflows', 'release-tags.yml');
  assert.match(wf, /^on:/m);
  assert.match(wf, /^ {2}push:/m);
  assert.match(wf, /plugins\/ai-eos\/\.claude-plugin\/plugin\.json/);
  assert.match(wf, /\.claude-plugin\/marketplace\.json/);
  assert.match(wf, /^ {2}workflow_dispatch:/m);
  assert.match(wf, /^ {6}backfill:/m);
  assert.match(wf, /type: boolean/);
  assert.match(wf, /default: false/);
  assert.match(wf, /^permissions:\s*\n {2}contents: write/m);
  assert.match(wf, /fetch-depth: 0/);
  assert.match(wf, /git tag -a /, 'creates annotated tags');
  assert.ok(!/git tag -d "?v\$\{VERSION|push (-f|--force)|--delete/.test(wf), 'never moves or deletes the current tag');
  assert.ok(!/\t/.test(wf), 'no tab characters in YAML');
});

test('ci: timeouts, required macOS, Node 20/22 matrix, fast gate first', () => {
  const ci = read('.github', 'workflows', 'ci.yml');
  assert.equal((ci.match(/timeout-minutes: 25/g) || []).length, 2, 'self-tests and validate have a timeout');
  assert.ok(!/continue-on-error/.test(ci), 'macOS is a required job: no continue-on-error');
  assert.match(ci, /os: \[ubuntu-latest, windows-latest, macos-latest\]/);
  assert.match(ci, /node: \[20, 22\]/);
  assert.match(ci, /^ {2}fast:/m);
  assert.match(ci, /needs: fast/);
  assert.match(ci, /npm run lint/);
  assert.match(ci, /npm run typecheck/);
});

test('versions: template pin equals v<plugin version>; marketplace and plugin agree', () => {
  const version = json('plugins', 'ai-eos', '.claude-plugin', 'plugin.json').version;
  const entry = json('.claude-plugin', 'marketplace.json').plugins.find((p) => p.name === 'ai-eos');
  assert.equal(entry.version, version);
  const tpl = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'templates', 'claude-settings.project.json'), 'utf8'));
  assert.equal(tpl.extraKnownMarketplaces['ai-eos-marketplace'].source.ref, `v${version}`);
});
