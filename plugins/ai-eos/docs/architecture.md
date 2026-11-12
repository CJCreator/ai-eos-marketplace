# Architecture

## Principles

1. **The main session orchestrates.** Command skills turn the main Claude Code session into the orchestrator.
   Orchestration is never delegated to a subagent (agents have no `Agent` tool).
2. **The model reasons, the engine decides.** Anything that must not be fabricated or bypassed is computed by
   `scripts/aieos.mjs` and enforced by hooks:

   | Concern | Decided by |
   |---|---|
   | Check verdict | `aieos check run`: real exit code, redacted log, SHA-256. The gate counts a PASS only with `recorded_by: "aieos check run"`, a tree fingerprint and a matching `log_sha256`; a waiver is a human record (`aieos human waiver`) |
   | Plan validity | `aieos plan check`: schema, DAG, requirement coverage, ownership overlap |
   | Approvals | `UserPromptExpansion` hook on a developer-typed `/ai-eos:decide …` (with a notification's reply code when answered remotely, 1.9); `plan check --submit` for a plan inside an approved autopilot envelope. An envelope is approved in two phases: `aieos autopilot propose` prints it and stores its hash, then your typed `/ai-eos:go` or `/ai-eos:decide approve autopilot` approves exactly that envelope |
   | Task verified | `aieos task done`: valid report + fresh PASS evidence for its validation checks |
   | Retry limit | `aieos` recovery engine (≤ 3 attempts, refuses unchanged retries) |
   | Completion | `aieos gate --complete` (+ Stop hook): fresh whole-tree evidence for every mandatory check, and an integration check that accounts for every changed file |
   | Concurrent edits | locks + PreToolUse ownership check |
   | Which agent writes a fragment or draft | ad-hoc reservations (`lock reserve`) bound by `claim` + PreToolUse |
   | Which checks a change re-runs | `paths` fingerprints (`check affected`, path-fresh reuse for `task done` and `--if-stale`; the final gate does not use them) |
   | Destructive/secret operations | PreToolUse guards (+ your permissions/sandbox) |

3. **Artifacts in the repository.** `engineering/*.md` for people, `engineering/.ai-eos/*.json` for the engine,
   all versioned with the code.

## Components

| Component | Location | Role |
|---|---|---|
| Command skills (5) | `skills/{setup,go,decide,status,release}` | Developer entry points; `go` is the orchestration playbook |
| Stage procedures (6) | `skills/{analyze,plan,run,review,verify,ship}` | Internal since 1.8: loaded by `go` through the Skill tool |
| Procedure skills (12) | `skills/<procedure>` | Reusable procedures loaded on demand |
| Agents (10) | `agents/*.md` | Focused workers with least-privilege tools |
| Engine | `scripts/aieos.mjs`, `scripts/cmd/*`, `scripts/lib/*` | State machine, plans, locks, checks, recovery, gates, trace |
| Guard policy | `scripts/lib/policy.mjs` (re-exports) → `scripts/lib/policy/paths.mjs` (path classes, Write/Edit/Read decisions), `commands.mjs` (ask categories, `evaluateCommand`), `git.mjs`, `aieos.mjs` (engine invocations and the aieos subcommand tables), `args.mjs` | Pure decision functions the PreToolUse hooks and `guard explain` call |
| Hooks | `hooks/hooks.json`, `hooks/scripts/*` | Guards for shell, file and MCP tool calls (`guard-bash`, `guard-write`, `guard-read`, `guard-mcp`), report capture, approvals, checkpoints, context |
| Schemas | `schemas/*.schema.json` | task, agent-report, evidence, workflow-state, approval, config |
| Templates | `templates/` | engineering artifacts, config, settings, task packet |

## Workspace layout (per project)

```
engineering/
  requirements.md  repo-analysis.md  architecture.md  plan.md  progress.md  checks.md
  review-report.md  recovery-log.md  decisions.md  risks.md  release-notes.md
  ai-eos.config.json            committed team configuration
  .ai-eos/
    state.json                  workflow + task states, append-only history
    tasks.json                  the plan (frozen after approval)
    approvals.json              approvals (hook-written, protected)
    locks.json                  running tasks: ownership + agent binding
    adhoc.json                  ad-hoc reservations (REPO-, PLANDR-, REVIEW-… IDs) and their agent binding
    worktrees.json              main checkout only: registered feature worktrees (git-ignored)
    reports/<TASK>.json         captured agent reports (+ history/)
    evidence/EV-NNNN.json       evidence records (protected) and logs/EV-NNNN.log
    recovery.json findings.json touched.json review.json
    integration.json            integration audit (git-ignored): files changed since the workflow began and who reported them
    snapshots.json  snapshots/  per-task snapshots taken at every lock acquire, for `aieos task revert` (git-ignored)
    state.json.bak              copy of state.json written before every state write (git-ignored)
    migrations/<stamp>/         originals kept by `aieos migrate` (git-ignored)
    analysis/<TASK>.md          analyst fragments (one per shard or source), merged by `aieos analyze merge`
    drafts/<PLANDR>.json        task-planner drafts { tasks: [...] }, merged by `aieos plan merge`
    checkpoints/                PreCompact snapshots (git-ignored)
```

Generated Markdown lives between `<!-- ai-eos:begin X -->` / `<!-- ai-eos:end X -->` markers. Everything outside
them is human-owned and never rewritten. `recovery-log.md` and `decisions.md` are append-only.

## Execution model

1. The run stage of `/ai-eos:go` asks the engine for dispatchable tasks (`scripts/lib/schedule.mjs`): ready tasks from any wave
   (dependencies VERIFIED), highest critical-path rank first, ownership disjoint from running and already-picked
   tasks, within the per-model caps (`models.max_concurrent`; a full family spills eligible work to a cheaper one) and the `max_parallel_agents` ceiling (default 50) minus running locks and reservations. `scheduling: "waves"` restricts it to the first
   wave with a ready task.
2. For each, the orchestrator acquires a lock and renders a **task packet** (task, ownership, acceptance criteria,
   validation commands, report contract, claim command).
3. Agents are launched together. Each agent's first action is `aieos claim <TASK>`. The PreToolUse hook sees the
   agent's `agent_id` on that call and binds the instance to the task. From then on, every Write/Edit by that
   instance is checked against the task's globs.
4. When an agent stops, the SubagentStop hook extracts the JSON report, validates it (sending the agent back once if
   invalid), stores it, moves the task to `REPORTED`, and releases the lock.
5. The orchestrator reviews the diff, runs the task's checks at once, and `aieos task done` verifies it with fresh
   evidence, then dispatches again to refill the slot. Evidence taken while other tasks hold locks records them
   (`concurrent_tasks`) with a fingerprint that excludes their ownership: such a PASS verifies the task while only
   their files change, and such a FAIL opens no recovery item (re-run after they report). Integration then runs
   every mandatory check on a quiet tree. `verification: "wave"` restores the 1.5 wave barrier. The tree
   fingerprint is content-based (prefix `git2:` in a git checkout, `fs2:` otherwise): a commit with identical content
   does not make evidence stale. In git mode only the root `engineering/` directory is excluded and git-ignore decides
   the rest, so `src/build/...` counts as source and untracked files that are not ignored count too.
6. Every few verified tasks background code and security reviewers review `aieos review pending --kind code` and
   `--kind security`; `aieos review mark --kind …` records the reviewed fingerprint per kind in `review.json`, so the
   final review covers only what changed since.
7. **Impact-based checks.** A check that declares `paths` also records `paths_fingerprint` (the tree fingerprint
   restricted to those globs). Its PASS stays valid while either fingerprint matches, so `check run-many --if-stale`
   re-runs only the checks a change reaches (`aieos check affected` lists them). A task can be verified with a
   scoped run of its own test files (`check run <CHK> --files …` through the check's `scoped_command`); the gate and
   `--if-stale` never accept scoped evidence. `impact.enabled: false` restores strict full-tree freshness. Path
   freshness counts for `task done`, `--if-stale` reuse and `check affected`; the final completion gate and the release
   gate always need whole-tree freshness for every mandatory check.
8. `plan check` estimates the run by simulating this scheduler (`scripts/lib/estimate.mjs`, minutes per complexity
   calibrated from past workflows); a lock past `overdue_factor` × its estimate is `OVERDUE`, and
   `progress.eta_ms` holds the time left.

## Stage fan-out

Every stage runs several agents at once where the work splits; the orchestrator only merges and decides.

| Stage | Agents in parallel | Merged by |
|---|---|---|
| analyze | one `repository-analyst` per shard (`aieos analyze shards`: up to 16 shards, ~150 files each, by top-level directory; admitted through the capacity ledger); one `requirement-analyst` per source document (reserved REQ ID ranges); `architecture-analyst` (only when `aieos analyze needs --kind architecture` says it is needed) | `aieos analyze merge` (survey markers, shard order); `--kind requirements` |
| plan | one `task-planner` per requirement group (> 3 requirements or several modules; groups of 2–4; disjoint task-ID ranges); small plans written by the orchestrator | `aieos plan merge` (duplicate IDs and unresolved dependencies refused), then `plan check` |
| run | rolling scheduler, critical path first, ownership-disjoint tasks | `task done` per task |
| review | background `code-reviewer` and `security-engineer` on verified batches | `review mark --kind …` |
| verify | checks in parallel (`parallel_checks`); `qa-engineer` coverage review in the background from the start; corrections of independent failures in one message | `gate --complete` |
| ship | final reviewers in the background while the mandatory `check run-many` runs | findings → corrections → `--if-stale` |
| release | documentation check by the orchestrator while `release-engineer` writes the notes | `release prepare` |

The SubagentStart and SubagentStop hooks append `agent` start/stop events, and `aieos report timing` turns them into a
**Concurrency per stage** table (average and peak agents running, orchestrator-only time). A stage with agents but
an average below 1.5, or more than half its time with no agent running, is flagged `serial`.

## Ad-hoc agents and parallel features

Agents without a task lock (analysts, planners, reviewers) are bound too: the orchestrator reserves each ID with
`aieos lock reserve <ID> --agent <type>` (`engineering/.ai-eos/adhoc.json`), the agent's first command
`aieos claim <ID>` binds its `agent_id` in the PreToolUse hook, and the write policy then lets it write only the
fragment or draft named after its own ID. SubagentStop releases the reservation; `archive` clears the file.

Several features run at once in **git worktrees**, one workflow each (`aieos worktree new|list|remove`). The main
checkout keeps a registry (`worktrees.json`) that `worktree list` and the live view read; each worktree's engine,
hooks and guards see only their own checkout, so a sibling worktree is outside the project root. How their records
merge back: [developer guide, Worktrees](developer-guide.md#worktrees-17).

## Traceability

`aieos trace` joins `requirements.md` (REQ IDs), `tasks.json` (requirement_ids, agent, validation), captured reports
(files), and evidence (verdicts) into the matrix in `progress.md`, and lists gaps (requirements without tasks, tasks
without checks).

## Extensibility

- **Integrations (GitHub, Jira, GitLab, CI):** opt-in MCP configurations in `integrations/mcp/`. The engine's JSON
  artifacts and `aieos … --json` output are the integration surface for CI and dashboards.
- **More agents/skills:** add `agents/<name>.md` / `skills/<name>/SKILL.md`. New implementation agents must be added to
  `scripts/lib/agents.mjs` and `task.schema.json` so ownership enforcement applies.
- **Stack-specific add-ons:** separate plugins in the same marketplace (for example `ai-eos-flutter`) contributing skills.
- Deferred to later versions: per-agent git worktree isolation (1.7 isolates per feature, not per agent), metrics
  dashboards. Signed evidence and approvals are not planned: the threat model is an error-prone model, not an
  adversarial process (see [security](security.md#known-limitations)).
