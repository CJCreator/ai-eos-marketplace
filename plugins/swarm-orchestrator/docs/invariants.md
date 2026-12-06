# Swarm invariants

The rules the Swarm Orchestrator relies on, each with the code it rests on and the test that checks it.
Nothing here is a formal proof of the JavaScript. The checks are tests in `tests/swarm/` that drive the shipped
code (`scripts/ledger.mjs`, `scripts/safety-hook.mjs`). Line numbers are those of this commit.

Each invariant has exactly one status:

| Status | Meaning |
|---|---|
| **PROVED for model** | Every reachable state of a finite model was explored and the rule holds in all of them. It is a proof for that model only. The section says what the model leaves out. |
| **HOLDS up to bound N** | The search stopped at N states without a violation. States beyond the bound were not seen. |
| **HOLDS on K random cases (seed S)** | Seeded random inputs. Evidence, not proof. |
| **HOLDS on K listed cases** | A fixed list of inputs, written out in the test. |
| **FIXED in 2.2.1** | A test found a counterexample and the code was fixed. The named test now passes. 2.2.1 is the release that carries the fixes made after 2.2.0. |
| **KNOWN LIMIT** | The rule does not hold for the listed inputs. Documented, and kept as a `todo` test so the suite stays green. |
| **NOT CHECKED** | Not checked, with the reason. |

Paths: `ledger.mjs` and `safety-hook.mjs` are in `plugins/swarm-orchestrator/scripts/`. Test files are in
`tests/swarm/`. Run them with `node tests/run-all.mjs swarm` (392 tests: 389 pass, 3 `todo`).

## Summary

| Id | Invariant | Status |
|---|---|---|
| SW-01 | An item is verified only by a pass that has a command and an output, recorded by an agent that is not its author. | PROVED for model |
| SW-02 | A run is done only when every item is verified and the whole-plan check passed or was skipped. In git mode every item is also merged, or the user declined the merge. | PROVED for model |
| SW-03 | `next` never starts or sends back an item before the items it waits for are verified. | FIXED in 2.2.1 |
| SW-04 | No dead ends: from every state the run can still reach the end or a question for the user. | PROVED for model |
| SW-05 | After two failed checks an item is with the user (`failed` or `waiting_user`). It never loops. | PROVED for model |
| SW-10 | A plan with a cycle, a self-loop or an unknown need is refused. An acyclic plan is accepted and its waves are in order. | HOLDS on 300 random cases (seed 20260605) |
| SW-11 | A plan cannot set the computed keys `after` and `wave`. | FIXED in 2.2.1 |
| SW-12 | File ownership follows the folder reading: a folder owns what is under it, and nothing else. | HOLDS on 1100 random cases (seed 20260605) |
| SW-13 | `.` segments name the same folder. `..`, a leading `/` and a drive letter are refused. | FIXED in 2.2.1 |
| SW-20 | Read-only commands write nothing under `.swarm/`. | HOLDS on 30 listed cases |
| SW-21 | The one exception: `preview` may add `.swarm/.gitignore` containing `*`. | HOLDS on 1 listed case |
| SW-30 | The user's answer to the merge question is recorded only after the question was asked and the user has replied. | PROVED for model |
| SW-31 | Nothing is merged before the user approves. | PROVED for model |
| SW-32 | The merge question is asked once. An approval and a decline never both stand. | FIXED in 2.2.1 |
| SW-33 | After a decline the run can finish, and nothing reopens the merge. | FIXED in 2.2.1 |
| SW-40 | Each of the 735 grant phrases grants commit approval. | HOLDS on 2205 listed cases |
| SW-41 | A question, a condition, a report or a quotation never grants. A negation withdraws. | HOLDS on 39690 listed cases |
| SW-42 | A bare "yes" counts only as the answer to the open commit question. | HOLDS on 1000 random cases (seed 20261205) |
| SW-43 | A refusal withdraws an approval that is on record. | HOLDS on 500 random cases (seed 20261205) |
| SW-44 | Strict reading: a message with any other sentence in it grants nothing. | FIXED in 2.2.1 |
| SW-45 | The consent file cannot be written through the shell or the edit tools. | KNOWN LIMIT |
| SW-50 | The hook never throws and gives the same answer twice. | HOLDS on 1000 random cases (seed 20261205) |
| SW-51 | A wrapper never turns a blocked command into an allowed one. | HOLDS on 1902 listed cases |
| SW-52 | Blocked commands stay blocked behind wrappers with values, `xargs`, `find`, globs and broad `rm` targets. | FIXED in 2.2.1 |
| SW-53 | The hook answers quickly on hostile input. | FIXED in 2.2.1 |
| SW-54 | A worker stays bound to the first item it claims. | FIXED in 2.2.1 |
| SW-55 | Every destructive command is blocked during a run, however it is spelled. | KNOWN LIMIT |
| SW-60 | Cleanup offers a leftover only when it is merged and clean. | HOLDS on 10 random cases (seed 2100) |
| SW-61 | The chosen model is always one of `haiku`, `sonnet`, `opus`, `fable`. | FIXED in 2.2.1 |
| SW-62 | A step-down goes one tier, happens once per role, and then the user decides. | HOLDS on 200 random cases (seed 2100) |
| SW-63 | The swarm stops on Haiku. | NOT CHECKED |
| SW-70 | A ledger command waits a bounded time for the lock, then says the ledger is busy. | HOLDS on 4 listed cases |

## A. The ledger state machine

Test: `invariant-ledger.test.mjs`. It drives the real `ledger.mjs` commands in a temp project. A state is the ledger
file. A refused command is not a move.

Moves: `start`, `built`, `review` (by the verifier and by the author), `verdict` (pass, fail, pass without output),
`requeue`, `fallback`, `wait`, `answer`, `retry`, `reopen`, `final`, `finish`. Git mode adds `merged`, `ask-merge`,
`approve-merge`, `decline-merge` and the user's reply.

What was explored (`MC_FULL=1` for the two-item plans, `MC_MAX_STATES=20000` for the other two):

| Plan | States | Edges | Depth | Search |
|---|---|---|---|---|
| Two independent items, shared folder | 96,152 | 299,604 | 43 | complete |
| Two items, beta after alpha, shared folder | 56,976 | 172,510 | 43 | complete |
| Three items (beta after alpha), shared folder | 20,000 (cap) | 63,649 | 13 | bounded |
| Two independent items, git mode | 20,000 (cap) | 61,146 | 17 | bounded |

So the status of SW-01, 02, 03, 04 and 05 is **PROVED for model** for the two-item shared-folder plans, and
**HOLDS up to bound 20,000** for the three-item plan and for git mode. The merge half of SW-02 is therefore only
bounded here. Section D checks the merge question in a small complete model.

The default run (`node tests/run-all.mjs swarm`) stops each plan at 100 states. That run is a smoke test, not a proof.

The model leaves out:

- `abort`. It is always available to the user, so "nothing is stranded" is checked without it.
- `usage`, `handle`, `adopt`. They change no state the invariants read.
- `limits` and `amend`.
- Agent names beyond one author and one verifier.
- The verdict list. It can grow without end, so a state keeps the set of distinct verdicts plus the last one.
- Timestamps and the log.
- Two commands at once. Every command runs to its end (see SW-70).

In every explored state no command crashed (an exception other than a refusal).

### SW-01 Verified only by a non-author pass with proof

- Statement: no verdict is recorded by the item's author. A verified item's last verdict is a pass with a command and an output.
- Status: PROVED for model (two-item plans); HOLDS up to bound 20,000 (three items, git mode).
- Code: `ledger.mjs:776-777` (`review` refuses the author and any agent that is an author in this run), `ledger.mjs:793-799` (`verdict` needs `checking`, a command and an output).
- Test: `invariant-ledger.test.mjs:152-161`.

### SW-02 Done only when everything is verified

- Statement: status `done` means every item is verified and the whole-plan check is `passed` or `skipped`. In git mode every item is merged, unless the user declined the merge.
- Status: PROVED for model (two-item plans, shared folder); HOLDS up to bound 20,000 (three items, git mode).
- Code: `ledger.mjs:1064-1071` (`finish`).
- Test: `invariant-ledger.test.mjs:162-168`.

### SW-03 `next` respects the wait list

- Statement: `nextActions` never returns `launch-author`, `send-back` or `relaunch-author` for an item whose `after` list has an unverified item.
- Status: FIXED in 2.2.1. Then PROVED for model (two-item plans); HOLDS up to bound 20,000 (three items, git mode).
- Counterexample, found by the model check: beta needs alpha. Alpha is verified, beta is started, alpha is reopened and waits for the user, beta is asked a question and answered. `next` then said to send beta back, and `start beta` refused.
- Fix: rework items get the same rule as queued items (`depsVerified`, `ledger.mjs:284-287`). `start` already refused (`ledger.mjs:701`).
- Tests that now pass: `invariant-ledger.test.mjs:230` (the trace), `fix-ledger.test.mjs:205` (the same trace as a regression test), and the model invariant at `invariant-ledger.test.mjs:169-178`.

### SW-04 No dead ends

- Statement: from every reachable state the run can reach a final state, or a state where the run or an item waits for the user with a question on record.
- Status: PROVED for model (two-item plans). For the three-item plan and git mode it is NOT CHECKED: the test runs this check only when the search is complete.
- Code: the whole command table in `ledger.mjs` (from `:695`).
- Test: `invariant-ledger.test.mjs:190-193` and the assertion at `:223`. The count of states with no move at all is printed in the test output (0 in every run) but is not asserted.

### SW-05 Repeated failures end with the user

- Statement: an item never has more than 2 failed checks. With 2 it is `failed` or `waiting_user`.
- Status: PROVED for model (two-item plans); HOLDS up to bound 20,000 (three items, git mode).
- Code: `MAX_FAILED_VERDICTS`, `ledger.mjs:16` and `:803`.
- Test: `invariant-ledger.test.mjs:179-185`.

## B. Plans and file ownership

Test: `invariant-plan-merge.test.mjs`, parts 1 and 2, and `fix-ledger.test.mjs`. Random cases use `mulberry32` with
seed 20260605 (`PROP_SEED` overrides it). Each test adds its own offset to the seed.

### SW-10 Cycles are refused, waves are in order

- Statement: `planFromInput` and `init` refuse a plan with a cycle, a self-loop or a need that is not in the plan. They accept every other plan, and each item's wave is later than the wave of everything it waits for. The wait set is the plan's `needs` plus every earlier item whose files overlap.
- Status: HOLDS on 300 random cases (seed 20260605). The 300 plans have 2 to 6 items: 115 accepted, 88 with a cycle, 29 with a self-loop, 68 with an unknown need. Also 4 listed cases (a 2-cycle, a 3-cycle, a self-loop, an unknown need).
- Code: `computeWaves`, `ledger.mjs:125-147` (the loop check is `:137`); the `needs` checks at `ledger.mjs:185-190`.
- Test: `invariant-plan-merge.test.mjs:85` and `:124`. The oracle is written apart from the code but uses the code's `filesOverlap`.

### SW-11 Computed keys are refused

- Statement: an item that carries `after` or `wave` is refused, with a message to use `needs`.
- Status: FIXED in 2.2.1. Before, a plan could set `after` and it was silently overwritten.
- Code: `ledger.mjs:175-177`.
- Tests that now pass: `invariant-plan-merge.test.mjs:138`, `fix-ledger.test.mjs:136` and `:140`.

### SW-12 Ownership follows the folder reading

- Statement: `filesOverlap` is symmetric, a path overlaps itself, and two entries overlap exactly when one is a folder prefix of the other. `owns` agrees with the same reading. A parent owns its children, a child never owns its parent, and `email` is not `emailx`.
- Status: HOLDS on 1100 random cases (seed 20260605): 400 pairs, 400 file lists with a path, 300 parent and child folders.
- Code: `normFile` (`ledger.mjs:86`), `filesOverlap` (`:107`), `owns` (`:114`).
- Test: `invariant-plan-merge.test.mjs:176`, `:187`, `:198`.
- Left out: the oracle shares the code's idea of a path (lowercase, cut at the first wildcard). Real file systems, links and case rules are not in it.

### SW-13 Path normalisation

- Statement: a `.` segment, a doubled slash, a trailing slash and spaces around a segment do not make a different folder. A path with a `..` segment, a leading `/` or a drive letter is refused, in a plan and in `amend --files`.
- Status: FIXED in 2.2.1. Before, `src/./email` and `src/email/x.js` were judged not to clash, and `..` was accepted.
- Code: `normFile` (`ledger.mjs:86-96`), `badFilePath` (`ledger.mjs:100-105`).
- Tests that now pass: `invariant-plan-merge.test.mjs:212`; `fix-ledger.test.mjs:107`, `:115`, `:123`, `:185`, `:194`, `:200`, `:231`.

## C. Read-only commands

Test: `invariant-plan-merge.test.mjs`, part 3.

### SW-20 Read-only commands write nothing

- Statement: `status`, `next`, `claim`, `consent`, `leftovers` and `preview` leave every file under `.swarm/` with the same bytes and the same modification time. With no `.swarm/` folder they do not create one.
- Status: HOLDS on 30 listed cases: 6 commands in 5 ledger states (fresh, building, checking, waiting for the user, done). Also listed: 6 commands with no folder, and `claim` run twice.
- Code: `READ_ONLY`, `ledger.mjs:23`.
- Test: `invariant-plan-merge.test.mjs:307`, `:320`, `:329`.

### SW-21 The preview exception

- Statement: in a folder that has `.swarm/` but no `.gitignore`, `preview` may add `.swarm/.gitignore` containing `*`. Nothing else changes. This is a decision, not a defect: a real run makes the same file.
- Status: HOLDS on 1 listed case.
- Code: `ledger.mjs:638`.
- Test: `invariant-plan-merge.test.mjs:343`.

## D. The merge question

Test: `invariant-plan-merge.test.mjs`, part 4. A model over the real CLI in git mode, with both items already verified.
Moves: `ask-merge`, `approve-merge`, `decline-merge`, `merged a`, and "the user's turn" (the mark the
`UserPromptSubmit` hook leaves). The model is finite and fully explored: 35 states, 175 edges, depth 5.

The model leaves out every other ledger command, items that are not verified, and `merged` for the second item.
The turn move writes the mark at any time; the real hook writes it only while the question is open, so the model
allows more than the product does.

### SW-30 An answer needs a question and a reply

- Statement: `approve-merge` and `decline-merge` succeed only after `ask-merge` and a later turn mark. `ask-merge` is not recorded twice while the question is open.
- Status: PROVED for model.
- Code: `ledger.mjs:369-371`; `ask-merge` at `ledger.mjs:922-926`.
- Test: `invariant-plan-merge.test.mjs:491-493`.

### SW-31 No merge before approval

- Statement: `merged` succeeds only while the ledger holds an approval.
- Status: PROVED for model.
- Code: `ledger.mjs:961`.
- Test: `invariant-plan-merge.test.mjs:494`.

### SW-32 Asked once

- Statement: after the user has answered, `ask-merge` is refused. An approval and a decline never both succeed in one run.
- Status: FIXED in 2.2.1. It now holds in every state of the model (the two tests search to depth 6; the model's depth is 5). The traces that once broke it: `ask, turn, approve, ask` and `ask, turn, approve, ask, turn, decline`.
- Code: `ledger.mjs:922-924` (refused after an answer, and when an item is already merged).
- Tests that now pass: `invariant-plan-merge.test.mjs:496` and `:501`; `fix-ledger.test.mjs:67`, `:78`, `:89`.

### SW-33 The decline path ends

- Statement: after a decline, `finish` works, `next` does not ask to merge again, and `reopen` and the whole-plan check are refused.
- Status: FIXED in 2.2.1. Before, a reopen after a decline left the run with no way to finish.
- Code: `ledger.mjs:1008` (`reopen`), `:977` (`final`), `:1066` (`finish`).
- Tests that now pass: `fix-ledger.test.mjs:152`, `:164`, `:175` (3 listed cases).

## E. Commit consent

Tests: `prop-consent.test.mjs` and `fix-safety-hook.test.mjs`. Code: `commitApprovalIn` (`safety-hook.mjs:599-628`)
and `rememberCommitApproval` (`safety-hook.mjs:633-646`). Random cases use seed 20261205, one stream per test.

The grant phrases are the code's regex written out: 5 subjects x 3 verbs x 49 endings = 735 phrases, each with
three endings (nothing, `.`, `!`).

### SW-40 The grant phrases grant

- Statement: each of the 735 phrases, with each ending, gives `{ allow: true }`.
- Status: HOLDS on 2205 listed cases. Also 500 random cases (seed 20261205) with greetings, casing, spacing and newlines.
- Test: `prop-consent.test.mjs:93` and `:103`.

### SW-41 Questions, conditions, reports and quotations never grant

- Statement: a phrase inside a question, a condition, a report ("the README says ...") or a quotation gives `null`. A negation gives exactly `{ allow: false }`.
- Status: HOLDS on 39690 listed cases (735 phrases x 3 endings x 18 wrappers). Also 10 random tests of 500 cases each (seed 20261205) with filler words around the wrapper.
- Test: `prop-consent.test.mjs:123` (listed), `:144-190` (random), `:198`, `:214`.
- Left out: wording outside the 18 wrappers. English is open-ended; SW-44 is the rule that covers the rest.

### SW-42 A bare yes answers only the open question

- Statement: "yes", "ok", "sure" and the like grant only while a question marked `commits` is open. With another question open, or none, nothing is recorded. A plain "no" withdraws.
- Status: HOLDS on 1000 random cases (seed 20261205): 500 on the function, 500 end to end through `decide`. Also 7 listed cases ("yes once the tests pass", "ok I will think about it", ...).
- Test: `prop-consent.test.mjs:225`, `:257`, `:314`, `:321`.

### SW-43 A refusal withdraws

- Statement: with an approval on record, a refusal in any of the tested wrappers removes the record.
- Status: HOLDS on 500 random cases (seed 20261205), end to end. Also 2 listed cases, one with a curly apostrophe.
- Test: `prop-consent.test.mjs:283`, `:298`, `:306`.

### SW-44 Strict reading

- Statement: a message grants only when every sentence is the grant itself or a benign one (a greeting, thanks, the swarm command, an emoji). Any other sentence, before or after, means no grant. Quoted lines, fenced blocks and messages over 2000 characters never grant.
- Status: FIXED in 2.2.1. Counterexamples from earlier runs: "Authors may commit. Actually no.", "Provided the tests pass, authors may commit.", "Forget that authors may commit.", "> authors may commit", a curly-apostrophe refusal.
- Code: `safety-hook.mjs:605` (length), `:614-626` (every sentence).
- Tests that now pass: `fix-safety-hook.test.mjs:303` (7 listed cases), `:81`, `:86`, `:92`, `:97`, `:223`; `prop-consent.test.mjs:331`, `:338`, `:343`, `:348`, `:355`.

### SW-45 Only the user writes the consent record

- Statement: `.swarm/consent.json` is written only from a message the user types. A shell command or an edit that would write it is blocked, during a run or not.
- Status: KNOWN LIMIT. The parts that hold:
  - HOLDS on 187 listed cases: 17 ways to write a file x 11 spellings of the path (`prop-safety-hook.test.mjs:229`). Also writes behind a read-only command, a wrapper or a substitution (`:238`, `:273`).
  - FIXED in 2.2.1: names split by quotes or a backslash, globs and braces inside `.swarm` (`.swarm/cons*`, `consent.j[s]on`, `consent.{json,}`), and `./` after `cd .swarm`. Tests that now pass: `fix-safety-hook.test.mjs:149`, `:157`, `:197`, `:245`.
  - Reads are not blocked, and `cons*` outside `.swarm` is an ordinary file (`prop-safety-hook.test.mjs:245`, `fix-safety-hook.test.mjs:164`, `:250`).
- The limit (`todo` test at `prop-safety-hook.test.mjs:252`). The hook does not run code or expand the shell, so these are not caught:
  - A name built by string concatenation inside an interpreter: `python -c "open('.swarm/consent'+'.json','w')"`.
  - A variable or a substitution in the name: `.swarm/$(echo consent).json`, `consent.$'json'`.
  - A write into the claim folder after `cd .swarm/agents`, and fake prompts piped into the hook script. These two are named in the `todo` text at `fix-safety-hook.test.mjs:309`; no test runs them.
- Code: `touchesConsent` (`safety-hook.mjs:518`), `namesConsent` (`:505`), the edit check (`:703`), `rememberCommitApproval` ignores agents (`:634`).

## F. The safety hook and commands

Tests: `prop-safety-hook.test.mjs` and `fix-safety-hook.test.mjs`. Code: `commandVerdict` (`safety-hook.mjs:224`)
and `decide` (`safety-hook.mjs:658`).

### SW-50 Total and deterministic

- Statement: `commandVerdict`, `decide` and `splitSegments` never throw. Called twice, they answer the same. A block always has a message that starts with `[swarm guard] `.
- Status: HOLDS on 1000 random cases (seed 20261205). Each command is built from shell words and syntax fragments and is judged in 3 contexts and in 2 folders (no run, active run). Also 1000 random edit paths with the same seed.
- Code: the catch in `decide`, `safety-hook.mjs:712-720`. The command and edit guards fail closed while a run is active; the stop gate and the prompt note fail open.
- Test: `prop-safety-hook.test.mjs:75` and `:115`.

### SW-51 Wrappers never weaken a block

- Statement: if a command is blocked, it is still blocked behind `command`, `builtin`, `exec`, `nohup`, `time`, `env`, `FOO=1`, `bash -c`, `sh -c`, `cd x &&`, `true;`, parentheses, braces, padding, the same with options (`env -i`, `sudo -u root`, `timeout 5`, `nice -n 5`, ...), `xargs`, and stacks three deep.
- Status: HOLDS on 1902 listed cases: 34 blocked commands x 2 contexts x 28 wrappers, less the pairs a wrapper cannot hold. The baseline, that all 34 are blocked unwrapped, is its own test.
- Test: `prop-safety-hook.test.mjs:144` (baseline), `:196-215`.
- Left out: wrappers not in the list. See SW-55.

### SW-52 Bypasses that were closed

- Statement: these are blocked during a run: `git push` behind a wrapper that takes a value (`timeout -s KILL 5`, `nice -n 5`, `ionice -c 3`, `flock /tmp/l`, `chrt 1`, `taskset -c 0`, `doas -u root`, `sudo --user root`) or behind stacked ones; `rm -rf` on `~/`, `$HOME/`, `$PWD/*`, `$(pwd)`, `./*`, `.*`, `.sw*`, `.[s]warm`, `.{swarm,git}`; `find -delete` and `find -exec` with `rm` or a shell; a recursive `rm` run by `xargs` or `parallel` per piped line.
- Status: FIXED in 2.2.1. Each was allowed before.
- Code: `LEADERS` and `PREFIX_POSITIONAL` (`safety-hook.mjs:22`, `:36`), the `xargs` and `find` rules (`:297-312`), the `rm` rules (`:347-350`).
- Tests that now pass: `fix-safety-hook.test.mjs:117`, `:124`, `:130`, `:136`, `:141`, `:172`, `:181`, `:189`, `:230`, `:237`; `prop-safety-hook.test.mjs:288`, `:293`, `:298`.
- No over-blocking, on listed cases: `rm -rf build/`, `rm src/*.tmp`, `ls | xargs -n 1 echo`, `git status`, `echo "git push"` and the like stay allowed (`prop-safety-hook.test.mjs:309`, `fix-safety-hook.test.mjs:164`).

### SW-53 Bounded time

- Statement: the hook answers in under 500 ms on a 30-pair brace list, a run of 60 `*`, a 50 KB command, a 50 KB message and `{1..100000}`.
- Status: FIXED in 2.2.1. HOLDS on 5 listed cases. Brace expansion stops at 256 spellings and then fails safe; glob matching is linear.
- Code: `MAX_SPELLINGS`, `safety-hook.mjs:59`; `globMatch`, `:140`.
- Tests that now pass: `fix-safety-hook.test.mjs:265`, `:274`, `:279`, `:287`, `:293`.
- Left out: 500 ms is a wall-clock limit on the test machine, not a bound on all inputs.

### SW-54 One worker, one item

- Statement: a worker that has claimed an item cannot claim a second one. Its binding is not overwritten.
- Status: FIXED in 2.2.1. HOLDS on 4 listed cases.
- Code: `safety-hook.mjs:479`.
- Tests that now pass: `fix-safety-hook.test.mjs:40`, `:49`, `:55`, `:203`.

### SW-55 Destructive commands the hook does not read

- Statement, as one would want it: every command that pushes, or that deletes or overwrites the ledger folder, is blocked during a run.
- Status: KNOWN LIMIT. The hook reads the command text. It does not expand variables or run code. Allowed today:
  - Writes into the ledger folder: `cp -r dir/. .swarm`, `tar -C .swarm -xf x.tar`.
  - Wrappers that are not read: `env -S 'rm -rf .swarm'`, `su -c '...'`, `script -c '...' /dev/null`, `strace rm -rf .swarm`, `watch rm -rf .swarm`, `busybox rm -rf .swarm`, `npx rimraf .swarm`.
  - Variables in paths: `F=.swarm; rm -rf $F`, `rm -rf .swarm$X`.
  - A backslash inside the name: `rm -rf .\swarm`.
  - Interpreter code: `python -c` with a path built by string concatenation.
  - `git push` with a disguised command name: `git \push`, `g\it push`, `$'git' push`, `$(echo git) push`.
- Tests (both `todo`): `fix-safety-hook.test.mjs:309` (12 commands), `prop-safety-hook.test.mjs:302` (4 commands).
- The hook is a guard against mistakes, not a sandbox.

## G. Cleanup and model choice

Test: `prop-cleanup-model.test.mjs`. Seed 2100 (`PROP_SEED` overrides it).

### SW-60 Cleanup is conservative

- Statement: `findLeftovers` and the `leftovers` text mark an item safe to remove only when its branch is merged into the current branch and its folder has nothing uncommitted and no unmerged commit checked out.
- Status: HOLDS on 10 random cases (seed 2100). Each case is a real git repository with 1 to 4 items. Also 15 listed cases (every mix of folder or branch-only, merged or not or merged then extended, and each dirty kind) and 3 listed cases with a detached folder.
- Code: `ledger.mjs:566`.
- Test: `prop-cleanup-model.test.mjs:141`, `:156`, `:176`. The tests skip when git is not installed.
- Left out: the removal itself (the cleanup skill runs it after the user's yes), and a branch that was deleted by hand.

### SW-61 The model is in the allowed list

- Statement: a valid `difficulty` or `model` gives one of `haiku`, `sonnet`, `opus`, `fable`. Anything else is refused.
- Status: FIXED in 2.2.1. Before, an empty string and inherited names (`constructor`, `toString`, `__proto__`) passed the check. Then HOLDS on 400 random cases (seed 2100).
- Code: `ledger.mjs:169` (own keys only), `:172`.
- Tests that now pass: `prop-cleanup-model.test.mjs:289`; `fix-ledger.test.mjs:28` and `:34`. Random: `prop-cleanup-model.test.mjs:249`.

### SW-62 Step-down

- Statement: `fallback` moves the failing role one tier down (`fable`, `opus`, `sonnet`, `haiku`), at most once per role per item. The next failure, or a failure on `haiku`, puts the item with the user and leaves the model unchanged.
- Status: HOLDS on 200 random cases (seed 2100). Also 1 listed sequence: the author steps down, then the verifier gets its own step, then the user is asked.
- Code: `ledger.mjs:845-867`.
- Test: `prop-cleanup-model.test.mjs:339` and `:305`.
- Left out: the test sets the item's state by hand between calls. The path through real agent launches is section A (`fallback` is a move there).

### SW-63 The swarm stops on Haiku

- Statement: a coordinator on Haiku says so and stops before any ledger command.
- Status: NOT CHECKED. Nothing in `scripts/` or `hooks/` reads the session's model. The rule is an instruction in `skills/swarm/SKILL.md` (line 26). The test only checks that the instruction is there and comes before every ledger command in the skill.
- Test: `prop-cleanup-model.test.mjs:232`.

## H. The ledger lock

### SW-70 A bounded wait for the lock

- Statement: a command that changes the ledger takes `.swarm/.lock` first. If another holds it, the command waits up to `SWARM_LOCK_WAIT_MS` (a positive integer, in ms; default 8000), then fails with "The ledger is busy" and changes nothing. A lock older than 30 seconds is treated as left by a crash and removed. Read-only commands do not take the lock.
- Status: HOLDS on 4 listed cases.
- Code: `lockWaitMs` and `withLock`, `ledger.mjs:1202-1223`.
- Test: `ledger-rules.test.mjs:125`, `:136`, `:146`, `:172`.
- Left out: two commands truly running at once. See "Not checked".

## Not checked

- Concurrency. No model interleaves two ledger commands, and no test races the hook against a command. SW-70 checks the lock with a lock file made by hand.
- `abort`, `usage`, `handle`, `adopt`, `limits` and `amend` as moves in the state machine. `amend --files` is checked for path rules only (SW-13).
- The three-item plan and git mode beyond 20,000 states. Their searches were stopped at the bound.
- SW-04 (no dead ends) for the three-item plan and git mode: it needs a complete search.
- More than one author and one verifier name, and more than three items.
- Git itself. The state machine marks git mode with an empty `.git` folder; no branch is created or merged there. Only SW-60 uses real repositories.
- The Haiku stop (SW-63) and every other rule that lives only in `SKILL.md` or an agent brief. Agents can ignore text.
- PowerShell and `cmd` parsing beyond the listed spellings, and Windows or macOS path rules. The tests ran on Linux.
- The edit guard (`editVerdict`) and the stop gate (`gateDecision`) as invariants. They have example tests in `hook.test.mjs` and `ledger-rules.test.mjs`; here only "the edit guard does not throw" (SW-50) and the consent file (SW-45).
- Free text. The consent rules are checked on generated wording, not on everything a person can type.

## Rerun the full model check

The default suite caps each ledger plan at 100 states:

```
node tests/run-all.mjs swarm
```

The complete search of the two-item plans (about 3.5 and 2.5 minutes here, with `TMPDIR=/dev/shm`):

```
MC_FULL=1 node --test --test-name-pattern="two .*shared folder" tests/swarm/invariant-ledger.test.mjs
```

`MC_FULL=1` without a pattern also starts the three-item and git-mode plans with a cap of 5,000,000 states. They
have not been run to the end. Bound them:

```
MC_MAX_STATES=20000 node --test --test-name-pattern="three items" tests/swarm/invariant-ledger.test.mjs
MC_MAX_STATES=20000 node --test --test-name-pattern="git mode" tests/swarm/invariant-ledger.test.mjs
```

Each run prints one line per plan: `states=... edges=... depth=... complete=true|false stranded=...
deadEnds(non-final)=... crashes=...`. Only `complete=true` is a proof for the model. A memory-backed temp folder
makes the search faster: `TMPDIR=/dev/shm`.

The merge model (section D) is complete in the default run. `PROP_SEED=<n>` replays the random tests with another seed.
