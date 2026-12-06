// P06 (491f0f2): a short flag is found only in a real short-option cluster, never in a `--long` word, in the value of
// a value-taking option (-m, -F, -C, -c, -S: attached or the next word) or after `--` (lib/policy/args.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasShortFlag } from '../../plugins/ai-eos/scripts/lib/policy/args.mjs';
import { array, bool, forAll, oneOf, pick, record, string } from '../helpers/prop.mjs';

const VALUE = [...'mFCcS'];
const LETTERS = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'];
const PLAIN = [...LETTERS, ...'0123456789'].filter((c) => !VALUE.includes(c));
const WORD_CHARS = [...LETTERS, ...'0123456789-=./ _'];

// One generated word group: a --long word, a short cluster (with its option value), or a positional word.
const group = oneOf(
  // --long or --long=value: never an option cluster
  record({ kind: pick(['long']), name: string({ chars: LETTERS, minLength: 1, maxLength: 6 }), value: oneOf(pick([null]), string({ chars: WORD_CHARS, maxLength: 6 })) }),
  // -abc[V[value]] [value word]
  record({
    kind: pick(['cluster']),
    plain: string({ chars: PLAIN, maxLength: 4 }),
    valueOpt: oneOf(pick([null]), pick(VALUE)),
    attached: string({ chars: WORD_CHARS, maxLength: 5 }),
    next: string({ chars: WORD_CHARS, minLength: 1, maxLength: 6 }),
  }),
  // a positional word
  record({ kind: pick(['word']), text: string({ chars: [...LETTERS, ...'./_0123456789'], minLength: 1, maxLength: 6 }) }),
);

/** The argv words of the groups, the `--` tail, and the letters found in genuine clusters before `--`. */
function build({ groups, endOfOptions, tail }) {
  const words = [];
  const real = new Set();
  for (const g of groups) {
    if (g.kind === 'long') words.push(`--${g.name}${g.value === null ? '' : `=${g.value}`}`);
    else if (g.kind === 'word') words.push(g.text);
    else {
      if (!g.plain && !g.valueOpt) continue; // a bare "-" is no cluster
      for (const c of g.plain) real.add(c);
      if (g.valueOpt) {
        real.add(g.valueOpt);
        if (g.attached) words.push(`-${g.plain}${g.valueOpt}${g.attached}`);
        else words.push(`-${g.plain}${g.valueOpt}`, g.next); // the next word is the option's value
      } else words.push(`-${g.plain}`);
    }
  }
  if (endOfOptions) words.push('--', ...tail.map((t) => `-${t}`));
  return { words, real };
}

const input = record({
  groups: array(group, { maxLength: 6 }),
  endOfOptions: bool(),
  tail: array(string({ chars: LETTERS, minLength: 1, maxLength: 4 }), { maxLength: 3 }),
  letter: pick(LETTERS),
});

test('P06 hasShortFlag(args, x) is true exactly when a short cluster before `--` holds x before (or as) its value option', () => {
  forAll(input, (v) => {
    const { words, real } = build(v);
    assert.equal(hasShortFlag(words, v.letter), real.has(v.letter), `${JSON.stringify(words)} letter ${v.letter}`);
  }, { runs: 400 });
});

test('P06 a letter that appears only in --long words, option values or after `--` is never found', () => {
  forAll(input, (v) => {
    const { words, real } = build(v);
    // Pick a letter that occurs somewhere in the words but in no genuine cluster.
    const elsewhere = LETTERS.filter((c) => !real.has(c) && words.some((w) => w.includes(c)));
    for (const c of elsewhere) assert.equal(hasShortFlag(words, c), false, `${JSON.stringify(words)} letter ${c}`);
  }, { runs: 300 });
});
