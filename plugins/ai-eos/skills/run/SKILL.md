---
name: run
description: AI-EOS Stage 3. Execute the approved plan with specialized agents in parallel, critical path first, under file-ownership locks, verify each task with real evidence, and integrate the results.
argument-hint: "[TASK-IDs] [--wave N] [--max-parallel N] [--dry-run]"
user-invocable: false
---

# AI-EOS run (internal procedure)

Loaded by `/ai-eos:go` (through `ai-eos:ship`, or directly with the Skill tool, `ai-eos:run`); the developer no longer
types it. When it finishes, return to the procedure that loaded it.

You are the **AI-EOS orchestrator**. Keep orchestration in this session. `AIEOS` means
`node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## Preconditions

1. `AIEOS state get` and `AIEOS approval status plan`.
2. If the plan approval is required and not valid, stop and tell the developer to review `engineering/plan.md` and
   type `/ai-eos:decide approve plan` (or answer the parked plan's `D-NNN` in `AIEOS inbox`). Do not edit source files meanwhile (the hook blocks it anyway).
3. If the workflow is `BLOCKED`, stop and report the blocking items. Only the developer can unblock.
4. Known baseline failures (recorded at setup with `AIEOS check baseline <CHK>`) are not recovery items and have no
   fix task. Do not re-run those checks to make them pass.

## Execute

Load the **multi-agent-execution** skill (Skill tool: `ai-eos:multi-agent-execution`) and follow its dispatch
protocol exactly:

1. `AIEOS tasks ready --json` → `dispatchable` (ready tasks from any wave, critical path first, already limited by
   dependencies, ownership overlap and the free parallel slots; `blocked_by_overlap` names tasks held back by a
   running task's ownership). Restrict to the task IDs / `--wave` in the arguments, and to `--max-parallel`, if given.
   With `--dry-run`, show the critical path, the dispatchable tasks and their ownership, then stop without locking anything.
2. `AIEOS tasks dispatch --json` (add `--max N` for `--max-parallel`) locks every dispatchable task in one call and
   returns `dispatches[]`: `subagent_type`, `description`, `model`, `rank`, `critical`, the `prompt` and the `packet`.
   (`lock acquire` + `task packet` per task is the manual equivalent.)
3. Launch all dispatches **in one message**: Agent tool with the given `subagent_type`, `description`, `model` (omit
   it when `inherit`) and the engine's `prompt`, verbatim. By default the `prompt` is a short pointer: the agent runs
   `aieos claim <ID>` and then `aieos task packet <ID>` itself, so you do not retype the packet. With
   `packet_delivery: "inline"` in the config the `prompt` is the whole packet (use `packet` if a response has no
   `prompt`). The engine routes small tasks to fast models and large, sensitive or previously failed tasks to the
   strongest one; do not override it. An Agent tool error counts as a completion: `AIEOS lock release <TASK>` and
   re-dispatch once.
4. **Rolling loop, no wave barrier, one settle per wake.** Wait for completion notifications. On each wake, however
   many agents finished:
   1. `AIEOS tasks settle --json` once. It returns at once. The eligible REPORTED tasks (complexity up to
      `settle.max_complexity`, default L; not P2, not `critical` priority, no open recovery item, every recorded change inside
      `files_owned`, no open blocker finding; from `settle.agent_tests_from`, default L, a passing agent test run is also
      required) are verified by a background batch: each runs its checks once together (`check run-many --if-stale`) and
      `task done` is called for each task whose checks all PASS. P2 and `critical` tasks come back `review_required` and get a
      code-review slice before the gate (step 5). Result: `batch` (its SB-N id), `needs_attention[]` (`task_id`, `reasons`,
      `failed_checks`, `attribution`) and `skipped[]` (waiting for a dependency; the next settle takes them). `--dry-run`
      shows the decision only. With `settle.async: false` the batch runs in the foreground and the result is final.
      When a batch is running and no agent is still running, run `AIEOS tasks settle --wait --json` in a background Bash
      call and continue dispatching when it returns; do not block the session on it.
   2. Handle each `needs_attention` entry by its `attribution` (the reason is in `attribution_reason`):
      - `real`: a task that really fails. Use the **failure-recovery** skill.
      - `concurrent`: the run overlapped running tasks that own files under the check's `paths` (any running task when it
        declares none), so it may reflect their half-finished work. Opens no recovery item and counts no attempt. Re-run
        that check with `AIEOS check run-many <CHK> --if-stale` after the `attributed_tasks` report; a repeat past
        `settle.concurrent_fail_limit` is treated as `real`.
      - `environment`: the failure is outside the code (a missing tool, a network or service fault). Open an inbox item
        (`AIEOS inbox`) for the developer; do not change the code for it.
      - `flaky`: run the check once more (`AIEOS check run <CHK>`); a PASS on the retry clears the item (`flaky_retry`
        records it), a second FAIL is `real`.
      For a task with a risk-tier reason (P2, critical, L/XL, outside ownership, blocker, spilled) read the report and the
      diff first. Then verify the cheapest valid way and `AIEOS task done <TASK>`:
      - the check has a `scoped_command` and `test_glob` or `coverage_map` (`AIEOS check list --json`):
        `AIEOS check run <CHK> --for-task <TASK>` runs only the tests that cover the task's changed files. Use it in place of
        hand-picked files. `task done` accepts it when those tests cover every changed file of the task that falls under the
        check's `paths`; otherwise it names the missing files: add them and re-run.
      - no `scoped_command`: `AIEOS check run-many <its CHKs> --if-stale` (one call for all of them).
      Other agents may still be running: the evidence records them and `task done` accepts a PASS whose tree is
      unchanged outside their ownership.
   3. Check failures that settle returns are yours to recover; settle opens nothing. Only an attribution of `real` enters
      the **failure-recovery** skill.
   4. `AIEOS tasks dispatch --json` again and launch the new dispatches in one message to refill the free slots.
   Real failures follow the **failure-recovery** skill.
   - **Parked.** Under a valid autopilot policy a guard ask outside the envelope is denied with "parked as D-NNN"
     and the agent reports `blocked` with that ID in `blockers`. Do not retry the call another way and do not ask
     inline: `AIEOS lock release <TASK>` once its agent ended, leave the item in the inbox (`AIEOS inbox`), and keep
     dispatching: `tasks dispatch` skips tasks blocked by open items. An answered item releases the task; it
     becomes dispatchable again.
5. **Incremental review.** When `AIEOS review pending --json` reports `due` (8 or more VERIFIED tasks pending review,
   `review.min_pending`; or at once when a P2, `critical` or `review_required` task is pending, `review_required[]`) or agent slots would otherwise sit idle, dispatch the background reviewers (see below).
   Reviewers count against the per-model caps and the overall ceiling like any agent: reserve them with
   `AIEOS lock reserve --ids … --agent …`, launch only the admitted IDs on the `model` it returns, and reserve the
   queued ones again after a SubagentStop. Keep dispatching tasks while they run.
6. Loop until every task is `VERIFIED`, explicitly blocked, or waiting on an open inbox item. A lock that `AIEOS lock list` marks `STALE` belongs to an
   agent that ended without a report: `AIEOS lock release --stale`, re-dispatch once, then treat a repeat as blocked.
7. **Overdue.** A lock marked `OVERDUE` (`AIEOS lock list`; `overdue[]` in `AIEOS tasks ready --json`) has run longer
   than `overdue_factor` × its estimate. Never wait silently: look at the agent's output and its recent tool events
   (`AIEOS events list --type tool --last 30`). Still making progress → tell the developer and keep it. Stuck or
   looping → stop it, `AIEOS lock release <TASK>`, and re-dispatch once with a narrower packet (what is done, what is
   left, the loop to avoid). A second overrun → `AIEOS task set <TASK> BLOCKED --reason …` or a re-plan that splits it.

With `verification: "wave"` (or `scheduling: "waves"`) in `engineering/ai-eos.config.json`, keep the 1.5.0 barrier:
run the checks and `task done` (that is, `tasks settle`) only when `AIEOS lock list` is empty, and every FAIL is a real failure.

### Incremental review

Two kinds, tracked separately: `AIEOS review pending --kind code --json` and `AIEOS review pending --kind security --json`,
each → `pending[]` (VERIFIED tasks never reviewed for that kind or changed since, with their files) and `unowned[]`
(changed files no task owns). Reserve each reviewer's ID (`AIEOS lock reserve REVIEW-NNN --agent code-reviewer`,
`AIEOS lock reserve SEC-NNN --agent security-engineer`, one call each), then in one message dispatch in the background
`ai-eos:code-reviewer` (`REVIEW-NNN`) on the code list and `ai-eos:security-engineer` (`SEC-NNN`) on the security
list (only while at least two tasks are still to be dispatched or verified; otherwise leave the review to the final stage,
which covers every unreviewed task, and never end a turn with a reviewer still running), each prompt starting with "Run `aieos claim <ID>` first.", `model` from
`AIEOS config models --review --json`; skip a reviewer whose lists are both empty. When one reports, handle its
findings as the review procedure does (confirm, correct inside the owning task, `task done`, `finding resolve`), then
`AIEOS review mark <TASK>... --kind code --reviewer REVIEW-NNN` (or `--kind security --reviewer SEC-NNN`). `review mark`
takes only VERIFIED tasks and refuses the whole call if one is not.

## Integrate

1. `AIEOS integrate check`. Investigate every ownership violation, concurrent edit, orchestrator edit and unreported change.
2. `AIEOS state set INTEGRATING --reason "all tasks reported"`.
3. On a quiet tree (`AIEOS lock list` empty), run every mandatory check once in one call to catch cross-task
   regressions: `AIEOS check affected --since-pass --json` shows which checks the changes reach, then
   `AIEOS check run-many <every mandatory CHK>... --if-stale` (Bash `timeout: 600000`) re-runs those and reuses the others' PASS. It reuses a
   full-command PASS only when its code is unchanged: the whole tree, or the files under the check's `paths`
   (path-fresh). A PASS taken while other tasks ran, and a scoped run (`--files`), are never reused: the full
   command runs.
4. `AIEOS state set VERIFYING --reason "integration complete"`, then `AIEOS trace`.

## Several features at once

This command drives the workflow of the checkout it runs in. A second feature runs in its own git worktree, with
its own workflow: `AIEOS worktree new <name>` (from this checkout), then a Claude Code session in the printed path
running `/ai-eos:go <request>` there (`/ai-eos:go --worktree <name> <request>` creates it). `AIEOS worktree list` (from the main checkout) shows every feature's state and
progress. Never edit files of another worktree from this session; the guard treats them as outside the project. See
the developer guide, Worktrees.

## Report

Tasks and their states, evidence IDs per task, integration results, open problems and parked `D-NNN` items.
Then return to the procedure that loaded this one: review (`ai-eos:review`, each reviewer on its own
`review pending --kind …`), then verify (`ai-eos:verify`).

## Never

- Edit `engineering/*.md` and other files with the Edit/Write tools, never with shell scripts (`python3 - <<EOF`, `node -e`, `sed -i`, `cp`/`printf >>` into engineering files): the guard cannot see what a script writes, so it asks, and under autopilot the call is parked and the edit is lost.
- Edit files owned by a running task, or ask another subagent type to do so.
- Mark a task verified without `AIEOS task done`, or describe an agent's claim as a verified result.
- Change `tasks.json` to unblock yourself. That is a re-plan that requires approval again (automatic only inside the
  autopilot envelope).
- Ask the developer inline under a valid autopilot policy: what needs them is parked in the inbox.
