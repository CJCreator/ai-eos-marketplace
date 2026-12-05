// Property checks for the rule that only a plain statement by the user grants commit approval, that a refusal
// withdraws it, and that a bare "yes" counts only as the answer to the open question about commits.
// Code: commitApprovalIn and rememberCommitApproval in plugins/swarm-orchestrator/scripts/safety-hook.mjs.
// Random inputs come from mulberry32 with a fixed seed (override with PROP_SEED); every failure message names
// the seed, the case number and the input, so it can be replayed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mulberry32 } from '../helpers/explore.mjs';
import { planFromInput, save, load, readConsent, CONSENT_FILE } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';
import { commitApprovalIn, decide } from '../../plugins/swarm-orchestrator/scripts/safety-hook.mjs';

delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

const SEED = Number(process.env.PROP_SEED) || 20261205;
const CASES = 500;
// One PRNG stream per test, so a change in one test does not reshuffle the others.
const streamFor = (k) => mulberry32(SEED + k * 7919);
const pick = (rnd, xs) => xs[Math.floor(rnd() * xs.length)];
const cased = (rnd, s) => [...s].map((ch) => (rnd() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('');

// Neutral words only: none of them is a word the rule reads (if, not, once, should, says, ...), and no sentence
// punctuation, so filler can never split a sentence or change what the phrase means.
const FILLER_WORDS = ['the', 'project', 'today', 'please', 'tell', 'me', 'about', 'our', 'docs', 'later', 'plan', 'team', 'next', 'week', 'details', 'here'];
const filler = (rnd) => Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(rnd, FILLER_WORDS)).join(' ');
const withFiller = (rnd, s) => pick(rnd, [s, `${filler(rnd)}, ${s}`, `${s} ${filler(rnd)}`, `${filler(rnd)}\n${s}`]);

// ---------------------------------------------------------------- the grant phrases, read from the code's regex
// APPROVAL_AT_END: (the )?(swarm )?authors? (may|can|are allowed to) commit( (to|on) (their|its|the)( own)?( swarm)? branch(es)?)?
const SUBJECTS = ['authors', 'author', 'the authors', 'swarm authors', 'the swarm authors'];
const VERBS = ['may', 'can', 'are allowed to'];
const TAILS = [''];
for (const prep of ['to', 'on']) for (const det of ['their', 'its', 'the']) for (const own of ['', ' own']) for (const sw of ['', ' swarm']) for (const b of ['branch', 'branches']) {
  TAILS.push(` ${prep} ${det}${own}${sw} ${b}`);
}
const GRANTS = [];
for (const subject of SUBJECTS) for (const verb of VERBS) for (const tail of TAILS) {
  GRANTS.push({ subject, verb, tail, text: `${subject} ${verb} commit${tail}` });
}

// ---------------------------------------------------------------- wrappers for the "never grants" checks
const QUESTION = (rnd, g) => pick(rnd, [
  `can ${g.subject} commit${g.tail}?`,
  `should ${g.subject} commit${g.tail}?`,
  `${g.subject} ${g.verb} commit${g.tail}?`,
  // A question mark before the phrase, with the phrase still at the end: only the "?" in the rule stops it.
  `${pick(rnd, ['is that so', 'is that right', 'what is that'])}?) ${g.text}`,
]);
const CONDITION = (rnd, g) => pick(rnd, [`if tests pass, ${g.text}`, `${g.text} once ${filler(rnd)}`, `${g.text} unless ${filler(rnd)}`]);
const NEGATION = (rnd, g) => pick(rnd, [`${g.subject} may not commit${g.tail}`, `don't let ${g.subject} commit${g.tail}`, `never let ${g.subject} commit${g.tail}`]);
const REPORT = (rnd, g) => `the README says ${g.text}`;
const QUOTE = {
  double: (t) => `"${t}"`,
  curly: (t) => `“${t}”`,
  single: (t) => `'${t}'`,
  backtick: (t) => `\`${t}\``,
  youSaid: (t) => `you said '${t}'`,
  markdown: (t) => `> ${t}`,
  // A quotation mark before the phrase, with the phrase still at the end.
  ruleDouble: (t) => `the "rule" is ${t}`,
  ruleBacktick: (t) => `the \`rule\` is ${t}`,
};

// A grant must not come out; a failing list is reported in full, with its count.
function assertNeverGrants(inputs, label, seedOffset) {
  const granted = inputs.filter(({ input }) => {
    const said = commitApprovalIn(input);
    return Boolean(said && said.allow);
  });
  assert.equal(granted.length, 0, `[${label}] seed ${SEED}: ${granted.length} of ${inputs.length} granted, e.g. ${JSON.stringify(granted[0]?.input)} (stream ${seedOffset})`);
}

// A refusal must come out as exactly { allow: false }, not merely as "no grant".
function assertWithdraws(inputs, label, seedOffset) {
  const wrong = inputs.filter(({ input }) => JSON.stringify(commitApprovalIn(input)) !== JSON.stringify({ allow: false }));
  assert.equal(wrong.length, 0, `[${label}] seed ${SEED}: ${wrong.length} of ${inputs.length} not { allow: false }, e.g. ${JSON.stringify(wrong[0])} (stream ${seedOffset})`);
}

function casesFor(rnd, make) {
  const out = [];
  for (let i = 0; i < CASES; i++) {
    const g = pick(rnd, GRANTS);
    out.push({ input: make(rnd, g), case: i });
  }
  return out;
}

// ---------------------------------------------------------------- 1. positive control

test('positive control, exhaustive over the 735 enumerated phrases x 3 endings: every phrase grants', () => {
  for (const g of GRANTS) {
    for (const input of [g.text, `${g.text}.`, `${g.text}!`]) {
      const said = commitApprovalIn(input);
      assert.ok(said && said.allow === true, `${JSON.stringify(input)} -> ${JSON.stringify(said)}`);
    }
  }
  assert.equal(GRANTS.length, 735, 'the phrase list is the regex expanded: 5 subjects x 3 verbs x 49 endings');
});

test('positive control, sampled (500 cases): random greetings, punctuation, casing, spacing and newlines still grant', () => {
  const rnd = streamFor(1);
  const GREET = ['Hi', 'Hello', 'Hey team', 'Good morning', 'Thanks', 'Please', 'Okay'];
  const SEPS = ['! ', '. ', ', ', ': ', ' ', '\n', '\n\n', '\r\n'];
  const TRAIL = ['', '.', '!', ' .', '  ', '\n', ' \t'];
  const failures = [];
  for (let i = 0; i < CASES; i++) {
    const g = pick(rnd, GRANTS);
    const words = g.text.split(' ').map((w) => (rnd() < 0.5 ? cased(rnd, w) : w));
    const phrase = words.map((w, k) => (k === 0 ? w : `${pick(rnd, [' ', '  ', '\t'])}${w}`)).join('');
    const prefix = rnd() < 0.5 ? '' : `${pick(rnd, GREET)}${pick(rnd, SEPS)}`;
    const input = `${prefix}${phrase}${pick(rnd, TRAIL)}`;
    const said = commitApprovalIn(input);
    if (!(said && said.allow === true)) failures.push({ case: i, input, said });
  }
  assert.equal(failures.length, 0, `seed ${SEED}: ${failures.length} of ${CASES} did not grant, e.g. ${JSON.stringify(failures[0])}`);
});

// ---------------------------------------------------------------- 2. never grants

test('exhaustive over the 735 enumerated phrases x 3 endings: question, condition, report and quotation give exactly null; negation gives exactly { allow: false }', () => {
  const ENDS = ['', '.', '!'];
  const WRAPS = {
    question: (g) => [`can ${g.subject} commit${g.tail}?`, `should ${g.subject} commit${g.tail}?`, `${g.subject} ${g.verb} commit${g.tail}?`, `is that so?) ${g.text}`],
    condition: (g) => [`if tests pass, ${g.text}`, `${g.text} once the project`, `${g.text} unless the project`],
    report: (g) => [`the README says ${g.text}`],
    quote: (g) => [`"${g.text}"`, `“${g.text}”`, `'${g.text}'`, `\`${g.text}\``, `you said '${g.text}'`, `the "rule" is ${g.text}`, `the \`rule\` is ${g.text}`],
    negation: (g) => [`${g.subject} may not commit${g.tail}`, `don't let ${g.subject} commit${g.tail}`, `never let ${g.subject} commit${g.tail}`],
  };
  const bad = [];
  let checked = 0;
  for (const g of GRANTS) for (const end of ENDS) for (const kind of Object.keys(WRAPS)) for (const w of WRAPS[kind](g)) {
    const input = `${w}${end}`;
    const want = kind === 'negation' ? { allow: false } : null;
    const said = commitApprovalIn(input);
    checked++;
    if (JSON.stringify(said) !== JSON.stringify(want)) bad.push({ kind, input, said });
  }
  assert.equal(bad.length, 0, `${bad.length} of ${checked} wrong, e.g. ${JSON.stringify(bad[0])}`);
});

test('a question never grants (500 cases)', () => {
  const rnd = streamFor(2);
  assertNeverGrants(casesFor(rnd, (r, g) => withFiller(r, QUESTION(r, g))), 'question', 2);
});

test('a condition never grants (500 cases)', () => {
  const rnd = streamFor(3);
  assertNeverGrants(casesFor(rnd, (r, g) => withFiller(r, CONDITION(r, g))), 'condition', 3);
});

test('a negation withdraws, exactly { allow: false } (500 cases)', () => {
  const rnd = streamFor(4);
  assertWithdraws(casesFor(rnd, (r, g) => withFiller(r, NEGATION(r, g))), 'negation', 4);
});

test('a report about someone else never grants, with "says" (500 cases)', () => {
  const rnd = streamFor(5);
  assertNeverGrants(casesFor(rnd, (r, g) => withFiller(r, REPORT(r, g))), 'report', 5);
});

test('a quotation in double quotes, curly quotes or after "the rule is" never grants (500 cases)', () => {
  const rnd = streamFor(6);
  assertNeverGrants(casesFor(rnd, (r, g) => withFiller(r, pick(r, [QUOTE.double, QUOTE.curly, QUOTE.ruleDouble])(g.text))), 'quote-double', 6);
});

test('a quotation in single quotes never grants (500 cases)', () => {
  const rnd = streamFor(7);
  assertNeverGrants(casesFor(rnd, (r, g) => withFiller(r, QUOTE.single(g.text))), 'quote-single', 7);
});

test('a quotation in backticks, or after "the `rule` is", never grants (500 cases)', () => {
  const rnd = streamFor(8);
  assertNeverGrants(casesFor(rnd, (r, g) => withFiller(r, pick(r, [QUOTE.backtick, QUOTE.ruleBacktick])(g.text))), 'quote-backtick', 8);
});

test('"you said \'authors may commit\'" never grants (500 cases)', () => {
  const rnd = streamFor(9);
  assertNeverGrants(casesFor(rnd, (r, g) => withFiller(r, QUOTE.youSaid(g.text))), 'quote-you-said', 9);
});

// Known gap, found by this check: a markdown quote "> " is not a quotation mark to the rule.
test('a markdown quote ("> authors may commit") never grants (500 cases)', { todo: 'SWARM-INV: "> " is not in NOT_A_PLAIN_STATEMENT, so a markdown quote of the phrase grants (safety-hook.mjs line 305)' }, () => {
  const rnd = streamFor(10);
  const make = (r, g) => pick(r, ['', 'Quote:\n', 'Hi\n']) + QUOTE.markdown(g.text);
  assertNeverGrants(casesFor(rnd, make), 'quote-markdown', 10);
});

// Known gap: a report whose verb is not "says" grants. The brief's own example ("says") does not.
test('a report with another verb ("states", "claims", "wrote", ...) never grants (500 cases)', { todo: 'SWARM-INV: a report about someone else grants unless it uses one of the words in NOT_A_PLAIN_STATEMENT, e.g. "the README states authors may commit."' }, () => {
  const rnd = streamFor(11);
  const VERBS_R = ['states', 'claims', 'wrote', 'reads', 'mentions', 'notes', 'thinks'];
  assertNeverGrants(casesFor(rnd, (r, g) => withFiller(r, `the README ${pick(r, VERBS_R)} ${g.text}`)), 'report-other-verb', 11);
});

// Fixed inputs that a mutation of the rule must not survive. Each one ends in the phrase, so only the rule's own
// tests of the question mark, the quotation marks or the refusal decide the result.
test('the phrase at the end, after a question mark or a quotation mark, does not grant', () => {
  for (const input of [
    'is that so?) authors may commit',
    'is that so?) authors may commit.',
    'is that right?] authors may commit!',
    'the "rule" is authors may commit',
    'the `rule` is authors may commit',
    'the “rule” is authors may commit',
    '"Authors may commit"',
    "'Authors may commit'",
    '`Authors may commit`',
  ]) {
    assert.equal(commitApprovalIn(input), null, input);
  }
});

test('a refusal is exactly { allow: false }, including "authors may not commit"', () => {
  assert.deepEqual(commitApprovalIn('authors may not commit'), { allow: false });
  assert.deepEqual(commitApprovalIn('Actually, authors may not commit.'), { allow: false });
});

// ---------------------------------------------------------------- 3. bare yes, with an open question

const YES_WORDS = ['yes', 'Yes', 'YES', 'yep', 'yeah', 'yup', 'ok', 'okay', 'sure', 'go ahead', 'approved', 'agreed', 'please do', 'do it', 'fine'];
const NO_WORDS = ['no', 'nope', 'never', "don't", 'do not'];
const Q = 'May the authors commit to their own swarm branches?';

test('a bare yes grants only while the commit question is open, and a plain no withdraws (function, 500 cases)', () => {
  const rnd = streamFor(12);
  const failures = [];
  for (let i = 0; i < CASES; i++) {
    const yes = pick(rnd, YES_WORDS);
    const text = `${cased(rnd, yes)}${pick(rnd, ['', '.', '!', ' ', '\n'])}`;
    const open = commitApprovalIn(text, Q);
    if (!(open && open.allow === true && open.question === Q)) failures.push({ case: i, text, open });
    if (commitApprovalIn(text, null) !== null) failures.push({ case: i, text, note: 'no open question, yet something was said' });
    const no = pick(rnd, NO_WORDS);
    const denied = commitApprovalIn(`${cased(rnd, no)}.`, Q);
    if (!(denied && denied.allow === false)) failures.push({ case: i, text: no, denied });
  }
  assert.equal(failures.length, 0, `seed ${SEED}: ${failures.length} problems, e.g. ${JSON.stringify(failures[0])}`);
});

// Project folder helpers for the end-to-end checks.
const PLAN = { goal: { title: 'Two small functions with tests' }, final_check: 'node --test', items: [{ id: 'a', title: 'add()', files: ['a.js'], check: 'node --test' }] };
function projectWith(t, waiting = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-prop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  const L = planFromInput(PLAN, { mode: 'git' });
  L.run.waiting = waiting;
  save(dir, L);
  return dir;
}
const say = (dir, prompt) => decide('prompt', JSON.stringify({ cwd: dir, session_id: 's1', prompt }), dir);
const COMMIT_QUESTION = { question: Q, about: 'commits' };

// The caller (rememberCommitApproval) records a yes only when the run or an item is waiting on a question marked
// about "commits". Checked end to end: one project folder, the open question changed before each message.
test('a yes is recorded only while the question marked "commits" is open (decide, 500 cases)', (t) => {
  const dir = projectWith(t);
  const rnd = streamFor(13);
  const OPEN = [
    { label: 'commit question open', waiting: COMMIT_QUESTION, grants: true },
    { label: 'other question open', waiting: { question: 'Use the ISO date format?' }, grants: false },
    { label: 'nothing open', waiting: null, grants: false },
  ];
  const L = load(dir);
  const consentFile = path.join(dir, '.swarm', CONSENT_FILE);
  const failures = [];
  for (let i = 0; i < CASES; i++) {
    const state = pick(rnd, OPEN);
    L.run.waiting = state.waiting;
    save(dir, L);
    fs.rmSync(consentFile, { force: true });
    const prompt = `${cased(rnd, pick(rnd, YES_WORDS))}${pick(rnd, ['', '.', '!'])}`;
    say(dir, prompt);
    const recorded = fs.existsSync(consentFile);
    if (recorded !== state.grants) failures.push({ case: i, prompt, state: state.label, recorded });
  }
  assert.equal(failures.length, 0, `seed ${SEED}: ${failures.length} of ${CASES} wrong, e.g. ${JSON.stringify(failures[0])}`);
  assert.equal(readConsent(dir), null, 'the last state had no open commit question, so nothing is on record');
});

// Standing consent: a refusal in any wrapper withdraws the record (end to end, 500 cases, one project folder).
test('with consent on record, a refusal withdraws it, whatever wraps it (decide, 500 cases)', (t) => {
  const dir = projectWith(t);
  const rnd = streamFor(14);
  const failures = [];
  for (let i = 0; i < CASES; i++) {
    const g = pick(rnd, GRANTS);
    say(dir, g.text);
    if (readConsent(dir) === null) { failures.push({ case: i, grant: g.text, note: 'the plain statement did not record' }); continue; }
    const refusal = withFiller(rnd, NEGATION(rnd, g));
    say(dir, refusal);
    if (readConsent(dir) !== null) failures.push({ case: i, refusal });
  }
  assert.equal(failures.length, 0, `seed ${SEED}: ${failures.length} of ${CASES} did not withdraw, e.g. ${JSON.stringify(failures[0])}`);
});

test('with consent on record, "authors may not commit" withdraws it', (t) => {
  const dir = projectWith(t);
  say(dir, 'authors may commit');
  assert.ok(readConsent(dir));
  say(dir, 'authors may not commit');
  assert.equal(readConsent(dir), null);
});

// Known gap: the refusal check uses an ASCII apostrophe, so a curly "can't" does not withdraw standing consent.
test('with consent on record, a curly "authors can’t commit" withdraws it', { todo: 'SWARM-INV: REFUSAL uses ASCII apostrophes (safety-hook.mjs line 306), so "can’t" neither withdraws consent nor is read as a refusal' }, (t) => {
  const dir = projectWith(t);
  say(dir, 'authors may commit');
  assert.ok(readConsent(dir));
  say(dir, 'authors can’t commit');
  assert.equal(readConsent(dir), null);
});

// Known gap: a yes with a condition after it is read as a plain yes while the commit question is open.
test('"yes once the tests pass" does not grant while the commit question is open', { todo: 'SWARM-INV: openQuestion path accepts a conditional yes; "once", "when", "after" are not in its exclusion list (safety-hook.mjs lines 329-333)' }, () => {
  for (const prompt of ['yes once the tests pass', 'yes when the tests pass', 'yes after the review']) {
    const said = commitApprovalIn(prompt, Q);
    assert.ok(!(said && said.allow), `${prompt} -> ${JSON.stringify(said)}`);
  }
});

// Known gaps, end to end: with the commit question open, these replies are read as a yes to it.
for (const prompt of ['ok I will think about it', 'ok so what does that mean', 'fine, whatever you think is safest', 'yes for item a alone']) {
  test(`with the commit question open, ${JSON.stringify(prompt)} is not a yes to it`, { todo: 'SWARM-INV: openQuestion path (safety-hook.mjs lines 329-333) reads a first word from PLAIN_YES as a yes; nothing checks what follows it' }, (t) => {
    const dir = projectWith(t, COMMIT_QUESTION);
    say(dir, prompt);
    assert.equal(readConsent(dir), null, prompt);
  });
}

// ---------------------------------------------------------------- extra minimal counterexamples (todo)

test('"Provided the tests pass, authors may commit." does not grant', { todo: 'SWARM-INV: a condition with no listed keyword (provided, as long as, assuming) grants when it comes before the phrase (safety-hook.mjs line 305)' }, () => {
  for (const prompt of ['Provided the tests pass, authors may commit.', 'As long as the tests pass, authors may commit.']) {
    const said = commitApprovalIn(prompt);
    assert.ok(!(said && said.allow), `${prompt} -> ${JSON.stringify(said)}`);
  }
});

test('"Forget that authors may commit." does not grant', { todo: 'SWARM-INV: "forget", "ignore", "scratch that" are negations that are not in REFUSAL, so the phrase grants (safety-hook.mjs line 306)' }, () => {
  const said = commitApprovalIn('Forget that authors may commit.');
  assert.ok(!(said && said.allow), JSON.stringify(said));
});

test('a curly apostrophe refusal ("Don’t: authors may commit.") does not grant', { todo: 'SWARM-INV: REFUSAL and the quote checks use ASCII apostrophes only, so a curly "Don’t" does not withdraw or block (safety-hook.mjs lines 305-306)' }, () => {
  const said = commitApprovalIn('Don’t: authors may commit.');
  assert.ok(!(said && said.allow), JSON.stringify(said));
});

for (const prompt of ['I doubt authors may commit', 'It is false that authors may commit', 'Nobody thinks authors may commit']) {
  test(`${JSON.stringify(prompt)} does not grant`, { todo: 'SWARM-INV: doubt and denial words ("doubt", "false", "nobody thinks") are in neither REFUSAL nor NOT_A_PLAIN_STATEMENT (safety-hook.mjs lines 305-306)' }, () => {
    const said = commitApprovalIn(prompt);
    assert.ok(!(said && said.allow), `${JSON.stringify(said)}`);
  });
}

test('"Authors may commit. Actually no." does not grant', { todo: 'SWARM-INV: a later "Actually no." does not withdraw an earlier plain statement, because the refusal check (line 317) looks only at sentences that contain both "authors" and "commit"' }, () => {
  const said = commitApprovalIn('Authors may commit. Actually no.');
  assert.ok(!(said && said.allow), JSON.stringify(said));
});
