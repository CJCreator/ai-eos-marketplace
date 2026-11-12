---
name: status
description: AI-EOS status at any time. Shows the workflow state, the decisions waiting in the inbox, the autopilot policy and envelope, plan approval, ETA, task states and locks (including stale and overdue ones), ready tasks, latest check verdicts, open recovery items and findings, release status and where the time went. Touches no source file, lock or approval.
argument-hint: "[--timing] [--trace]"
disable-model-invocation: true
model: haiku
allowed-tools: Bash, Read
---

# /ai-eos:status

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.
This command changes no source file, lock or approval. (The engine refreshes `progress.md` and may move a workflow
whose approval lapsed back to `AWAITING_APPROVAL`; report that if it happens.)

Arguments: `$ARGUMENTS`

## Steps

1. `AIEOS state get` (state, the progress percent of the plan and, while running, the estimated time left:
   `progress.eta_ms` in `--json`) and `AIEOS approval status`. Without a
   workspace, say so and suggest `/ai-eos:setup`.
2. `AIEOS inbox` (open decisions: `D-NNN`, kind, summary, options with the recommended one, what each blocks; in the
   main checkout with features in worktrees, `AIEOS inbox --all-features`, items marked `[auth] D-002 …`) and
   `AIEOS autopilot status --json` (valid, invalid with the reason, or absent). `reason: changed_since_approval`
   means the block changed after the approval `approval_id` (`approved_at`); `changed[]` lists the field-level
   differences (`+ allowed_paths: lib/**`, `- forbidden_paths: …`, `~ max_tasks: 12 → 18`). When a policy exists, read
   `engineering/ai-eos.config.json → autopilot` for the envelope summary: allowed and forbidden paths, `p2` (kinds, ecosystems,
   `dependency_allowlist`), `enabled`, `max_tasks`/`max_estimate_minutes`, recovery budgets, `commit`, `questions.ask`.
3. `AIEOS tasks ready --json` (ready tasks, free parallel slots, routed models, critical path, `blocked_by_overlap`)
   and `AIEOS lock list` (locks, idle time, `STALE` and `OVERDUE` markers; `overdue[]` in `tasks ready --json`).
   `AIEOS review status --kind code` and `--kind security` (tasks reviewed incrementally).
4. `AIEOS check list`, `AIEOS recovery list`, `AIEOS finding list`.
5. With `--timing`: `AIEOS report timing --tokens` (time per stage, agent and check; tokens and cost per workflow,
   agent and task; the **Concurrency per stage** table: wall time, agent-busy time, average and peak agents running,
   orchestrator-only time, and a `serial` flag). With `--trace`: `AIEOS trace`.
6. `AIEOS worktree list` when this is the main checkout and features run in worktrees: each registered worktree's
   branch, workflow state, progress percent, ETA and path (`missing` when its directory is gone). It only reads.
   Status of one feature's workflow comes from a session in that worktree.
7. When something looks stuck or you need what just happened: `AIEOS events tail` (the last events of the run:
   dispatches, reports, checks, prompts, tool activity).

## Report (short, in this order)

- Workflow state, the progress percent, the ETA while running (`~38m left`), and what it means for the developer (for
  example `AWAITING_APPROVAL`: the parked plan's `/ai-eos:decide D-NNN <option>`, or `/ai-eos:decide approve plan`
  without a policy; `BLOCKED`: `/ai-eos:decide reopen REC-NNN <reason>` or `/ai-eos:decide unblock <STATE> <reason>`).
- **Inbox**: one line per open item (`D-004  command  npm install left-pad (dependency not in the allowlist)  →
  /ai-eos:decide D-004 allow`), recommended option first, and what it blocks. None → "inbox empty". An item of
  another feature: prefix `[auth]` and say it is answered in that worktree's session. A `budget` item:
  `raise <usd>` or `stop`, with the spend so far.
- **Budget** when `budget_usd` is set: spend so far against the cap (`$ 8.1 / 10`), and `budget reached` when
  dispatch has stopped.
- **Autopilot**: `✓ valid` with a one-line envelope summary (`src/**, tests/** · ≤ 12 tasks · ≤ 180 min · reopen 1,
  replan 1 · commit`), or `✗` with the reason and the fix: approval needed (`/ai-eos:decide approve autopilot`), the
  block changed since the approval (`✗ (changed) since APR-NNN`, then every `changed` line verbatim, then
  `/ai-eos:decide approve autopilot` on its own line), or absent (`/ai-eos:setup`).
- **Notifications**: `notify.channels` count (`AIEOS state get --json` → `notify.channels`). When autopilot is valid and
  the count is 0, show the warning verbatim: "autopilot is approved but no notification channel is configured: parked
  decisions will wait silently — run `aieos notify detect --write`".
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
- The single next command to type: an open item's `/ai-eos:decide …` line first, else `/ai-eos:go` (resume) or
  `/ai-eos:go <request>`.
