---
name: multi-agent-execution
description: AI-EOS procedure, used only inside an AI-EOS workflow (the project has engineering/.ai-eos/). Executes an approved plan through specialized subagents in a rolling, critical-path-first loop: ready-task selection, locks and file ownership, parallel dispatch with task packets, report review, per-task evidence-based verification, incremental review, integration checks and escalation. Used by the run stage of /ai-eos:go (Stage 3).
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

1. `aieos tasks ready --json` → `dispatchable`: ready tasks from **any** wave, highest critical-path `rank` first,
   filtered for dependencies, ownership overlap with running tasks, and the free parallel slots after subtracting
   running locks. `blocked_by_overlap` lists ready tasks held back by an overlap.
2. `aieos tasks dispatch --json`: locks every dispatchable task and returns `dispatches[]` (`subagent_type`,
   `description`, `model`, `prompt`, `packet`, `rank`, `critical`). Manual equivalent: `lock acquire <TASK>` + `task packet <TASK>`.
3. Launch every dispatch **in one message** with the Agent tool: the given `subagent_type`, `description`, `model`
   (omit when `inherit`), `prompt: <the dispatch's prompt, verbatim>`. The prompt is a short pointer (the agent runs
   `aieos claim <ID>`, then `aieos task packet <ID>` and follows it); with `packet_delivery: "inline"` it is the
   whole packet (`packet`).
4. Agents may run in the background; wait for completion notifications rather than polling. The SubagentStop hook
   validates each report and moves the task to `REPORTED`, `BLOCKED` or `FAILED`, then releases the lock.
5. **Once per wake**, however many agents finished: `aieos tasks settle --json`. It returns at once. The low-risk REPORTED
   tasks (complexity up to `settle.max_complexity`; from `settle.agent_tests_from` a passing agent test run is also
   required) are verified by a background batch (one shared check run, then `task done` for each whose checks pass). When a
   batch runs and no agent does, `aieos tasks settle --wait --json` in a background Bash call. The result lists `settled`,
   `needs_attention` (with reasons and an `attribution`) and `skipped`. P2 and `critical` tasks come back
   `review_required` and get a code-review slice before the gate. Each `needs_attention` task gets the usual orchestrator
   procedure: read its report (`aieos task show <TASK>`), **inspect the actual diff** of its files, run its checks
   (see the protocol), then `aieos task done <TASK>`; check failures go to recovery. A task is verified only by
   `task done` (settle calls the same core); an agent's "completed" is a claim, not proof. A PASS counts only when it
   started after the task's last write (a PASS that began before it is stale).
6. Refill: `aieos tasks dispatch --json` again and launch the new dispatches in one message.
7. Check failures by attribution: `real` → the `failure-recovery` skill. `concurrent`: the check ran while running tasks
   that own files under its `paths` (any running task when it has none) were editing. No recovery item, no attempt;
   re-run it after the `attributed_tasks` report. `environment`: an inbox item for the developer (`aieos inbox`). `flaky`:
   one retry; a repeat FAIL is `real`. Blocked agents: read their blockers; resolve them with the developer or re-plan (a plan
   change requires re-approval).
8. When `aieos review pending --json` reports `due` (8 or more VERIFIED tasks pending review, or at once when a P2,
   `critical` or `review_required` task is pending) or slots would
   otherwise sit idle: reserve each reviewer's ID (`aieos lock reserve --ids REVIEW-NNN,SEC-NNN --agent code-reviewer`
   for code, the same for `security-engineer`; reviewers count against the per-model caps), launch only the admitted
   IDs on the `model` returned (re-reserve the queued ones after a SubagentStop), in one message, each prompt starting with
   "Run `aieos claim <ID>` first.": background `ai-eos:code-reviewer` (`REVIEW-NNN`) on
   `aieos review pending --kind code --json` and `ai-eos:security-engineer` (`SEC-NNN`) on `--kind security`
   (`needed: false` means mark it with `--reason skipped-low-risk`), skipping one whose lists are empty. After its findings are handled:
   `aieos review mark <TASK>... --kind code|security --reviewer REVIEW-NNN|SEC-NNN`.
9. If a completion notification never comes and `aieos lock list` marks the lock `STALE`: `aieos lock release --stale`
   and re-dispatch once.
10. A lock marked `OVERDUE` (past `overdue_factor` × its estimate; `overdue[]` in `tasks ready --json`): never wait
    silently. Read the agent's output and `aieos events list --type tool --last 30`. Stuck or looping → stop it,
    `aieos lock release <TASK>`, re-dispatch once with a narrower packet; a second overrun → `BLOCKED` or a re-plan
    that splits the task. Still progressing → say so and keep it.
11. Repeat until no tasks remain. Then `aieos integrate check`, `aieos state set INTEGRATING`, run every mandatory
    check once on a quiet tree (no locks) with `aieos check run-many … --if-stale` (Bash `timeout: 600000`) (`aieos check affected
    --since-pass` shows which ones the changes reach; the others reuse a path-fresh PASS; scoped runs are never
    reused), and `aieos state set VERIFYING`.

`verification: "wave"` or `scheduling: "waves"` in the config restores the 1.5.0 barrier: dispatch wave by wave and
run step 5's checks only when `aieos lock list` is empty.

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
- Every task's validation checks have PASS evidence newer than its report (full tree, `concurrent` scoped,
  path-fresh for a check with `paths`, or a scoped `--files` run covering the task's matching files).
- Every mandatory check passed on a quiet tree during integration.

## Failure handling

- Agent stopped without a valid report (task still `IN_PROGRESS`, `report_invalid`): `aieos lock release <TASK>`,
  then `aieos lock acquire <TASK>` and re-dispatch once with the packet plus the error. A second failure →
  `aieos task set <TASK> BLOCKED --reason …` and escalate.
- Report status `partial`: the task cannot be verified. Re-dispatch it once to finish (re-acquire the lock). Its new
  packet shows the previous attempt's covered work, so the agent does not redo it. Or re-plan the remainder.
- Report status `failed` (task `FAILED`): read its blockers and output. Re-dispatch at most once with that context;
  otherwise mark it `BLOCKED` and escalate. There is no check failure to recover yet.
- Claim refused or ownership denial: the plan's ownership is wrong. Re-plan instead of widening edits ad hoc.
- Approval invalidated mid-run (plan edited): stop dispatching; ask the developer to review and re-approve.
