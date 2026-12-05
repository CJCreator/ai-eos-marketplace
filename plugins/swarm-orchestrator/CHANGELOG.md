# Changelog

## 2.2.1

Safety and correctness fixes found by property tests and a model checker. See
`docs/invariants.md` for every rule that was checked and its status.

- **Commit consent is strict.** A message grants commit approval only when
  every sentence in it is the grant itself or something harmless (a greeting,
  thanks, the swarm command with a plan). Anything else means the swarm asks
  again. Quoted text, code blocks and messages over 2000 characters never
  grant. "Forget", "ignore" and "disregard" withdraw approval.
- **The safety hook is harder to get around.** It sees through wrappers such
  as `timeout`, `nice`, `doas`, `setsid`, `flock`, `chrt` and `taskset`, and
  through globs, braces and `./` in the consent file's name. During a run it
  blocks broad `rm` targets, `find -delete`, `find -exec rm`, and `xargs` or
  `parallel` feeding `rm`. Brace expansion is capped and glob matching is
  linear, so a hostile command cannot stall the hook.
- **A worker can only claim its own item.** Its claim is bound to the first
  item it took.
- **The merge question is asked once.** It is refused after it has been
  answered or after anything has been merged, and `reopen` is refused after a
  decline, so a declined run can no longer get stuck.
- **A rework item waits for what it needs.** It is not sent back before every
  item it depends on is verified.
- **Plans are checked more closely.** Paths are normalised (`./` and empty
  segments), absolute paths, drive letters and `..` are refused in plans and
  in `amend --files`, an unknown difficulty or model is refused, and `after`
  or `wave` keys are refused with a hint to use `needs`.
- **`SWARM_LOCK_WAIT_MS`** sets how long a command waits for the ledger lock
  (default 8000 ms).
- **New `docs/invariants.md`** lists 32 checked rules, each with its status
  and the test that checks it.

## 2.2.0

See the cost before a run and after it.

- **`/swarm-orchestrator:preview <plan>`.** Shows the rounds, the model for
  each item, what each item waits for, the number of agents against the
  limit, and a rough token estimate. It starts nothing and records nothing.
  A plan over the agent limit is shown with a warning instead of refused.
- **Usage per agent.** The coordinator records the token figure Claude Code
  reports each time an agent finishes. The status and the final report show
  it per agent, with a total by model, and say when some agents were not
  recorded.
- **Estimates come from the project's own history.** The average per author
  (by model) and per verifier from earlier runs in the same project. With no
  history the preview says there is no estimate; it does not guess.
- A real run prints the same estimate line before it launches anything.

## 2.1.0

Changes that came out of the first two live runs.

- **Commit approval is remembered per project.** Say "authors may commit" once,
  as a plain statement, and later runs quote your words and their date to
  every author. A plain "yes" counts when the swarm has asked the question.
  Questions, conditions and quotations do not count, and anything that reads
  as a refusal withdraws it. The record is written only from a message the
  user types; agents are blocked from creating or editing it.
- **Cleanup is conservative.** A leftover is offered for removal only when its
  branch is already in the current branch and its folder has nothing
  uncommitted and nothing checked out that is not merged. Abandoned runs are
  kept in the history so their branches can still be found.
- **The swarm stops on Haiku.** The session's model does the coordinating. On
  Haiku the coordinator says so at the start and asks you to switch to Sonnet.
- **`/swarm-orchestrator:cleanup`.** Lists the branches and working folders
  that finished runs left behind, says which are merged and clean, and removes
  only those after your yes. It never forces a removal.
- The status now shows each item's own proof line when one verifier reply
  covered several items.
- The final report ends by pointing at the cleanup command.

## 2.0.0

Rebuilt on Claude Code subagents.

- One command, `/swarm-orchestrator:swarm <plan>`, runs a plan to the end.
- A ledger with one row per plan item. An item is verified only when a separate
  verifier records a pass with the command it ran and what it saw.
- A model per item: Haiku for lookups, Sonnet for routine work and all
  checking, Opus for hard work, with one automatic step-down.
- Independent items run in parallel, each author in its own copy of the
  repository. Items that share files run one after the other.
- A stop gate keeps the run going until every item is verified or a decision
  is the user's.
- Guards during a run: no push, no pull requests, no branch deletes, no merge
  before the user's yes, and no edits outside an item's files.
- `/swarm-orchestrator:status` and `/swarm-orchestrator:abandon`.
