# Developer guide

## A complete run

| Step | You | AI-EOS |
|---|---|---|
| 1 | `/ai-eos:analyze FEATURE_REQUEST.md` | Initializes `engineering/`, detects the stack, dispatches the requirement analyst, then the repository and architecture analysts in parallel; asks you focused questions |
| 2 | Answer questions | Updates `requirements.md`; state → `PLANNING` |
| 3 | `/ai-eos:plan` | Writes `tasks.json` + `plan.md`, registers project-wide checks, runs baselines, validates with `aieos plan check`; state → `AWAITING_APPROVAL` |
| 4 | Read `engineering/plan.md`, then type `/ai-eos:plan approve` | Hook records approval bound to the plan hash; state → `READY` |
| 5 | `/ai-eos:run` | Dispatches independent tasks in parallel, reviews diffs, runs task checks, verifies tasks; state → `VERIFYING` |
| 6 | `/ai-eos:verify` | Runs every mandatory check, recovers failures (≤ 3 attempts), evaluates the gate → `COMPLETED` |
| 7 | `/ai-eos:review` | Code, security (and architecture) review of the diff; findings in `review-report.md` |
| 8 | `/ai-eos:release 1.4.0` | Release notes, checklist, rollback plan; release → `AWAITING_APPROVAL` |
| 9 | Read `release-notes.md`, then type `/ai-eos:release approve` | Hook records the release approval |
| 10 | `/ai-eos:release deploy` | Runs the configured deploy command, which still asks you to confirm |

You can stop between any steps. The SessionStart hook restores context in new sessions, and PreCompact checkpoints
preserve it across compaction.

## What you approve, and when

- **Plans** (`/ai-eos:plan approve`) before any implementation, if `require_plan_approval` is true (default).
- **Releases** (`/ai-eos:release approve`) before any deployment. This is always required.
- **P2 changes** are approved with the plan when a task owns them (`plan.md` lists them). During execution you are
  asked only for deletions and for changes outside the approved plan (`auto_allow`, see docs/security.md).
- **Recovery decisions** (typed by you; the model cannot trigger them):
  `/ai-eos:verify reopen REC-NNN <reason>` (new attempt budget for a BLOCKED failure),
  `/ai-eos:verify unblock RECOVERING|PLANNING|ANALYZING <reason>` (leave BLOCKED),
  `/ai-eos:review accept F-NNN <reason>` (accept a finding as a known risk).

## The next feature

A workflow ends `COMPLETED`. Type `/ai-eos:analyze <next request>`: it runs `aieos archive` first, which copies every
record of the finished workflow (plan, evidence, logs, reports, approvals, state) to
`engineering/archive/<workflow_id>/`, marks the requirements it verified `implemented` (closed: new work needs new
`REQ-` IDs), resets the workflow-specific artifacts, and keeps `requirements.md`, `repo-analysis.md`,
`architecture.md`, `risks.md`, `decisions.md` and the config with its checks. To change the finished feature instead,
`/ai-eos:plan` re-plans the same workflow. `aieos archive --force --reason "<why>"` closes an unfinished one.

`/ai-eos:status` shows where everything stands at any time; `aieos report timing` shows where the time went;
`aieos guard explain <command>` explains a permission decision.

## The `aieos` CLI

Path: printed in each session's AI-EOS context (`node "<plugin>/scripts/aieos.mjs"`). Add `--json` for machine output.
Exit codes: `0` ok · `1` rule violation / gate unmet · `2` usage or internal error.

| Area | Commands |
|---|---|
| Added in 1.1–1.4 | `tasks dispatch`, `check run-many … --if-stale`, `config models [--review]`, `config install-settings [--local] [--auto]`, `report timing`, `archive`, `guard explain`, `lock release --stale`, `plan amend` |
| Workspace | `init` · `state get` · `state set <STATE> --reason` · `config validate` · `config settings-template` |
| Analysis | `detect` · `trace` · `scan secrets [--fail-on-findings]` |
| Planning | `plan check [--submit]` · `plan render` · `plan hash` · `tasks ready` · `tasks waves` |
| Execution | `lock acquire\|release <T>` · `lock list` · `claim <T>` · `task packet\|show\|done <T>` · `task set <T> READY\|BLOCKED\|PENDING --reason` · `report validate <file>` · `integrate check` |
| Quality | `check list` · `check run <CHK>` · `check record <CHK> --verdict "NOT APPLICABLE"\|SKIPPED\|BLOCKED --reason [--category]` · `check add <CHK> --name --command --category [--mandatory] [--req]` · `gate [--for release] [--complete]` |
| Recovery | `recovery open --check <CHK> --category <c>` · `recovery note <REC> --root-cause --correction` · `recovery attempt <REC>` · `recovery list` · `finding add\|resolve\|list` |
| Release | `release prepare --version <v>` · `release status` · `release mark-deployed` · `release mark-validated` · `approval status [plan\|release]` |
| Context | `checkpoint` · `completion-report` |

Built-in checks can be written as `aieos <args>` in shared config (for example `aieos scan secrets --fail-on-findings`).
They resolve to each developer's installed copy at run time.

## Writing good requirements and plans

- Requirement headings must be `## REQ-NNN — Title` with the field table. The engine parses them.
- Keep tasks small (S/M). Give each a precise `files_owned`. Shared files belong to one task; dependents wait.
- Validation commands must be the project's real commands; the same `check_id` must mean the same command everywhere.

## CI usage

The engine runs without Claude Code:

```bash
node path/to/ai-eos/scripts/aieos.mjs check run CHK-NODE-UNIT --json
node path/to/ai-eos/scripts/aieos.mjs gate --json      # exit 1 if any gate is unmet
```

## Optional integrations

`integrations/mcp/` contains opt-in MCP server examples (GitHub, Jira). Copy one into your project's `.mcp.json` if
your team wants Claude to read issues or open pull requests. AI-EOS works fully without them. Repository content must
not be sent to external services without your authorization.
