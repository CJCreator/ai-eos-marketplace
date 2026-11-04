---
name: plan
description: AI-EOS Stage 2. Create an executable, dependency-ordered task plan with agent assignments, file ownership and validation commands, validated by the engine and submitted: approved automatically inside the approved autopilot envelope, otherwise parked for the developer's `/ai-eos:decide`. Internal procedure loaded by `/ai-eos:go`.
argument-hint: "[REQ-IDs to scope] | status"
user-invocable: false
---

# AI-EOS plan (internal procedure)

Loaded by `/ai-eos:go` with the Skill tool (`ai-eos:plan`); the developer no longer types it. When it finishes, return
to `/ai-eos:go` and continue with its next section.

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## Approvals

The developer approves a plan by typing `/ai-eos:decide approve plan` (or answers a parked plan's inbox item,
`/ai-eos:decide D-NNN <option>`). The prompt hook records it; `/ai-eos:decide` reports it. The 1.7 typed `/ai-eos:plan approve` is retired
since 1.9: the hook records nothing and prints `/ai-eos:decide approve plan`; if you see it, run `AIEOS approval status plan`, report it verbatim and
stop. Never try to record, repeat, simulate or work around an approval yourself.

## If the first argument is `status`

Run `AIEOS approval status` and `AIEOS state get`; report; stop.

## Otherwise: create or revise the plan

1. `AIEOS state get`, then enter `PLANNING` legally:
   - `PLANNING`: continue. `DRAFT`: return to `/ai-eos:go`, which analyses first.
   - `AWAITING_APPROVAL` or `COMPLETED`: confirm with the developer (it invalidates any approval; under a valid
     autopilot policy, a re-plan that `/ai-eos:go` started needs no confirmation), then
     `AIEOS state set PLANNING --reason "re-plan: <why>"`. For a **new** feature after `COMPLETED`, use
     `/ai-eos:go <request>` instead: its analysis archives the finished workflow first.
   - `READY`, `IN_PROGRESS`, `INTEGRATING`, `VERIFYING`, `RECOVERING`: confirm with the developer (an `auto_replan`
     of one task that `/ai-eos:go` starts under a valid policy needs no confirmation) and check that
     `AIEOS lock list` shows no running tasks. Then `AIEOS state set AWAITING_APPROVAL --reason "re-plan"` followed
     by `state set PLANNING`.
   - `BLOCKED`: stop. The developer types `/ai-eos:decide unblock PLANNING <reason>`.
2. Read `requirements.md`, `repo-analysis.md`, `architecture.md`, `risks.md`, `ai-eos.config.json` and any existing
   `engineering/.ai-eos/tasks.json` (keep IDs of unchanged tasks).
3. Scoping with REQ IDs in the arguments: the engine requires every active requirement to be covered. Ask the
   developer to confirm deferring the others (under a valid autopilot policy: defer only what the request itself
   excludes, and note it in plan.md; a real scope conflict is an open `scope_conflict` question), then set their `Status` to `deferred` in `requirements.md`.
4. Load the **engineering-planning** and **test-strategy** skills (Skill tool: `ai-eos:engineering-planning`,
   `ai-eos:test-strategy`) and follow them: decomposition, ownership, dependencies, task-scoped validation or waivers,
   project-wide checks (`AIEOS check add`), baselines (`AIEOS check run-many <every registered CHK> --if-stale`: setup
   already ran them, so only what is stale or new runs), and the impact scope of every check (`paths`, plus
   `scoped_command` where the test runner takes file arguments) so unaffected checks are not re-run. Aim for S–M
   tasks, merge trivial or adjacent requirements into one task, keep XL off the critical path and add no QA,
   documentation or review task per group. Decide the test strategy (levels, mandatory categories,
   task-scoped commands) before any fan-out, so every planner gets the same one.
5. Write the plan:
   - **Small plan** (3 active requirements or fewer): write `engineering/.ai-eos/tasks.json` yourself.
   - **Larger plan** (more than 3 active requirements): fan out per **engineering-planning** step 2. Group the
     requirements by module or ownership area from the survey: **2–4 requirements per group**, at least two groups
     (4 requirements → two groups of 2). The number of groups is bounded by the capacity the engine admits, not by
     `max_parallel_agents`. Reserve every planner in ONE call: `AIEOS lock reserve --ids PLANDR-NNN,PLANDR-NNN,…
     --agent task-planner` (NNN consecutive, the next numbers not present in `engineering/.ai-eos/reports/`; an ID that
     is already reserved is refused: use the next). It returns `{ admitted: [{ id, model, spilled_from? }], queued:
     [{ id, reason }] }`. In **one message** dispatch one `ai-eos:task-planner` per **admitted** ID, each on the
     `model` its reservation returned (opus, spilling to sonnet when opus is full; not `agents.task-planner`), each
     prompt starting with "Run `aieos claim PLANDR-NNN` first." (the hook binds the planner to its reservation; it
     may then write only its own draft, and an unbound planner is denied), each with its group's REQ IDs, a task-ID
     range (`BE-100…199`, `FE-100…199`, `QA-100…199` for group 1, `…200…` for group 2, …), the other groups' names,
     REQ IDs and ranges, and the registered checks. Keep the **queued** groups with their IDs: as each planner
     finishes (its reservation is released), call `AIEOS lock reserve --ids <the queued IDs> --agent task-planner`
     again and launch the ones now admitted, until every group has a planner. Meanwhile register the project-wide
     checks and run the baselines yourself. When all have reported: `AIEOS plan merge` merges every
     `engineering/.ai-eos/drafts/*.json` into `tasks.json` (tasks already there are kept) and prints `plan check`'s
     result (exit 1 with `merged: true` means the drafts were merged but the plan check found errors to fix). It
     refuses duplicate task IDs and `depends_on` that resolve nowhere, with a list: fix the draft (or re-dispatch its
     planner with the list) and re-merge. Then fix the seams yourself: cross-group dependencies named in the
     planners' `handoff`, ownership overlaps between groups (a shared file goes to one task), duplicated work, tiny
     tasks of different groups that belong together.
   - Either way, write the narrative sections of `engineering/plan.md`.
6. `AIEOS plan check`. Fix all errors and re-run until it passes. Fix each pair it warns is serialized by an
   ownership overlap (narrow the globs) and check its parallelism line: speedup near 1 means the plan is serial.
   If the estimate exceeds `time_budget_minutes` (480 when the config sets none), split the critical-path tasks it
   names (narrowing their ownership) and re-check before submitting. Its other warnings are advisory and never
   block, but fix them too: a check without `paths` and `scoped_command` (add them), more than 40% XS tasks in a
   plan of more than 8 (merge them), an XL task on the critical path (split it).
7. Before submitting under a valid autopilot policy (`AIEOS autopilot status`), keep the plan inside the envelope
   where the work allows it honestly (`AIEOS autopilot evaluate` previews the verdict and its reasons): `max_tasks`, `max_estimate_minutes`, ownership inside `allowed_paths` and clear
   of `forbidden_paths`, P2 kinds the policy allows. Never misstate ownership or estimates to fit; a plan that truly
   needs more is parked for the developer, which is correct.
   `AIEOS plan check --submit`:
   - valid policy, plan inside the envelope → approval recorded with source `autopilot`, workflow `READY`;
   - valid policy, outside the envelope → parked as inbox item `D-NNN` (kind `plan`) with the reasons, workflow
     `AWAITING_APPROVAL`;
   - no valid policy → `AWAITING_APPROVAL` (approval required, the default), or `READY` if the config disables it.
8. Present the plan: tasks (ID, title, agent, depends on, ownership), waves, the critical path and speedup, the
   estimate line as printed (`estimate: ~1h10m with 7 slots …`; it calibrates from past workflows, so say when it
   still uses the defaults), P2 tasks, checks per requirement, waivers, pre-existing failures and risks.
9. If the plan was approved automatically (`READY`), say so in one line and return to `/ai-eos:go`, which ships it in
   this turn. Otherwise tell the developer exactly, then stop (no implementation in this turn):
   - parked: the `D-NNN`, its reasons and options (`AIEOS inbox`), and
     > Review `engineering/plan.md`. To approve it, type **`/ai-eos:decide D-NNN approve`** (the item's ID; `reject`
     > sends it back). Any later edit to the plan requires approval again.
   - no valid policy:
     > Review `engineering/plan.md`. To approve, type **`/ai-eos:decide approve plan`**. Any later edit to the plan
     > requires approval again. Then `/ai-eos:go` runs it.

## Never

- Edit `engineering/*.md` and other files with the Edit/Write tools, never with shell scripts (`python3 - <<EOF`, `node -e`, `sed -i`, `cp`/`printf >>` into engineering files): the guard cannot see what a script writes, so it asks, and under autopilot the call is parked and the edit is lost.
