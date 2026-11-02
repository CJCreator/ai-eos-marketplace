---
name: status
description: AI-EOS status at any time. Shows the workflow state, plan approval, ETA, task states and locks (including stale and overdue ones), ready tasks, latest check verdicts, open recovery items and findings, release status and where the time went. Touches no source file, lock or approval.
argument-hint: "[--timing] [--trace]"
disable-model-invocation: true
---

# /ai-eos:status

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.
This command changes no source file, lock or approval. (The engine refreshes `progress.md` and may move a workflow
whose approval lapsed back to `AWAITING_APPROVAL`; report that if it happens.)

Arguments: `$ARGUMENTS`

## Steps

1. `AIEOS state get` (state, the progress percent of the plan and, while running, the estimated time left:
   `progress.eta_ms` in `--json`) and `AIEOS approval status`. Without a
   workspace, say so and suggest `/ai-eos:analyze`.
2. `AIEOS tasks ready --json` (ready tasks, free parallel slots, routed models, critical path, `blocked_by_overlap`)
   and `AIEOS lock list` (locks, idle time, `STALE` and `OVERDUE` markers; `overdue[]` in `tasks ready --json`).
   `AIEOS review status --kind code` and `--kind security` (tasks reviewed incrementally).
3. `AIEOS check list`, `AIEOS recovery list`, `AIEOS finding list`.
4. With `--timing`: `AIEOS report timing --tokens` (time per stage, agent and check; tokens and cost per workflow,
   agent and task; the **Concurrency per stage** table: wall time, agent-busy time, average and peak agents running,
   orchestrator-only time, and a `serial` flag). With `--trace`: `AIEOS trace`.
5. `AIEOS worktree list` when this is the main checkout and features run in worktrees: each registered worktree's
   branch, workflow state, progress percent, ETA and path (`missing` when its directory is gone). It only reads.
   Status of one feature's workflow comes from a session in that worktree.
6. When something looks stuck or you need what just happened: `AIEOS events tail` (the last events of the run:
   dispatches, reports, checks, prompts, tool activity).

## Report (short, in this order)

- Workflow state, the progress percent, the ETA while running (`~38m left`), and what it means for the developer (for example `AWAITING_APPROVAL`: type `/ai-eos:plan approve`;
  `BLOCKED`: `/ai-eos:verify reopen REC-NNN <reason>` or `unblock`).
- Tasks by state; stale locks with the exact command to release them (`AIEOS lock release --stale`); overdue tasks
  (running past `overdue_factor` × estimate) with how long they have run.
- Latest check verdicts with evidence IDs; failing checks (a `FAIL (concurrent)` is a pending re-run, not a failure)
  and open recovery items with attempts used.
- Open blocker/major findings.
- Release status when started.
- Other features in worktrees, one line each (`auth  IN_PROGRESS 64 %  ~20m left  ../repo-aieos-auth`); a COMPLETED
  one whose branch is merged can be removed with `AIEOS worktree remove <name>`.
- With `--timing`: the concurrency table. For each stage flagged `serial` (agents dispatched, but on average fewer than
  1.5 running, or more than half the stage with no agent running), say why (one analyst on a large repo, a plan
  written without planners, a chain of dependent tasks, ownership overlaps, checks or reviews waiting for each other)
  and how to widen it next time (shards, planner fan-out, narrower ownership, split critical-path tasks, more slots).
- The single next command to type.
