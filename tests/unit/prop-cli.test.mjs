// B05 (45b87d3): every unknown flag is a usage error, and so is a value flag followed by another flag (lib/cli.mjs).
// Before the fix any `--name` was accepted silently, so a misspelled `--reason` or `--force` did nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KNOWN_FLAGS, parseArgs, VALUE_FLAGS } from '../../plugins/ai-eos/scripts/lib/cli.mjs';
import { UsageError } from '../../plugins/ai-eos/scripts/lib/errors.mjs';
import { array, filter, forAll, int, map, oneOf, pick, record, string, tuple } from '../helpers/prop.mjs';

const known = [...KNOWN_FLAGS].sort();
// Flags that are boolean only for one command (config --check, notify --write, review --start/--park) are value
// flags elsewhere; positional words below never name those commands, so they are value flags here.
const SCOPED_COMMANDS = new Set(['config', 'notify', 'review']);
const valueFlags = [...VALUE_FLAGS].sort();
const word = filter(string({ chars: 'abcdefghijklmnopqrstuvwxyz0123456789-_./ é', minLength: 1, maxLength: 8 }), (w) => !w.startsWith('--') && !SCOPED_COMMANDS.has(w));
const unknownName = filter(string({ chars: 'abcdefghijklmnopqrstuvwxyz-_0123456789', minLength: 1, maxLength: 12 }), (n) => !KNOWN_FLAGS.has(n.split('=')[0]) && !n.startsWith('-'));
// A valid argv: positional words and known flags written as --name=value (never ambiguous).
const validArgv = array(oneOf(word, map(tuple(pick(known), word), ([n, v]) => `--${n}=${v}`)), { maxLength: 6 });
const usageError = (argv) => {
  try {
    parseArgs(argv);
    return false;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    return true;
  }
};

test('B05 control: a valid argv (positionals and --known=value) parses', () => {
  forAll(validArgv, (argv) => assert.equal(usageError(argv), false, JSON.stringify(argv)), { runs: 200 });
});

test('B05 an unknown flag anywhere before `--` (bare or with =value) is a usage error', () => {
  forAll(record({ argv: validArgv, name: unknownName, at: int(0, 6), withValue: oneOf(pick([null]), word) }), ({ argv, name, at, withValue }) => {
    const flag = `--${name}${withValue === null ? '' : `=${withValue}`}`;
    const i = Math.min(at, argv.length);
    const bad = [...argv.slice(0, i), flag, ...argv.slice(i)];
    assert.equal(usageError(bad), true, JSON.stringify(bad));
    // After `--` the same word is a positional argument.
    assert.equal(usageError([...argv, '--', flag]), false);
  }, { runs: 300 });
});

test('B05 a value flag followed by another flag is a usage error (with --name=value it is accepted)', () => {
  forAll(record({ argv: validArgv, flag: pick(valueFlags), next: pick(known), at: int(0, 6) }), ({ argv, flag, next, at }) => {
    const i = Math.min(at, argv.length);
    const bad = [...argv.slice(0, i), `--${flag}`, `--${next}`, ...argv.slice(i)];
    assert.equal(usageError(bad), true, JSON.stringify(bad));
    const ok = [...argv.slice(0, i), `--${flag}=--${next}`, ...argv.slice(i)];
    assert.equal(usageError(ok), false, JSON.stringify(ok));
  }, { runs: 300 });
});
