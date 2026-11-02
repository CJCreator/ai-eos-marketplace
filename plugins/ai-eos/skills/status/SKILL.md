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

1. `AIEOS state get` and `AIEOS approval status`. Without a workspace, say so and suggest `/ai-eos:analyze`.
2. `AIEOS tasks ready --json` (ready tasks, free parallel slots, routed models) and `AIEOS lock list` (locks, idle
   time, `STALE` markers).
3. `AIEOS check list`, `AIEOS recovery list`, `AIEOS finding list`.
4. With `--timing`: `AIEOS report timing`. With `--trace`: `AIEOS trace`.

## Report (short, in this order)

- Workflow state and what it means for the developer (for example `AWAITING_APPROVAL`: type `/ai-eos:plan approve`;
  `BLOCKED`: `/ai-eos:verify reopen REC-NNN <reason>` or `unblock`).
- Tasks by state; stale locks with the exact command to release them (`AIEOS lock release --stale`).
- Latest check verdicts with evidence IDs; failing checks and open recovery items with attempts used.
- Open blocker/major findings.
- Release status when started.
- The single next command to type.
