// /ai-eos:decide waive <category> <reason>: the developer's typed waiver of a check category.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { aieos, cleanup, hook, tempDir, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const typed = (cwd, args, command = 'ai-eos:decide') => hook('prompt-expansion', { cwd, hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: command, command_args: args, session_id: 'sess-w' });
const project = () => { const d = tempProject('node-web'); dirs.push(d); return d; };
const evidence = (dir) => {
  const d = path.join(dir, 'engineering/.ai-eos/evidence');
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => /^EV-.*\.json$/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))) : [];
};

test('a valid waiver records human-waiver evidence carrying the approver and session', () => {
  const dir = project();
  const r = typed(dir, 'waive Security  no network surface in this change');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.json.systemMessage, /^✅ security waived by .+: no network surface in this change\.$/);
  const rec = evidence(dir).find((e) => e.category === 'security');
  assert.ok(rec, 'evidence written');
  assert.equal(rec.verdict, 'NOT APPLICABLE');
  assert.equal(rec.recorded_by, 'aieos human waiver');
  assert.equal(rec.waived_by.source, 'UserPromptExpansion');
  assert.equal(rec.waived_by.session_id, 'sess-w');
  assert.ok(rec.waived_by.approver);
  assert.equal(rec.reason, 'no network surface in this change');
});

test('an unknown category is refused with the usage line and records nothing', () => {
  const dir = project();
  const r = typed(dir, 'waive vibes because I said so');
  assert.match(r.json.systemMessage, /⚠️ Usage: \/ai-eos:decide waive build\|lint\|[\w|]+ <reason \(at least 5 characters\)>/);
  assert.equal(evidence(dir).length, 0);
  assert.match(typed(dir, 'waive').json.systemMessage, /Usage/);
});

test('a reason shorter than 5 characters is refused', () => {
  const dir = project();
  assert.match(typed(dir, 'waive security no').json.systemMessage, /Usage.*at least 5 characters/);
  assert.match(typed(dir, 'waive security').json.systemMessage, /Usage/);
  assert.equal(evidence(dir).length, 0);
});

test('without a workspace nothing is recorded', () => {
  const dir = tempDir();
  dirs.push(dir);
  assert.match(typed(dir, 'waive security a long enough reason').json.systemMessage, /no workspace/);
});

test('the usage line lists waive, and no CLI command or other typed command can waive', () => {
  const dir = project();
  assert.match(typed(dir, 'bogus').json.systemMessage, /waive <category> <reason>/);
  assert.equal(typed(dir, 'waive security a long enough reason', 'ai-eos:verify').stdout.trim(), '');
  assert.equal(evidence(dir).length, 0);
  const cli = aieos(dir, ['check', 'record', 'CHK-WAIVER-SECURITY', 'NOT APPLICABLE', '--reason', 'a long enough reason', '--category', 'security']);
  assert.notEqual(cli.code, 0, 'a mandatory category cannot be waived from the CLI');
});
