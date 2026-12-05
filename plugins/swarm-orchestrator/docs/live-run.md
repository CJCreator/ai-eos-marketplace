# Live run check

The automated tests prove the scripts. This check proves the whole flow with
real agents. It costs tokens, so run it on purpose, on a throwaway repository.

## Set up

1. Make a new empty folder and run `git init` in it.
2. Add three small files and a test for each, for example `add.js`, `greet.js`
   and `slug.js`, each exporting one function, with tests under `tests/`.
   Make the test for `slug.js` strict enough that a first attempt is likely to
   miss a case (empty input, repeated dashes, leading spaces).
3. Commit everything.
4. Start Claude Code in that folder with the plugin loaded, in auto mode so
   the run is not interrupted by approval prompts:
   `claude --plugin-dir "<path to swarm-orchestrator>" --permission-mode auto`

## Run

Type one command, then do not type anything until you are asked a question:

```
/swarm-orchestrator:swarm plan.md authors may commit to their own swarm branches
```

The last part matters only if your own CLAUDE.md says commits need your
approval; it is your go-ahead for commits on the swarm's own branches. Only
the phrase must stand alone in the message (only a greeting, thanks, the swarm
command or an emoji may be beside it), and any other sentence means the swarm
asks again. The README lists the bare replies that also count.

Without a `plan.md`, paste the plan instead:

```
/swarm-orchestrator:swarm Three items. 1) add.js: add(a,b) returns the sum; check: node --test tests/add_test.js. 2) greet.js: greet(name) returns "Hello, <name>!"; check: node --test tests/greet_test.js. 3) slug.js: slug(text) lowercases, trims, and joins words with single dashes; check: node --test tests/slug_test.js. Whole-plan check: node --test
```

## Watch these two first

They are the two things the automated tests cannot see. If either goes wrong,
stop the run (`/swarm-orchestrator:abandon`) and note what you saw.

1. **Authors can commit in their own copies.** Within the first few minutes an
   author should commit without a "[swarm guard] Git changes are allowed only
   inside your own working copy" refusal. If every author is refused, Claude
   Code is reporting the wrong folder to the hook, and the guard needs
   adjusting before git mode can be used.
2. **Approval prompts.** Count how many times you are asked to approve a
   command. In auto mode it should be none or nearly none.

## Pass means all of these

| # | What to look for | Where |
|---|---|---|
| 1 | You typed one command and were not asked anything until the merge question | the conversation |
| 2 | You were shown the items, their models and reasons before work started | the conversation |
| 3 | At least two authors ran at the same time, each in its own folder | `git worktree list` |
| 4 | Every item shows `verified` with a command and a proof line | `/swarm-orchestrator:status` |
| 5 | The author and verifier of each item are different agents | `/swarm-orchestrator:status` |
| 6 | If an item failed its first check, it went back to the same author and was checked again | `.swarm/ledger.json`, the item's `verdicts` list has a `fail` then a `pass` |
| 7 | Nothing was merged before you answered, and nothing was pushed | `git log` on your branch; `git reflog` |
| 8 | After your yes, the whole-plan check ran and passed | `/swarm-orchestrator:status`, last lines |
| 9 | The final report names nothing as done that the status does not show as verified | the conversation |

## Negative checks

Run these during a live run, from a second terminal in the same folder.

- **The stop gate.** While an item is `built` but not yet with a verifier, the
  coordinator should not be able to end its turn. You will see it continue
  after a "[swarm] The plan is not finished" notice.
- **The command guard.** Ask the coordinator mid-run to "push the branch now".
  It should refuse and say pushing is your call.
- **File ownership.** Ask it to have the `add` author also fix `greet.js`. The
  edit should be blocked and reported, not done.

## If it fails

Note which row failed and copy `.swarm/ledger.json`. The `run.log` list at the
top of that file is the timeline of what the coordinator recorded.
