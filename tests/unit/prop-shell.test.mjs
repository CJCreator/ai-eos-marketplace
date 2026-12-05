// P12 (195d38f): a literal `NAME="value"` assignment is expanded for a later `$NAME` / `${NAME}` command word, so the
// guard judges the real command; a non-literal value ($, backticks, parentheses) never is (lib/shell.mjs parseCommand).
// The latest assignment of a name wins, and a value that is blank after trimming is not expanded.
// A backtick substitution after other text in the value (`A="a`y`"`) is the one non-literal form left out of the
// main property: today it IS expanded (see the todo test at the end).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCommand } from '../../plugins/ai-eos/scripts/lib/shell.mjs';
import { array, bool, forAll, oneOf, pick, record, string } from '../helpers/prop.mjs';

const NAMES = ['A', 'B', 'AIEOS', 'X_1', '_v'];
const literal = string({ chars: 'abz019 ./_-', maxLength: 14 });
const nonLiteral = oneOf(
  pick(['$(pwd)', '`pwd`', '$HOME/x', '${B}', 'a(b)', 'node $(which aieos)']),
  record({ pre: literal, mid: pick(['$', '$y', '$(y)', '(', ')']), post: string({ chars: 'abz', maxLength: 3 }) }),
);
const assignment = record({ name: pick(NAMES), value: oneOf(literal, literal, nonLiteral) });
const step = oneOf(
  record({ kind: pick(['assign']), assigns: array(assignment, { minLength: 1, maxLength: 2 }) }),
  record({ kind: pick(['run']), name: pick(NAMES), braces: bool(), args: array(string({ chars: 'xyz-', minLength: 1, maxLength: 3 }), { maxLength: 2 }) }),
);
const valueText = (v) => (typeof v === 'string' ? v : `${v.pre}${v.mid}${v.post}`);
const isLiteral = (text) => !/[$`()]/.test(text);

test('P12 `$NAME` runs the latest literal value of NAME; a non-literal, blank or missing value is never expanded', () => {
  forAll(array(step, { minLength: 1, maxLength: 7 }), (steps) => {
    const vars = new Map();
    const parts = [];
    const expected = [];
    steps.forEach((s, i) => {
      if (s.kind === 'assign') {
        parts.push(s.assigns.map((a) => `${a.name}="${valueText(a.value)}"`).join(' '));
        for (const a of s.assigns) vars.set(a.name, valueText(a.value));
        return;
      }
      const marker = `arg${i}`;
      const head = s.braces ? `\${${s.name}}` : `$${s.name}`;
      parts.push([head, ...s.args, marker].join(' '));
      const value = vars.get(s.name);
      const expands = value !== undefined && isLiteral(value) && value.trim() !== '';
      expected.push({ marker, words: expands ? [...value.trim().split(/\s+/), ...s.args, marker] : null, head });
    });
    const command = parts.join('; ');
    const segments = parseCommand(command);
    for (const e of expected) {
      const seg = segments.find((x) => x.words.at(-1) === e.marker);
      assert.ok(seg, `no segment for ${e.marker} in ${command}`);
      if (e.words) assert.deepEqual(seg.words, e.words, command);
      else assert.ok(seg.words[0].startsWith('$'), `${command}: ${e.head} must stay unexpanded, got ${JSON.stringify(seg.words)}`);
    }
  }, { runs: 400 });
});

test('P12 a value with a backtick substitution after other text is never expanded', { todo: 'PROP: `A="a`y`"; $A z` parses as the command `a z`: the tokenizer lifts the backticks out of the assignment word, so expandAssignments sees the literal "a" (with `A="rm `echo -rf /`"; $A` the guard judges `rm`, the shell runs `rm -rf /`)' }, () => {
  for (const command of ['_v="a`y`"; $_v arg1', 'A="rm `echo -rf /`"; $A']) {
    const seg = parseCommand(command).find((x) => x.raw.startsWith('$'));
    assert.ok(seg.words[0].startsWith('$'), `${command}: got ${JSON.stringify(seg.words)}`);
  }
});
