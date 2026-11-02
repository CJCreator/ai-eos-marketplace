---
name: plan
description: AI-EOS Stage 2. Create an executable, dependency-ordered task plan with agent assignments, file ownership and validation commands, validated by the engine and submitted for human approval. `approve` records the developer's approval; `status` shows it.
argument-hint: "[REQ-IDs to scope] | approve | status"
disable-model-invocation: true
---

# /ai-eos:plan

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## If the first argument is `approve`

The developer typed this command. The AI-EOS hook has **already** recorded the approval, or refused it,
deterministically, before you read this. Your only job:

1. Run `AIEOS approval status plan` and report its output verbatim (including any refusal reason).
2. If approved, say that `/ai-eos:ship` (run → review → verify) or `/ai-eos:run` executes the plan. Do not modify any file.

Never try to record, repeat, simulate or work around an approval yourself.

## If the first argument is `status`

Run `AIEOS approval status` and `AIEOS state get`; report; stop.

## Otherwise: create or revise the plan

1. `AIEOS state get`, then enter `PLANNING` legally:
   - `PLANNING`: continue. `DRAFT`: stop and ask the developer to run `/ai-eos:analyze` first (you cannot start it).
   - `AWAITING_APPROVAL` or `COMPLETED`: confirm with the developer (it invalidates any approval), then
     `AIEOS state set PLANNING --reason "re-plan: <why>"`. For a **new** feature after `COMPLETED`, use
     `/ai-eos:analyze` instead: it archives the finished workflow first.
   - `READY`, `IN_PROGRESS`, `INTEGRATING`, `VERIFYING`, `RECOVERING`: confirm with the developer and check that
     `AIEOS lock list` shows no running tasks. Then `AIEOS state set AWAITING_APPROVAL --reason "re-plan"` followed
     by `state set PLANNING`.
   - `BLOCKED`: stop. The developer types `/ai-eos:verify unblock PLANNING <reason>`.
2. Read `requirements.md`, `repo-analysis.md`, `architecture.md`, `risks.md`, `ai-eos.config.json` and any existing
   `engineering/.ai-eos/tasks.json` (keep IDs of unchanged tasks).
3. Scoping with REQ IDs in the arguments: the engine requires every active requirement to be covered. Ask the
   developer to confirm deferring the others, then set their `Status` to `deferred` in `requirements.md`.
4. Load the **engineering-planning** and **test-strategy** skills (Skill tool: `ai-eos:engineering-planning`,
   `ai-eos:test-strategy`) and follow them: decomposition, ownership, dependencies, task-scoped validation or waivers,
   project-wide checks (`AIEOS check add`), baselines, and the impact scope of every check (`paths`, plus
   `scoped_command` where the test runner takes file arguments) so unaffected checks are not re-run. Decide the test strategy (levels, mandatory categories,
   task-scoped commands) before any fan-out, so every planner gets the same one.
5. Write the plan:
   - **Small plan** (about 6 active requirements or fewer, one or two modules): write
     `engineering/.ai-eos/tasks.json` yourself.
   - **Larger plan:** fan out per **engineering-planning** step 2. Group the requirements by module or ownership area
     from the survey (3–6 requirements per group, at most `max_parallel_agents` groups). Reserve each planner's ID
     first, one call each: `AIEOS lock reserve PLANDR-NNN --agent task-planner` (NNN consecutive, the next numbers
     not present in `engineering/.ai-eos/reports/`; a refused reservation means the ID is taken: use the next). Then
     in **one message** dispatch one `ai-eos:task-planner` per group (`model` from `AIEOS config models --json`,
     `agents.task-planner`, omitted when `inherit`), each prompt starting with "Run `aieos claim PLANDR-NNN` first."
     (the hook binds the planner to its reservation; it may then write only its own draft, and an unbound planner is
     denied), each with its group's REQ IDs, a task-ID range (`BE-100…199`,
     `FE-100…199`, `QA-100…199` for group 1, `…200…` for group 2, …), the other groups' names, REQ IDs and ranges,
     and the registered checks. Meanwhile register the project-wide checks and run the baselines yourself. When all
     have reported: `AIEOS plan merge` merges every `engineering/.ai-eos/drafts/*.json` into `tasks.json` (tasks
     already there are kept) and prints `plan check`'s result (exit 1 with `merged: true` means the drafts were merged
     but the plan check found errors to fix). It refuses duplicate task IDs and `depends_on` that
     resolve nowhere, with a list: fix the draft (or re-dispatch its planner with the list) and re-merge. Then fix
     the seams yourself: cross-group dependencies named in the planners' `handoff`, ownership overlaps between
     groups (a shared file goes to one task), duplicated work.
   - Either way, write the narrative sections of `engineering/plan.md`.
6. `AIEOS plan check`. Fix all errors and re-run until it passes. Fix each pair it warns is serialized by an
   ownership overlap (narrow the globs) and check its parallelism line: speedup near 1 means the plan is serial.
   If `time_budget_minutes` is set and the estimate exceeds it, split the critical-path tasks it names (narrowing
   their ownership) and re-check before submitting.
7. `AIEOS plan check --submit`. With approval required (default), the workflow moves to `AWAITING_APPROVAL`; if the
   config disables approval, to `READY`.
8. Present the plan: tasks (ID, title, agent, depends on, ownership), waves, the critical path and speedup, the
   estimate line as printed (`estimate: ~1h10m with 7 slots …`; it calibrates from past workflows, so say when it
   still uses the defaults), P2 tasks, checks per requirement, waivers, pre-existing failures and risks.
9. If awaiting approval, tell the developer exactly:
   > Review `engineering/plan.md`. To approve, type **`/ai-eos:plan approve`**. Any later edit to the plan requires approval again.

   Then stop. Do not start implementation in this turn.
