// Mandatory categories with no check (2.1.2): `autopilot status` and `autopilot propose` name every mandatory
// category that no registered check covers and no developer waiver clears, so the developer decides it at approval
// time instead of an unattended run stopping at the completion gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { uncoveredMandatory } from '../../plugins/ai-eos/scripts/lib/gate.mjs';
import { recordHumanWaiver } from '../../plugins/ai-eos/scripts/lib/checks.mjs';
import { aieos, cleanup, tempProject } from '../helpers/env.mjs';

test('uncoveredMandatory lists categories without a check until the developer waives them', (t) => {
  const root = tempProject('node-web');
  t.after(() => cleanup(root));
  aieos(root, ['check', 'add', 'CHK-BUILD', '--name', 'build', '--command', 'node -e 0', '--category', 'build', '--mandatory']);
  aieos(root, ['check', 'add', 'CHK-UNIT', '--name', 'unit', '--command', 'node -e 0', '--category', 'unit', '--mandatory']);
  assert.deepEqual(uncoveredMandatory(root).map((u) => u.category), ['lint', 'typecheck']);
  assert.equal(uncoveredMandatory(root)[1].decide, '/ai-eos:decide waive typecheck <reason>');

  recordHumanWaiver(root, 'typecheck', 'plain JavaScript, no type checker', { approver: 'dev' });
  assert.deepEqual(uncoveredMandatory(root).map((u) => u.category), ['lint']);

  const status = aieos(root, ['autopilot', 'status', '--json']).json;
  assert.deepEqual(status.uncovered_mandatory.map((u) => u.category), ['lint']);
  assert.match(aieos(root, ['autopilot', 'status']).stdout, /\/ai-eos:decide waive lint <reason>/);
});

test('a non-mandatory check does not cover a mandatory category', (t) => {
  const root = tempProject('node-web');
  t.after(() => cleanup(root));
  aieos(root, ['check', 'add', 'CHK-LINT', '--name', 'lint', '--command', 'node -e 0', '--category', 'lint']);
  assert.ok(uncoveredMandatory(root).some((u) => u.category === 'lint'));
});
