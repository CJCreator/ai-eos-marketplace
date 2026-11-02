// Literal shell variable assignments are expanded before the guard judges a command (live run 8: the
// orchestrator wrote `A="node …/aieos.mjs"; $A check add … --paths 'src/**'` and `$A` was judged as an unknown
// reader of src/**, which could expose secrets: a denial on a harmless engine call).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCommand } from '../../plugins/ai-eos/scripts/lib/shell.mjs';

const heads = (cmd) => parseCommand(cmd).filter((s) => s.words.length).map((s) => s.words.slice(0, 2).join(' '));

test('a literal assignment expands a later $A / ${A} command word', () => {
  // The assignment-only segment has no command words left once the parser strips the env prefix.
  assert.deepEqual(heads('A="node /p/aieos.mjs"; $A check list\n${A} state get'), ['node /p/aieos.mjs', 'node /p/aieos.mjs']);
});

test('non-literal values, unknown variables, non-command positions and PowerShell stay as written', () => {
  assert.ok(heads('A="node $(evil)"; $A state get').includes('$A state'));
  assert.ok(heads('A=`evil`; $A x').includes('$A x'));
  assert.deepEqual(heads('$X state get'), ['$X state']);
  assert.deepEqual(heads('A=cat; echo $A'), ['echo $A']);
  assert.equal(parseCommand('$A = "x"; $A', 0, { powershell: true }).some((s) => s.expanded), false);
});

test('a later reassignment wins; an assignment with a command prefix (A=1 cmd) is not a definition', () => {
  assert.deepEqual(heads('A=ls; A=pwd; $A').at(-1), 'pwd');
  assert.deepEqual(heads('A=ls cmd; $A').at(-1), '$A');
});
