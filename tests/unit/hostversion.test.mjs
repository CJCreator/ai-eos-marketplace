// Host version detection (transcript, binary, env), comparison with the minimum, and the SessionStart notice.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { belowMinimum, compareVersions, hostVersion, MIN_HOST_VERSION, parseVersion, versionFromBinary, versionFromTranscript } from '../../plugins/ai-eos/scripts/lib/hostversion.mjs';
import { cleanup, hook, readJson, tempDir, tempProject } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));
const dir = () => { const d = tempDir(); dirs.push(d); return d; };
const NO_ENV = { PATH: '', CLAUDE_CODE_EXECPATH: '', CLAUDE_CODE_VERSION: '' };

describe('parsing and comparison', () => {
  test('parseVersion reads the first x.y.z', () => {
    assert.deepEqual(parseVersion('2.1.322 (Claude Code)'), [2, 1, 322]);
    assert.deepEqual(parseVersion('v10.0.1-beta'), [10, 0, 1]);
    assert.equal(parseVersion('no version'), null);
    assert.equal(parseVersion(undefined), null);
  });
  test('compareVersions is numeric, not lexical', () => {
    assert.equal(compareVersions('2.1.9', '2.1.314'), -1);
    assert.equal(compareVersions('2.1.314', '2.1.314'), 0);
    assert.equal(compareVersions('2.10.0', '2.9.99'), 1);
    assert.equal(compareVersions('3.0.0', '2.99.999'), 1);
    assert.equal(compareVersions('x', '2.1.314'), null);
  });
  test('belowMinimum is true only for a known older version; the minimum is 2.1.314', () => {
    assert.equal(MIN_HOST_VERSION, '2.1.314');
    assert.equal(belowMinimum('2.1.313'), true);
    assert.equal(belowMinimum('2.1.314'), false);
    assert.equal(belowMinimum('2.2.0'), false);
    assert.equal(belowMinimum(null), false);
    assert.equal(belowMinimum('garbage'), false);
  });
});

describe('sources', () => {
  test('transcript: the version of a JSONL line', () => {
    const f = path.join(dir(), 't.jsonl');
    fs.writeFileSync(f, '{"type":"summary"}\n{"type":"user","version":"2.1.322","cwd":"/x"}\n');
    assert.equal(versionFromTranscript(f), '2.1.322');
    assert.deepEqual(hostVersion({ transcript_path: f }, { env: NO_ENV, probeBinary: false }), { version: '2.1.322', source: 'transcript' });
  });
  test('an empty, missing or version-less transcript is unknown', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'e.jsonl'), '');
    fs.writeFileSync(path.join(d, 'n.jsonl'), '{"type":"user"}\n');
    assert.equal(versionFromTranscript(path.join(d, 'e.jsonl')), null);
    assert.equal(versionFromTranscript(path.join(d, 'n.jsonl')), null);
    assert.equal(versionFromTranscript(path.join(d, 'missing.jsonl')), null);
    assert.equal(versionFromTranscript(undefined), null);
    assert.equal(hostVersion({}, { env: NO_ENV, probeBinary: false }), null);
  });
  test('binary: `<execpath> --version` output is parsed (a stub script stands in for claude)', { skip: process.platform === 'win32' }, () => {
    const d = dir();
    const stub = path.join(d, 'claude-stub');
    fs.writeFileSync(stub, '#!/bin/sh\necho "2.1.200 (Claude Code)"\n', { mode: 0o755 });
    assert.equal(versionFromBinary({ ...process.env, CLAUDE_CODE_EXECPATH: stub }), '2.1.200');
    assert.deepEqual(hostVersion({}, { env: { ...process.env, CLAUDE_CODE_EXECPATH: stub } }), { version: '2.1.200', source: 'binary' });
    const bad = path.join(d, 'claude-bad');
    fs.writeFileSync(bad, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    assert.equal(versionFromBinary({ ...process.env, CLAUDE_CODE_EXECPATH: bad }), null);
    assert.equal(versionFromBinary({ ...process.env, CLAUDE_CODE_EXECPATH: path.join(d, 'nope') }), null);
  });
  test('env is the last resort and the transcript wins over it', () => {
    assert.deepEqual(hostVersion({}, { env: { ...NO_ENV, CLAUDE_CODE_VERSION: '2.1.42' }, probeBinary: false }), { version: '2.1.42', source: 'env' });
    const f = path.join(dir(), 't.jsonl');
    fs.writeFileSync(f, '{"version":"2.1.322"}\n');
    assert.equal(hostVersion({ transcript_path: f }, { env: { ...NO_ENV, CLAUDE_CODE_VERSION: '2.1.42' }, probeBinary: false }).version, '2.1.322');
  });
});

describe('session-start hook', () => {
  const transcript = (d, version) => {
    const f = path.join(d, `t-${version}.jsonl`);
    fs.writeFileSync(f, `{"type":"user","version":"${version}"}\n`);
    return f;
  };
  const start = (cwd, extra) => hook('session-start', { cwd, hook_event_name: 'SessionStart', source: 'startup', session_id: 'sv-1', ...extra }, { env: NO_ENV });

  test('an old host gets a notice in a workspace, and session.json records the version', () => {
    const p = tempProject('node-web');
    dirs.push(p);
    const r = start(p, { transcript_path: transcript(p, '2.1.300') });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.json.systemMessage, /needs Claude Code 2\.1\.314 or newer, this is 2\.1\.300/);
    assert.match(r.json.hookSpecificOutput.additionalContext, /2\.1\.300/);
    assert.match(r.json.hookSpecificOutput.additionalContext, /AI-EOS workflow context/);
    assert.equal(readJson(p, 'engineering/.ai-eos/session.json').host_version, '2.1.300');
  });

  test('an old host gets the notice without a workspace too (git repo and plain directory)', () => {
    const git = tempProject('node-web', { init: false });
    dirs.push(git);
    const a = start(git, { transcript_path: transcript(git, '2.0.9') });
    assert.match(a.json.systemMessage, /this is 2\.0\.9/);
    assert.match(a.json.hookSpecificOutput.additionalContext, /\/ai-eos:setup/);
    const plain = dir();
    const b = start(plain, { transcript_path: transcript(plain, '2.1.1') });
    assert.match(b.json.systemMessage, /this is 2\.1\.1/);
  });

  test('a current or unknown host is silent about versions', () => {
    const p = tempProject('node-web');
    dirs.push(p);
    const ok = start(p, { transcript_path: transcript(p, '2.1.322') });
    assert.equal(ok.json.systemMessage, undefined);
    assert.equal(readJson(p, 'engineering/.ai-eos/session.json').host_version, '2.1.322');
    const q = tempProject('node-web');
    dirs.push(q);
    const unknown = start(q, { session_id: 'sv-2' });
    assert.equal(unknown.code, 0);
    assert.equal(unknown.json?.systemMessage, undefined);
    assert.equal(readJson(q, 'engineering/.ai-eos/session.json').host_version, null);
    const plain = dir();
    assert.equal(start(plain, {}).stdout, '');
  });
});

