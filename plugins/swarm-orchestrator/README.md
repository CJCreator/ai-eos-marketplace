# Swarm Orchestrator

Give Claude Code a plan once. The swarm splits it into items, runs independent
items in parallel, has a separate agent verify each one, and does not let the
run end until every item is proven done or a decision is waiting on you.

```
/swarm-orchestrator:swarm docs/plan.md
```

You can also paste the plan as text after the command. That is the only
command you need. Three helpers go with it:

| Command | What it does |
|---|---|
| `/swarm-orchestrator:preview <plan>` | Shows what a plan would launch (the rounds, the model per item, how many agents) and a rough cost. Starts nothing |
| `/swarm-orchestrator:status` | Shows where a run stands, item by item, with the proof for each and what each agent used |
| `/swarm-orchestrator:abandon` | Stops a run. Deletes nothing |
| `/swarm-orchestrator:cleanup` | After a run, lists the leftover branches and working folders and removes the merged ones after your yes |

## What happens after you press enter

1. **The plan becomes a ledger.** One row per item: the files it owns, the
   check that proves it, and the model it will run on. You are shown the table,
   including anything the coordinator had to infer, and the run carries on.
2. **Authors run in parallel.** Items that touch different files run at the
   same time, each in its own copy of the repository on its own branch. Items
   that touch the same files run one after the other.
3. **Every item is verified by a different agent.** The verifier runs the
   item's check and reads the change. A failure goes back to the same author.
   Two failures on one item and the swarm stops and asks you.
4. **You are asked once before anything is merged.** After a yes, the branches
   are merged and one whole-plan check runs on the result. After a no, the work
   stays on its branches. (If the folder is not a clean git repository there
   are no branches: agents work one at a time in your folder and the whole-plan
   check runs straight away.)
5. **You get a report built from the ledger**: what was verified and by which
   check, which model did what, what was inferred, and where the work is.

## Before your first run

- **Permissions.** Agents run many commands (the ledger, tests, commits on
  their own branches). In the default permission mode Claude Code asks you to
  approve each new kind, which interrupts the run. For a hands-off run, start
  the session in auto mode, or approve with "always allow" the first time each
  prompt appears. The swarm's own guards stay on in every mode.
- **A clean git repository** gives you parallel authors. Commit or stash first.
  Otherwise the swarm still works, one agent at a time, in your folder.
- **Where authors start from.** Claude Code starts each author's copy from the
  remote's default branch, not from your local commits. The swarm tells every
  author to bring in your current commit first, so local commits are included.
  Setting `"worktree": { "baseRef": "head" }` in Claude Code's settings makes
  this automatic.
- **Use Sonnet or better for the session.** The session's model does the
  coordinating. On Haiku the swarm stops at the start and tells you to switch.
- **Your own CLAUDE.md applies to the agents too.** In git mode authors need
  to commit to their own swarm branches. If your CLAUDE.md says commits need
  your approval, an author may stop and ask; the swarm passes the question to
  you and does not override your rule.
- **Say "authors may commit" once per project.** Type it at the end of the
  swarm command, or as a message of its own during a run, and it is remembered
  for that project: later runs quote your words, with their date, to every
  author. The grant must stand alone: the message may hold only the sentence
  "authors may commit" (or "… to their own swarm branches"), plus a greeting,
  thanks, the swarm command with its plan file, or an emoji; anything else in
  the message and the swarm asks again. If the swarm asks you directly, a bare
  reply counts: "yes", "yep", "yeah", "yup", "y", "ok", "okay", "sure", "fine",
  "approved", "agreed", "go ahead", "do it" or "please do", optionally followed
  by ", please", "thanks", "go for it", "go ahead", "they may" or "do it". "yes,
  but…" does not count. A refusal ("authors may not commit", "can't", "forget
  that…") withdraws the grant, and any other added sentence only means the
  swarm asks again. Quotations never count: text in quotes, after "the rule is",
  a line that starts with ">", or inside a ``` block. The record is written only from a
  message you type yourself, and agents are blocked from creating or changing
  it. That block reads commands as text, so treat it as a strong seat belt
  rather than a lock.
- **Bulk deletes are blocked during a run.** `find -delete` is always refused,
  and so is `find -exec` (or `-execdir`, `-ok`) running `rm` or `mv`. A recursive
  `rm` (`-r`, `-R`, `--recursive`) is refused when `xargs` or `parallel` takes
  its files from a pipe with no named target, when it runs once per line
  (`-I`, `-i`, `--replace`), or when it runs inside `sh -c` or `bash -c`, both
  under `xargs`/`parallel` and under `find -exec`. The agent is told to `rm`
  the named files instead.

## How "done" is decided

An item is done only when the ledger shows `verified`. That requires a verifier,
never the item's own author, to record a pass together with the command it ran
and the output it saw. The ledger refuses a verdict without both. The run is
done only when every item is verified and the whole-plan check has passed, or
you chose not to merge.

A stop gate enforces it: if the coordinator tries to end its turn while there is
work it could hand out, it is stopped and shown the list. It may end its turn
only when every open item is with a running agent or waiting on you.

## Which model runs what

| Work | Model | Why |
|---|---|---|
| Searching, simple edits, small doc updates | Haiku | Fast and cheap; no design judgment needed |
| Ordinary building and bug fixes | Sonnet | The default |
| Work across modules, security, hard bugs | Opus | A mistake here costs more than the model does |
| All verification | Sonnet | The verifier decides what counts as done |

If a model is out of quota or unavailable, the item steps down one tier once and
you are told. A second failure asks you. Fable is used only if you name it.
Details: [model-policy.md](skills/swarm/references/model-policy.md).

## What it costs

Each agent is a full Claude session of its own, so a swarm uses far more than
one conversation. Two things help you keep an eye on it.

**Before:** `/swarm-orchestrator:preview <plan>` shows the rounds, the model
for each item and the number of agents, and starts nothing. A real run prints
the same estimate line before it launches anything.

**After:** the status and the final report list the tokens for each agent and
a total by model.

What the numbers are, and are not:

- They are the token figure Claude Code reports when an agent finishes.
  Claude Code does not document what that figure counts. In our runs it
  behaves as a running total for each agent, growing every time the agent
  does more work, so the swarm keeps the highest figure per agent and adds a
  replacement agent's figure on top.
- They do not include the coordinator's own usage, which is your session.
- They are a guide to relative cost (which item, which model), not a bill.
  On a subscription plan they count against your usage limits, not rupees.
- The estimate is this project's own average from earlier runs, by model.
  With no earlier runs there is no estimate, and the preview says so rather
  than guessing.

The cheapest wins, in order: fewer items marked hard (Opus costs the most),
checks that pass first time (a failed check sends the item round again), and
merging tiny items into one.

## Limits and safety

| Limit | Default | Enforced by |
|---|---|---|
| Authors running at once | 4 (1 agent at a time if the folder is not a clean git repository) | the ledger |
| Agents per run | 8 | the ledger; it refuses and the coordinator asks you |
| Failed checks per item before asking you | 2 | the ledger |
| Model step-downs per item | 1 | the ledger |

Eight agents covers a plan of up to six items. For a bigger plan, say so in the
command ("use up to 12 agents") and no question is needed.

While a run is active in a folder, a hook blocks these in both Bash and
PowerShell:

- any `git push`, and opening or merging a pull request with `gh`
- `git reset --hard`, `git clean -f`, deleting a branch
- removing a worker's working copy, or deleting `.swarm/`, `.git/` or `.claude/`
- the coordinator merging into your branch before you have said yes
- a worker committing, merging or switching branches anywhere except its own copy
- an author editing a file its item does not own, or anything in your own copy
- a verifier editing or committing anything

The merge answer cannot be invented: the ledger accepts it only after you have
sent a message of your own, and "merged" is checked against git before it is
recorded. The ledger's own files cannot be edited by hand, by any agent.

Outside a run the hook allows everything, so normal sessions are not affected.

**If a run is left open** (you closed the session part way), those guards stay
on for every Claude session in that folder, so a later `git push` is refused.
Either continue the run by typing the swarm command again and choosing to
continue, or lift it with `/swarm-orchestrator:abandon`. Abandoning deletes
nothing.

What the plugin does on its own authority: in a clean git repository, authors
**commit to their own swarm branches**. Nothing reaches your branch, and nothing
is pushed, without your yes. Branches and working copies are never deleted; the
final report lists them so you can clean up.

What it cannot police: a shell command that writes to a file (for example a
redirect) is not checked against file ownership. Authors are told not to, and
the verifier checks that only owned files changed. The guard reads commands as
text, so it is a strong seat belt, not a sandbox.

## Install

It is published in the AI-EOS marketplace. From a terminal:

```
claude plugin marketplace add CJCreator/ai-eos-marketplace
claude plugin install swarm-orchestrator@ai-eos-marketplace --scope user
```

To try a working copy of the source in one session, without installing:

```
claude --plugin-dir ./plugins/swarm-orchestrator
```

Once installed, its hook runs a small Node script before each shell command
and file edit in every session. Outside a swarm run it allows everything.

Needs Node 20 or later on your PATH. Built and tested on Claude Code 2.1.331
with Node 24 on Windows.

## Writing a plan that runs well

Any written plan works. It runs faster and asks fewer questions when each item
says three things:

- what to deliver
- which files or folders it covers
- how to check it, ideally a test command

See [docs/sample-plan.md](docs/sample-plan.md) for an example and
[plan-contract.md](skills/swarm/references/plan-contract.md) for the details.

## What is in the box

| Path | What it is |
|---|---|
| `skills/swarm/` | The coordinator's instructions and its reference pages |
| `agents/swarm-worker.md` | The author agent |
| `agents/swarm-verifier.md` | The verifier agent |
| `commands/status.md` | `/swarm-orchestrator:status` |
| `commands/abandon.md` | `/swarm-orchestrator:abandon` |
| `commands/cleanup.md` | `/swarm-orchestrator:cleanup` |
| `commands/preview.md` | `/swarm-orchestrator:preview` |
| `scripts/ledger.mjs` | The ledger: plan checks, waves, limits, verdicts, the stop-gate rule |
| `scripts/safety-hook.mjs` | The command guard, the file-ownership guard and the stop gate |
| `hooks/hooks.json` | Wires the hook into Claude Code |
| `docs/` | A sample plan, and the steps for a live check with real agents |

Run state lives in `.swarm/` inside your project. It ignores itself in git.

## Tests

The tests live at the top of the marketplace repository, in `tests/swarm`. From the repository root:

```
npm run test:swarm
```

No dependencies to install. The tests cover the scripts: the ledger's rules,
the command guard, the file-ownership guard and the stop gate. They do not
launch real agents.

**Seen working with real agents.** Two live runs on Claude Code 2.1.331 and
2.1.332, in auto mode, each started with one command
([docs/live-run.md](docs/live-run.md) has the steps):

- one command to the merge question with no approval prompts
- authors in parallel, each committing in its own copy and touching only its
  own files
- Haiku, Sonnet and Opus items in one run, chosen from the plan
- items that share a file run one after the other, the later one building on
  the earlier one's branch
- an item with no files or check in the plan: the coordinator inferred them
  and said so
- a verifier failing an item on a bug the plan's tests missed, the same author
  fixing it, and the item passing on re-check
- merge only after the user's own yes, each merge checked against git, then
  the whole-plan check on the merged result

**Not yet seen with real agents** (unit-tested only):

- a model running out of quota and the item stepping down a tier
- a merge conflict, and a whole-plan check that fails after the merge
- a folder that is not a clean git repository (one agent at a time)
- an item failing twice and going to the user
- a plan big enough to hit the agent limit

## Not included

This plugin is built on Claude Code subagents. It does not have the shared
message board, narrator pane or timer-driven stall monitor of the Antigravity
design it came from; the ledger and the stop gate do those jobs here.
