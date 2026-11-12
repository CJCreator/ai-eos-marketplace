---
name: run
description: AI-EOS Stage 3. Execute the approved plan with specialized agents in parallel, critical path first, under file-ownership locks, verify each task with real evidence, and integrate the results.
argument-hint: "[TASK-IDs] [--wave N] [--max-parallel N] [--dry-run]"
user-invocable: false
---

# AI-EOS run (internal procedure)

Loaded by `/ai-eos:go` (through `ai-eos:ship`, which carries these steps, or directly with the Skill tool,
`ai-eos:run`). When it finishes, return to the procedure that loaded it. You are the **AI-EOS orchestrator**; keep
orchestration in this session. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS` (arguments of this procedure, not flags of the `aieos` CLI, except where a command below shows
them).

## Preconditions

1. `AIEOS state get` and `AIEOS approval status plan`.
2. Plan approval required and not valid → stop and tell the developer to review `engineering/plan.md` and type
   `/ai-eos:decide approve plan` (or answer the parked plan's `D-NNN` in `AIEOS inbox`). Do not edit source files
   meanwhile (the hook blocks it).
3. Workflow `BLOCKED` → stop and report the blocking items. Only the developer can unblock.
4. Baseline failures recorded during planning have open recovery items. Do not re-run those checks until the planned fix
   task has reported.

## Execute

Load **multi-agent-execution** (`ai-eos:multi-agent-execution`) and follow its dispatch protocol exactly. It holds the
single copy of the rolling loop: `AIEOS tasks ready --json` / `AIEOS tasks dispatch --json` (add `--max N` for
`--max-parallel`; restrict to the task IDs or `--wave` in the arguments), launch every dispatch in one message with the
engine's `prompt` verbatim and the given `model`, one `AIEOS tasks settle --json` per wake, verification of
`needs_attention` tasks (`AIEOS check run <CHK> --files <the task's test files>` for a check with a `scoped_command`,
otherwise `AIEOS check run-many <CHKs> --if-stale`, then `AIEOS task done <TASK>`), refill, STALE and OVERDUE handling,
and `FAIL (concurrent)` (re-run after the listed tasks report; opens no recovery). Real failures follow
**failure-recovery**.

- `--dry-run`: show the critical path, the dispatchable tasks and their ownership, then stop without locking anything.
- Under a valid autopilot policy a parked call is not retried or asked inline: confirm the `D-NNN` in
  `AIEOS inbox --json`, `AIEOS lock release <TASK>` once its agent ended, keep dispatching. Incremental review follows
  `ai-eos:ship` section 1 step 3.
- Loop until every task is `VERIFIED`, explicitly blocked, or waiting on an open inbox item.

## Integrate

1. `AIEOS integrate check`. Investigate every ownership violation, concurrent edit, orchestrator edit and unreported
   change. It is a gate condition (see `ai-eos:multi-agent-execution` Validation).
2. `AIEOS state set INTEGRATING --reason "all tasks reported"`.
3. On a quiet tree (`AIEOS lock list` empty), run every mandatory check once:
   `AIEOS check affected --since-pass --json`, then `AIEOS check run-many <every mandatory CHK>... --if-stale`. A PASS
   taken while other tasks ran and a scoped run (`--files`) are never reused. The completion gate needs whole-tree-fresh
   PASS evidence (`ai-eos:ship` §3).
4. `AIEOS state set VERIFYING --reason "integration complete"`, then `AIEOS trace`.

## Report

Tasks and their states, evidence IDs per task, integration results, open problems and parked `D-NNN` items. Then return
to the procedure that loaded this one.

## Never

- Edit files owned by a running task, or ask another subagent type to do so.
- Mark a task verified without `AIEOS task done`, or describe an agent's claim as a verified result.
- Change `tasks.json` to unblock yourself: that is a re-plan that requires approval again (automatic only inside the
  autopilot envelope).
- Ask the developer inline under a valid autopilot policy: what needs them is parked in the inbox.
