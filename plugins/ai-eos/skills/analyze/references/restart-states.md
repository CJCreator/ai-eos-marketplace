# Entering ANALYZING from a running workflow (loaded by `ai-eos:analyze` §1 when the state is not DRAFT, PLANNING, AWAITING_APPROVAL or COMPLETED)

`AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

- **`READY`, `IN_PROGRESS`, `INTEGRATING`, `VERIFYING`, `RECOVERING`**: re-analysis changes an approved plan.
  `/ai-eos:go` never starts a new request here (it stops and offers `--worktree`). For a re-analysis of the same feature,
  confirm with the developer (AskUserQuestion; under a valid autopilot policy report and stop instead) and check that
  `AIEOS lock list` shows no running tasks. Then `AIEOS state set AWAITING_APPROVAL --reason "re-analysis requested"`
  followed by `AIEOS state set ANALYZING`.
- A **different feature** to build while this one continues: `AIEOS worktree new <name>` creates a sibling checkout on
  branch `ai-eos/<name>` with its own workspace and prints its path; the developer opens a session there
  (`cd <path> && claude`) and runs `/ai-eos:go <request>` (`/ai-eos:go --worktree <name> <request>` does both). Stop.
- **`BLOCKED` / `FAILED`**: stop. The developer types `/ai-eos:decide unblock ANALYZING <reason>`.
