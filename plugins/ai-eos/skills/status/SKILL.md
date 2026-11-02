---
name: status
description: AI-EOS status at any time. Shows the workflow state, plan approval, task states and locks (including stale ones), ready tasks, latest check verdicts, open recovery items and findings, release status and where the time went. Touches no source file, lock or approval.
argument-hint: "[--timing] [--trace]"
disable-model-invocation: true
---

# /ai-eos:status

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.
This command changes no source file, lock or approval. (The engine refreshes `progress.md` and may move a workflow
whose approval lapsed back to `AWAITING_APPROVAL`; report that if it happens.)

Arguments: `$ARGUMENTS`

## Steps

1. `AIEOS state get` (state, and the progress percent of the plan) and `AIEOS approval status`. Without a
   workspace, say so and suggest `/ai-eos:analyze`.
2. `AIEOS tasks ready --json` (ready tasks, free parallel slots, routed models, critical path, `blocked_by_overlap`)
   and `AIEOS lock list` (locks, idle time, `STALE` markers). `AIEOS review status` (tasks reviewed incrementally).
3. `AIEOS check list`, `AIEOS recovery list`, `AIEOS finding list`.
4. With `--timing`: `AIEOS report timing --tokens` (time per stage, agent and check; tokens and cost per workflow,
   agent and task). With `--trace`: `AIEOS trace`.
5. When something looks stuck or you need what just happened: `AIEOS events tail` (the last events of the run:
   dispatches, reports, checks, prompts, tool activity).

## Report (short, in this order)

- Workflow state, the progress percent, and what it means for the developer (for example `AWAITING_APPROVAL`: type `/ai-eos:plan approve`;
  `BLOCKED`: `/ai-eos:verify reopen REC-NNN <reason>` or `unblock`).
- Tasks by state; stale locks with the exact command to release them (`AIEOS lock release --stale`).
- Latest check verdicts with evidence IDs; failing checks (a `FAIL (concurrent)` is a pending re-run, not a failure)
  and open recovery items with attempts used.
- Open blocker/major findings.
- Release status when started.
- The single next command to type.
