// P30 (45b87d3): the release status only ever moves along the transition table (lib/state.mjs setReleaseStatus). Any
// sequence of requested statuses, legal or not, leaves the release in a status reachable through legal moves only, and
// an illegal request changes nothing.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setReleaseStatus } from '../../plugins/ai-eos/scripts/lib/state.mjs';
import { workspace } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { array, forAll, pick } from '../helpers/prop.mjs';
import { cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

// The documented table (docs: release flow). A test copy, so a change to the engine's table must be deliberate.
const TABLE = {
  NOT_STARTED: ['PREPARED', 'AWAITING_APPROVAL'],
  PREPARED: ['AWAITING_APPROVAL', 'APPROVED'],
  AWAITING_APPROVAL: ['AWAITING_APPROVAL', 'PREPARED', 'APPROVED'],
  APPROVED: ['AWAITING_APPROVAL', 'DEPLOYED'],
  DEPLOYED: ['VALIDATED'],
  VALIDATED: ['AWAITING_APPROVAL', 'PREPARED'],
};
const REQUESTS = [...Object.keys(TABLE), 'SHIPPED', 'approved', ''];

let dir;
let rel;
before(() => {
  dir = tempProject('node-web', { git: false });
  rel = workspace(dir).state.slice(workspace(dir).root.length + 1);
});
after(() => cleanup(dir));

test('P30 every release status change follows the transition table (60 sequences)', () => {
  forAll(array(pick(REQUESTS), { minLength: 1, maxLength: 8 }), (requests) => {
    const state = readJson(dir, rel);
    state.release = { ...state.release, status: 'NOT_STARTED' };
    write(dir, rel, state);
    let model = 'NOT_STARTED';
    for (const to of requests) {
      const legal = (TABLE[model] || []).includes(to);
      let threw = null;
      try { setReleaseStatus(dir, to); } catch (err) { threw = err; }
      if (legal) {
        assert.equal(threw, null, `${model} -> ${to} is in the table but was refused: ${threw?.message}`);
        model = to;
      } else {
        assert.ok(threw, `${model} -> ${to} is not in the table but was accepted`);
      }
      assert.equal(readJson(dir, rel).release.status, model, `after ${model} -> ${to}`);
    }
  }, { runs: 60 });
});
