// P28a (9566624): a PASS record is valid evidence only while it is untouched: written by `aieos check run`, with a tree
//   fingerprint, and (when its log is on disk) a log that still hashes to the recorded sha256 (lib/checks.mjs evidenceProblem).
// P28b (9566624): `check record` refuses NOT APPLICABLE for every category in mandatory_categories, whatever the check
//   id; only the developer's waiver can waive one.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { evidenceProblem, recordVerdict } from '../../plugins/ai-eos/scripts/lib/checks.mjs';
import { CATEGORIES } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { filter, forAll, pick, record, string, uniqueArray } from '../helpers/prop.mjs';
import { cleanup, readJson, tempProject, write } from '../helpers/env.mjs';

let dir;
let config;
before(() => {
  dir = tempProject('node-web', { git: false });
  config = readJson(dir, 'engineering/ai-eos.config.json');
});
after(() => cleanup(dir));

const sha = (text) => createHash('sha256').update(text).digest('hex');

describe('P28a tampered PASS evidence is never valid', () => {
  const input = record({
    log: string({ maxLength: 40 }),
    fingerprint: string({ chars: '0123456789abcdef', minLength: 8, maxLength: 64 }),
    tamper: pick(['none', 'recorded_by', 'fingerprint', 'log', 'logAppend', 'logRemoved', 'hashOnly']),
    recordedBy: pick(['aieos check record', 'aieos human waiver', 'manual', '', 'aieos check run ']),
    extra: filter(string({ minLength: 1, maxLength: 5 }), (s) => s.length > 0),
  });
  test('any tampering is reported; an untouched record is valid (400 runs)', () => {
    forAll(input, ({ log, fingerprint, tamper, recordedBy, extra }) => {
      const logRel = 'engineering/.ai-eos/evidence/logs/EV-prop.log';
      const logAbs = path.join(dir, logRel);
      fs.mkdirSync(path.dirname(logAbs), { recursive: true });
      fs.writeFileSync(logAbs, log);
      const e = { evidence_id: 'EV-prop', check_id: 'CHK-1', verdict: 'PASS', recorded_by: 'aieos check run', tree_fingerprint: fingerprint, log_path: logRel, log_sha256: sha(log) };
      if (tamper === 'recorded_by') e.recorded_by = recordedBy;
      if (tamper === 'fingerprint') e.tree_fingerprint = fingerprint.length % 2 ? null : '';
      if (tamper === 'log') fs.writeFileSync(logAbs, log === extra ? `${extra}!` : extra);
      if (tamper === 'logAppend') fs.appendFileSync(logAbs, extra);
      if (tamper === 'hashOnly') e.log_sha256 = sha(`${log}${extra}`);
      if (tamper === 'logRemoved') fs.rmSync(logAbs);
      const problem = evidenceProblem(dir, e);
      // A missing log is tolerated (logs are git-ignored); everything else is a problem.
      if (tamper === 'none' || tamper === 'logRemoved') assert.equal(problem, null, problem);
      else assert.ok(problem, `tampering "${tamper}" went unnoticed`);
    }, { runs: 400 });
  });
});

describe('P28b NOT APPLICABLE is refused for every mandatory category', () => {
  const input = record({
    mandatory: uniqueArray(pick(CATEGORIES), { minLength: 1, maxLength: 5 }),
    category: pick(CATEGORIES),
    checkId: pick(['CHK-ADHOC-1', 'CHK-NA', 'CHK-WAIVER-UNIT', 'CHK-XY']),
    reason: pick(['not relevant here', 'no tests in this repo', 'docs-only change']),
  });
  test('check record refuses it whenever the category is mandatory (80 runs)', () => {
    forAll(input, ({ mandatory, category, checkId, reason }) => {
      write(dir, 'engineering/ai-eos.config.json', { ...config, mandatory_categories: mandatory });
      try {
        let threw = null;
        try { recordVerdict(dir, checkId, 'NOT APPLICABLE', reason, { category }); } catch (err) { threw = err; }
        if (mandatory.includes(category)) assert.ok(threw, `NOT APPLICABLE for mandatory "${category}" was recorded`);
        else assert.equal(threw, null, threw?.message);
      } finally {
        write(dir, 'engineering/ai-eos.config.json', config);
      }
    }, { runs: 80 });
  });
});
