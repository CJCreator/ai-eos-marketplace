# Autopilot during the run (loaded by `/ai-eos:go` §5 when one of these happens)

`AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

- **Budget** (`budget_usd`): when `AIEOS tasks dispatch` returns nothing with the reason `budget reached`, do not
  dispatch by other means. Let the running agents finish and report; the `budget` item in the inbox offers
  `raise <usd>` or `stop`, and only the developer answers it.
- **Speculative tasks** (`scheduling: "speculative"`, marked `⚡`): a task may depend on tasks that are REPORTED but not
  yet VERIFIED. If one of those fails verification, the engine stops the dependent, restores its owned files and
  re-queues it (`AIEOS lock release <TASK> --reason speculative`); dispatch it again when it is ready, never by hand.
- **Parked items do not stop the run.** A task whose call was parked, or whose agent reports `blocked` with a `D-NNN`
  in `blockers`, waits: confirm with `AIEOS inbox --json` that the item is open and lists the task under `blocks`
  (report text can name an ID that does not exist; then it is an ordinary blocker), `AIEOS lock release <TASK>` if its
  agent ended, leave it for the inbox and keep dispatching (`AIEOS tasks dispatch` skips tasks blocked by open
  items). Stop only when nothing else can run.
- **Recovery** follows `autopilot.recovery`: at the attempt limit the engine grants `auto_reopen` new budgets (strongest
  model, recorded as `autopilot`), then `auto_replan` lets you re-plan only that task:
  `AIEOS autopilot replan <TASK> --reason "<why>"` records it against the budget (refused → it is parked); split or
  narrow that task in `tasks.json` and `AIEOS plan check --submit` again through the envelope. After that the item is
  `BLOCKED` and parked; the rest of the plan continues.
- **Commit**: after a passing gate, ship commits when `autopilot.commit` is true (otherwise when `commit_on_ship` is).
  It never pushes, amends, releases or deploys.
