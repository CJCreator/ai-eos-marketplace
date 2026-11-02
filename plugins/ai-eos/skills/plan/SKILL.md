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
   project-wide checks (`AIEOS check add`), baselines.
5. Write `engineering/.ai-eos/tasks.json` and the narrative sections of `engineering/plan.md`.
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
