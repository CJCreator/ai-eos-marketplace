// Release status transitions are a table; illegal moves are refused with a clear message.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { aieos, cleanup, PLUGIN, tempProject } from '../helpers/env.mjs';

const state = await import(pathToFileURL(path.join(PLUGIN, 'scripts', 'lib', 'state.mjs')).href);
const dirs = [];
after(() => dirs.forEach(cleanup));

test('the transition table allows the real flow and refuses shortcuts', () => {
  const ok = [['NOT_STARTED', 'AWAITING_APPROVAL'], ['AWAITING_APPROVAL', 'APPROVED'], ['APPROVED', 'DEPLOYED'], ['DEPLOYED', 'VALIDATED'],
    ['APPROVED', 'AWAITING_APPROVAL'], ['AWAITING_APPROVAL', 'AWAITING_APPROVAL'], ['VALIDATED', 'AWAITING_APPROVAL']];
  for (const [a, b] of ok) assert.equal(state.releaseTransitionError(a, b), null, `${a} -> ${b}`);
  const bad = [['NOT_STARTED', 'DEPLOYED'], ['AWAITING_APPROVAL', 'DEPLOYED'], ['NOT_STARTED', 'VALIDATED'], ['DEPLOYED', 'APPROVED'],
    ['DEPLOYED', 'AWAITING_APPROVAL'], ['VALIDATED', 'DEPLOYED'], ['APPROVED', 'VALIDATED']];
  for (const [a, b] of bad) assert.match(state.releaseTransitionError(a, b), /Illegal release transition/, `${a} -> ${b}`);
  assert.match(state.releaseTransitionError('APPROVED', 'BOGUS'), /Unknown release status/);
});

test('setReleaseStatus throws a rule error naming the allowed moves and leaves state unchanged', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  assert.throws(() => state.setReleaseStatus(dir, 'DEPLOYED'), (err) => /Illegal release transition NOT_STARTED -> DEPLOYED \(allowed from NOT_STARTED: PREPARED, AWAITING_APPROVAL\)/.test(err.message) && err.constructor.name === 'RuleError');
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'engineering', '.ai-eos', 'state.json'), 'utf8'));
  assert.equal(s.release.status, 'NOT_STARTED');
  state.setReleaseStatus(dir, 'AWAITING_APPROVAL', { version: '1.0.0' });
  assert.equal(state.loadState(dir).release.status, 'AWAITING_APPROVAL');
});

test('`release mark-deployed` without an approved release is refused', () => {
  const dir = tempProject('node-web');
  dirs.push(dir);
  const r = aieos(dir, ['release', 'mark-deployed']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cannot record a deployment/);
});
