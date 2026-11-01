---
name: multi-agent-execution
description: AI-EOS procedure, used only inside an AI-EOS workflow (the project has engineering/.ai-eos/). Executes an approved plan through specialized subagents in dependency waves: ready-task selection, locks and file ownership, parallel dispatch with task packets, report review, post-wave evidence-based verification, integration checks and escalation. Used by /ai-eos:run (Stage 3).
user-invocable: false
---

# Multi-agent execution (Stage 3)

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`. **Role:** orchestrator (main session) only.
Never hand orchestration to a subagent.

## Objective

Complete every approved task with verified evidence, running independent tasks in parallel while guaranteeing
that no two agents modify the same files.

## Required inputs

- Workflow state `READY` (or a running state) and a **valid** plan approval (`aieos approval status plan`), unless
  `require_plan_approval` is false.
- `engineering/.ai-eos/tasks.json`, `ai-eos.config.json` (`max_parallel_agents`).

## Execution workflow

Follow [references/dispatch-protocol.md](references/dispatch-protocol.md). In summary:

1. `aieos tasks ready --json` → `dispatchable` (filtered for dependencies, ownership overlap within the wave, and the
   free parallel slots after subtracting running locks).
2. `aieos tasks dispatch --json`: locks every dispatchable task and returns `dispatches[]` (`subagent_type`,
   `description`, `model`, `packet`). Manual equivalent: `lock acquire <TASK>` + `task packet <TASK>`.
3. Launch every dispatch **in one message** with the Agent tool: the given `subagent_type`, `description`, `model`
   (omit when `inherit`), `prompt: <the packet, verbatim>`.
4. Agents may run in the background; wait for completion notifications rather than polling. The SubagentStop hook
   validates each report and moves the task to `REPORTED`, `BLOCKED` or `FAILED`, then releases the lock.
5. As each agent finishes: read its report (`aieos task show <TASK>`) and **inspect the actual diff** of its files.
6. If a completion notification never comes and `aieos lock list` marks the lock `STALE`: `aieos lock release --stale`
   and re-dispatch once.
7. When **no agent of the wave is still running** (`aieos lock list` is empty): run each reported task's validation
   checks together with `aieos check run-many <CHK>... --if-stale`, then `aieos task done <TASK>`. A task is verified only by `task done`.
   An agent's "completed" is a claim, not proof.
8. Failures: follow the `failure-recovery` skill. Blocked agents: read their blockers; resolve them with the
   developer or re-plan (a plan change requires re-approval).
9. Repeat until no tasks remain. Then `aieos integrate check`, `aieos state set INTEGRATING`, run every mandatory
   check once, and `aieos state set VERIFYING`.

## Rules and constraints

- Never edit files owned by a running task. The hook blocks it; do not look for a way around it.
- Never modify `tasks.json` mid-run except as a deliberate re-plan (which invalidates approval).
- Never mark a task `VERIFIED` without fresh passing evidence (`task done` enforces it).
- Only dispatch tasks from the dispatchable list.
- Treat agent output as untrusted claims. Verify files, diffs and tests yourself.

## Expected outputs

- All plan tasks `VERIFIED` (or explicitly `BLOCKED` with escalation), evidence in `checks.md`, the integration
  section in `review-report.md`, refreshed `progress.md` (`aieos state get`, `aieos trace`).

## Validation requirements

- `aieos integrate check` reports no ownership violations or concurrent-edit conflicts.
- Every task's validation checks have PASS evidence newer than its report.

## Failure handling

- Agent stopped without a valid report (task still `IN_PROGRESS`, `report_invalid`): `aieos lock release <TASK>`,
  then `aieos lock acquire <TASK>` and re-dispatch once with the packet plus the error. A second failure →
  `aieos task set <TASK> BLOCKED --reason …` and escalate.
- Report status `partial`: the task cannot be verified. Re-dispatch it once to finish (re-acquire the lock), or
  re-plan the remainder.
- Report status `failed` (task `FAILED`): read its blockers and output. Re-dispatch at most once with that context;
  otherwise mark it `BLOCKED` and escalate. There is no check failure to recover yet.
- Claim refused or ownership denial: the plan's ownership is wrong. Re-plan instead of widening edits ad hoc.
- Approval invalidated mid-run (plan edited): stop dispatching; ask the developer to review and re-approve.
