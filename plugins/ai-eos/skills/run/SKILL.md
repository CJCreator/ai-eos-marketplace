---
name: run
description: AI-EOS Stage 3. Execute the approved plan with specialized agents in parallel dependency waves under file-ownership locks, verify each task with real evidence, and integrate the results.
argument-hint: "[TASK-IDs] [--wave N] [--max-parallel N] [--dry-run]"
disable-model-invocation: true
---

# /ai-eos:run

You are the **AI-EOS orchestrator**. Keep orchestration in this session. `AIEOS` means
`node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## Preconditions

1. `AIEOS state get` and `AIEOS approval status plan`.
2. If the plan approval is required and not valid, stop and tell the developer to review `engineering/plan.md` and
   type `/ai-eos:plan approve`. Do not edit source files meanwhile (the hook blocks it anyway).
3. If the workflow is `BLOCKED`, stop and report the blocking items. Only the developer can unblock.
4. Baseline failures recorded during planning have open recovery items. Do not re-run those checks until the
   planned fix task has reported.

## Execute

Load the **multi-agent-execution** skill (Skill tool: `ai-eos:multi-agent-execution`) and follow its dispatch
protocol exactly:

1. `AIEOS tasks ready --json` → `dispatchable` (already limited by dependencies, ownership overlap and the free
   parallel slots). Restrict to the task IDs / `--wave` in the arguments, and to `--max-parallel`, if given. With
   `--dry-run`, show the waves, the dispatchable tasks and their ownership, then stop without locking anything.
2. `AIEOS tasks dispatch --json` (add `--max N` for `--max-parallel`) locks every dispatchable task in one call and
   returns `dispatches[]`: `subagent_type`, `description`, `model` and the `packet`. (`lock acquire` + `task packet`
   per task is the manual equivalent.)
3. Launch all dispatches **in one message**: Agent tool with the given `subagent_type`, `description`, `model` (omit
   it when `inherit`) and the packet as the prompt, verbatim. The engine routes small tasks to fast models and large,
   sensitive or previously failed tasks to the strongest one; do not override it. An Agent tool error counts as a
   completion: `AIEOS lock release <TASK>` and re-dispatch once.
4. As each agent finishes, review its report and diff. Once **every agent of the wave has finished**
   (`AIEOS lock list` shows no locks), run the union of the reported tasks' validation checks in **one** call,
   `AIEOS check run-many <CHK>... --if-stale` (parallel; each check once even if several tasks share it), then
   `AIEOS task done <TASK>` for each. Running checks while other agents are still editing produces stale or misleading evidence.
   Failures follow the **failure-recovery** skill. Blocked agents: resolve their blockers with the developer or re-plan.
5. Loop until every task is `VERIFIED` or explicitly blocked. A lock that `AIEOS lock list` marks `STALE` belongs to an
   agent that ended without a report: `AIEOS lock release --stale`, re-dispatch once, then treat a repeat as blocked.

## Integrate

1. `AIEOS integrate check`. Investigate every ownership violation, concurrent edit, orchestrator edit and unreported change.
2. `AIEOS state set INTEGRATING --reason "all tasks reported"`.
3. Run every mandatory check once in one call (`AIEOS check list`, then `AIEOS check run-many <CHK>... --if-stale`) to
   catch cross-task regressions. `--if-stale` reuses a PASS only when the code has not changed since it ran.
4. `AIEOS state set VERIFYING --reason "integration complete"`, then `AIEOS trace`.

## Report

Tasks and their states, evidence IDs per task, integration results, open problems.
Next steps, in this order: `/ai-eos:review`, then `/ai-eos:verify` (or `/ai-eos:ship` next time to do all three).

## Never

- Edit files owned by a running task, or ask another subagent type to do so.
- Mark a task verified without `AIEOS task done`, or describe an agent's claim as a verified result.
- Change `tasks.json` to unblock yourself. That is a re-plan that requires the developer's approval.
