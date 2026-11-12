// Failure signatures: which tests and files a failing check run named, plus a hash that stays the same when the same
// failures are reported again. Parsers cover node:test (and TAP), jest and vitest, pytest, go, cargo and dotnet; any
// other output falls back to its last 30 non-empty lines. Durations, timestamps, hex addresses and temp paths are
// normalised before anything is parsed or hashed, so a re-run with different timings hashes the same.
import { sha256Text } from './io.mjs';

export const EXCERPT_LINES = 30;

// eslint-disable-next-line no-control-regex -- ESC starts a terminal colour sequence
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * Strip terminal colour codes and replace the values that change between runs (timestamps, durations, addresses,
 * temp paths) with fixed tokens. The result is what the parsers and the hash see.
 * @param {string} text raw check output
 * @returns {string} normalised output, LF line endings
 */
export function normalizeOutput(text) {
  return String(text ?? '')
    .replace(ANSI, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<timestamp>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<time>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|µs|us|ns|secs?|seconds?|s)\b/g, '<duration>')
    .replace(/\b0x[0-9a-fA-F]+\b/g, '<addr>')
    .replace(/\b[0-9a-fA-F]{16,}\b/g, '<hex>')
    .replace(/(?:[A-Za-z]:)?[\\/](?:private[\\/])?(?:var[\\/]folders|tmp|temp|Temp)[\\/][^\s'"`)\]:,]+/g, '<tmp>');
}

/** A test name without its trailing duration, as the runners print it, with spaces collapsed. */
export function cleanTestName(name) {
  return String(name)
    .replace(/\s*\(<duration>\)\s*$/, '')
    .replace(/\s*\[<duration>\]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const normPath = (p) => String(p).trim().replace(/\\/g, '/').replace(/^\.\//, '');

// Each parser takes the normalised lines and returns the failing test names, the files involved and the matched lines,
// or null when the output is not from its runner.

function parseGo(lines) {
  const tests = [];
  const files = [];
  const excerpt = [];
  for (const l of lines) {
    let m = /^\s*--- FAIL: (\S+)/.exec(l);
    if (m) { tests.push(m[1]); excerpt.push(l); continue; }
    m = /^FAIL\t(\S+)/.exec(l);
    if (m) { files.push(m[1]); excerpt.push(l); }
  }
  return tests.length || files.length ? { tests, files, excerpt } : null;
}

function parseCargo(lines) {
  const tests = [];
  const files = [];
  const excerpt = [];
  for (const l of lines) {
    let m = /^test (\S+) \.\.\. FAILED$/.exec(l);
    if (m) { tests.push(m[1]); excerpt.push(l); continue; }
    m = /panicked at ([^\s:]+):\d+:\d+/.exec(l);
    if (m) { files.push(normPath(m[1])); excerpt.push(l); }
  }
  return tests.length ? { tests, files, excerpt } : null;
}

function parsePytest(lines) {
  const tests = [];
  const files = [];
  const excerpt = [];
  for (const l of lines) {
    const m = /^FAILED (\S+)/.exec(l);
    if (!m) continue;
    tests.push(m[1]);
    files.push(normPath(m[1].split('::')[0]));
    excerpt.push(l);
  }
  return tests.length ? { tests, files, excerpt } : null;
}

function parseDotnet(lines) {
  const tests = [];
  const files = [];
  const excerpt = [];
  for (const l of lines) {
    let m = /^\s*Failed (?!!)(\S+?)(?:\s+\[[^\]]*\])?\s*$/.exec(l);
    if (m) { tests.push(m[1]); excerpt.push(l); continue; }
    m = / in (\S+\.(?:cs|fs|vb)):line \d+/.exec(l);
    if (m) { files.push(normPath(m[1])); excerpt.push(l); }
  }
  return tests.length ? { tests, files, excerpt } : null;
}

function parseJest(lines) {
  const bullets = [];
  const vitest = [];
  const crosses = [];
  const files = [];
  const excerpt = [];
  for (const l of lines) {
    let m = /^\s*●\s+(.+?)\s*$/.exec(l);
    if (m && !/^Console$/.test(m[1])) { bullets.push(m[1]); excerpt.push(l); continue; }
    m = /^\s*FAIL\s+(\S+) > (.+?)\s*$/.exec(l);
    if (m) { files.push(normPath(m[1])); vitest.push(m[2]); excerpt.push(l); continue; }
    m = /^\s*FAIL\s+(\S+)\s*$/.exec(l);
    if (m) { files.push(normPath(m[1])); excerpt.push(l); continue; }
    m = /^\s*(?:✕|×)\s+(.+?)\s*$/.exec(l);
    if (m) { crosses.push(m[1]); excerpt.push(l); }
  }
  // jest's "●" headers carry the suite; vitest's FAIL lines do too; "✕" lines carry the bare test name only.
  const tests = bullets.length ? bullets : vitest.length ? vitest : crosses;
  return tests.length || files.length ? { tests, files, excerpt } : null;
}

function parseNodeTest(lines) {
  const tests = [];
  const files = [];
  const excerpt = [];
  for (const l of lines) {
    let m = /^\s*not ok \d+ - (.+?)(?:\s+#.*)?\s*$/.exec(l);
    if (m) { tests.push(m[1]); excerpt.push(l); continue; }
    m = /^\s*✖\s+(.+?)\s*$/.exec(l);
    if (m && !/^failing tests:?$/i.test(m[1])) { tests.push(m[1]); excerpt.push(l); continue; }
    m = /^\s*test at (\S+?):\d+:\d+\s*$/.exec(l);
    if (m) { files.push(normPath(m[1])); excerpt.push(l); }
  }
  return tests.length || files.length ? { tests, files, excerpt } : null;
}

const PARSERS = {
  go: parseGo,
  cargo: parseCargo,
  pytest: parsePytest,
  dotnet: parseDotnet,
  jest: parseJest,
  node: parseNodeTest,
};

// Which runner a command names: its parser is tried first, so an ambiguous output is read the way its command runs.
const COMMAND_HINTS = [
  [/\bgo\s+test\b/, 'go'],
  [/\bcargo\s+test\b/, 'cargo'],
  [/\bpytest\b|\bpython\S*\s+-m\s+pytest\b/, 'pytest'],
  [/\bdotnet\s+test\b/, 'dotnet'],
  [/\bjest\b|\bvitest\b/, 'jest'],
  [/\bnode\b.*--test\b|\bnode:test\b/, 'node'],
];

function parserOrder(command) {
  const names = Object.keys(PARSERS);
  const hint = COMMAND_HINTS.find(([re]) => re.test(String(command ?? '')));
  return hint ? [hint[1], ...names.filter((n) => n !== hint[1])] : names;
}

/**
 * The signature of a failing run: { runner, tests[], files[], excerpt[], hash }. tests and files are sorted and unique;
 * hash covers the runner and those names (or, when no name could be parsed, the excerpt), so it is stable across runs.
 * @param {string} output combined stdout and stderr of the run
 * @param {{ command?: string }} [opts] the command that ran; only used to choose the parser order
 */
export function failureSignature(output, { command } = {}) {
  const lines = normalizeOutput(output).split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  let runner = 'generic';
  let parsed = null;
  for (const name of parserOrder(command)) {
    const found = PARSERS[name](lines);
    if (found) { runner = name; parsed = found; break; }
  }
  let tests;
  let files;
  let excerpt;
  if (parsed) {
    tests = [...new Set(parsed.tests.map(cleanTestName).filter(Boolean))].sort();
    files = [...new Set(parsed.files.filter(Boolean))].sort();
    excerpt = parsed.excerpt.slice(-EXCERPT_LINES);
  } else {
    tests = [];
    files = [];
    excerpt = lines.slice(-EXCERPT_LINES);
  }
  const hash = tests.length || files.length
    ? sha256Text(JSON.stringify({ runner, tests, files }))
    : sha256Text(excerpt.join('\n'));
  return { runner, tests, files, excerpt, hash };
}
