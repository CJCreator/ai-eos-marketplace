# Developer guide

## A complete run

| Step | You | AI-EOS |
|---|---|---|
| 1 | `/ai-eos:analyze FEATURE_REQUEST.md` | Initializes `engineering/`, detects the stack, dispatches the requirement, repository and architecture analysts in parallel (one repository analyst per shard of a large repo, one requirement analyst per source document); asks you focused questions |
| 2 | Answer questions | Updates `requirements.md`; state → `PLANNING` |
| 3 | `/ai-eos:plan` | Writes `tasks.json` + `plan.md` (a larger plan through parallel task planners and `aieos plan merge`), registers project-wide checks, runs baselines, validates with `aieos plan check`; state → `AWAITING_APPROVAL` |
| 4 | Read `engineering/plan.md`, then type `/ai-eos:plan approve` | Hook records approval bound to the plan hash; state → `READY` |
| 5 | `/ai-eos:run` | Dispatches ready tasks in parallel, critical path first; verifies each as it reports and refills the free slot; reviews verified tasks in the background; state → `VERIFYING` |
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

`/ai-eos:status` shows where everything stands at any time; `aieos report timing` shows where the time went
(`--tokens` adds tokens and cost); `aieos guard explain <command>` explains a permission decision. While a run is on,
the live view (pane and band, `/ai-eos-live`) shows the same without a command.

## The `aieos` CLI

Path: printed in each session's AI-EOS context (`node "<plugin>/scripts/aieos.mjs"`). Add `--json` for machine output.
Exit codes: `0` ok · `1` rule violation / gate unmet · `2` usage or internal error.

| Area | Commands |
|---|---|
| Added in 1.6 | `analyze shards [--max N] [--json]` · `analyze merge [--kind survey\|requirements] [--json]` · `plan merge [--json]`; `report timing` adds Concurrency per stage; `review [pending] [--kind code\|security] [--json]` · `review mark <TASK...> [--kind code\|security] [--reviewer REVIEW-NNN]` (orchestrator only) · `review status [--kind …]`; `tasks ready\|dispatch` report `critical_path`, `blocked_by_overlap`, `rank`, `overdue`, `estimate_ms`; `plan check` reports parallelism and the estimate; `lock list` marks `OVERDUE` |
| Added in 1.1–1.5 | `tasks dispatch`, `check run-many … --if-stale`, `config models [--review]`, `config install-settings [--local] [--auto]`, `report timing [--tokens]`, `archive`, `guard explain`, `lock release --stale`, `plan amend`, `events [tail\|list]` |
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

## Parallel execution (1.6)

These config keys in `engineering/ai-eos.config.json` decide how much runs at once and how long it may take:

| Key | Default | Effect |
|---|---|---|
| `max_parallel_agents` | `7` | Agent slots, including background reviewers (code and security, one each) |
| `scheduling` | `"rolling"` | `rolling`: `tasks ready`/`dispatch` take ready tasks from **any** wave, highest critical-path rank first, skipping one whose `files_owned` overlap a running or already-picked task (listed in `blocked_by_overlap`). `waves`: only the first wave with a ready task, as in 1.5 |
| `verification` | `"rolling"` | `rolling`: each task is verified as it reports, while others still run. `wave`: verify only when no lock is held, as in 1.5 |
| `parallel_checks` | `"auto"` | Checks `check run-many` runs at once: `auto` = max(2, min(8, cpus − 1)); a number wins |
| `estimates` | `{XS:5,S:10,M:20,L:35,XL:60}` | Minutes per complexity until 3 past samples exist; `verify_minutes` (default 2) is added per task |
| `time_budget_minutes` | `null` | When the estimate exceeds it, `plan check` warns and names the critical-path tasks to split |
| `overdue_factor` | `2` | A lock running longer than this × its task's estimate is `OVERDUE` |

**Critical path.** A task's rank is its complexity weight (XS 1, S 2, M 3, L 5, XL 8) plus the heaviest chain of
tasks that depend on it. `tasks dispatch --json` returns `rank` and `critical` per dispatch; the `dispatch` event
carries both and `scheduling`. `plan check` prints one parallelism line (tasks, waves, max width, critical path
length, speedup = total weight / critical length; `parallelism` in `--json`) and warns about each pair of tasks
serialized by an ownership overlap, naming the globs.

**Estimate.** `plan check` simulates the scheduler (critical path first, ownership overlap, slots; a barrier per
wave in waves mode) and prints `estimate: ~1h10m with 7 slots (waves ~2h05m, one agent ~4h30m)`; `--json` has
`estimate: { rolling_ms, waves_ms, serial_ms, minutes_per_complexity, source: "history" | "defaults", samples }`.
Minutes per complexity are the median `started_at → REPORTED` of earlier workflows (the archive plus the current one)
once there are 3 samples, so estimates calibrate as you use AI-EOS. `tasks dispatch --json` and the `dispatch` event
carry `estimate_ms` per task. While a run is on, `progress.eta_ms` in `state.json` (and the `progress` event) is the
simulated time left from the current states and running locks.

**Overdue agents.** A lock past `overdue_factor` × its estimate is `overdue` even while the agent still writes files
(`STALE` is unchanged: no file activity for `stale_lock_minutes`). `lock list` prints `OVERDUE`, `tasks ready --json`
lists `overdue: [task_id]`. The orchestrator then reads the agent's output and recent `tool` events; a stuck or looping
agent is stopped, its lock released and the task re-dispatched once with a narrower packet; a second overrun blocks
it or splits it by re-plan.

**Rolling verification.** A check run records `concurrent_tasks`, the tasks holding a lock when it started. When
there are any, the evidence also stores `scoped_fingerprint`, the tree fingerprint with their `files_owned` left
out (`excluded_owned`); `tree_fingerprint` stays the full one. `task done` accepts a PASS when the full fingerprint
matches, or when the scoped one matches the current tree with the same files excluded; the output then names the
evidence `concurrent`. The "predates the agent's report" rule is unchanged. A FAIL with concurrent tasks may be
caused by their half-finished work: it is marked `concurrent: true`, prints `FAIL (concurrent)` in `check run-many`,
opens no recovery item and counts no attempt ("FAIL while T1, T2 were running: re-run after they report"). It still
counts as not ok. `--if-stale` reuse and `gate --complete` stay strict (full fingerprint), and integration runs every
mandatory check with no lock held, so a regression between tasks cannot slip through.

**Incremental review.** Two kinds, `--kind code` (default) and `--kind security`, tracked separately.
`aieos review pending` (the default subcommand) lists VERIFIED tasks whose touched files
(the merge-base diff plus untracked files, matched against ownership and the report's `files_created`/
`files_modified`) were never reviewed for that kind or changed since their last review, and changed files no task owns:
`{ pending: [{ task_id, agent, files, reason: "never reviewed" | "changed since review" }], unowned: [path] }`.
`review status` prints `{ verified, reviewed, pending, unowned, pending_tasks }`. During `/ai-eos:run` and `/ai-eos:ship`, after about three VERIFIED
tasks the orchestrator dispatches `code-reviewer` (`REVIEW-NNN`, `--kind code`) and `security-engineer` (`SEC-NNN`,
`--kind security`) in the background on their lists, one slot each, then
`aieos review mark <TASK...> --kind code|security --reviewer …` records `engineering/.ai-eos/review.json`
(`{ tasks: { T: { code: { fingerprint, reviewed_at, reviewer }, security: { … } } } }`, committed; an old flat record
reads as `code`) and emits a `review` event. `mark` accepts
only VERIFIED tasks and is all-or-nothing: one ineligible task refuses the whole call. The final review stage covers only what is still
pending, each reviewer on its own kind, and a reviewer with nothing pending is skipped. `review pending` and `review status` are read-only and open to
subagents; `review mark` is denied to them. `archive` keeps `review.json` in the archive and resets it.

**Analysis fan-out.** `aieos analyze shards [--max N] --json` splits the tracked source tree (`git ls-files`, else a
walk; `engineering/` and build-artifact directories excluded) into at most N shards of similar file counts by top-level
directory, splitting a dominant directory one level deeper: `{ files, shards: [{ id: "S1", globs, files }] }`.
Default N = min(`max_parallel_agents` − 2, ceil(files / 300)), at least 1. `/ai-eos:analyze` dispatches one
`repository-analyst` per shard (`REPO-NNN`, consecutive) in the same message as the requirement and architecture
analysts; each writes only its fragment `engineering/.ai-eos/analysis/<TASK_ID>.md` (policy-enforced). `aieos analyze
merge` replaces the region between `<!-- ai-eos:survey:start -->` and `<!-- ai-eos:survey:end -->` in
`repo-analysis.md` with the fragments in shard order (markers appended when missing); it is idempotent. Several
requirement sources get one `requirement-analyst` each, with a reserved REQ ID range (`REQ-100…199`, `REQ-200…299`);
`aieos analyze merge --kind requirements` merges their fragments into `requirements.md` between
`<!-- ai-eos:requirements:start -->` and `<!-- ai-eos:requirements:end -->`. A refresh of an earlier survey for a
small change stays one analyst. Fragments are ordered by task ID, so `REPO-` numbers follow shard order. `archive`
keeps `analysis/` and `drafts/` in the archive and resets them.

**Planning fan-out.** A plan of more than about 6 requirements, or one spanning several modules, is drafted by
`task-planner` agents (read-only; `PLANDR-NNN`), one per requirement group, dispatched in one message with the
group's REQ IDs, the survey, a task-ID range (`BE-100…199`) and the other groups' names for cross-group
dependencies. Each writes only `engineering/.ai-eos/drafts/<TASK_ID>.json` = `{ "tasks": [ … ] }` (task schema;
`depends_on` may name other groups' tasks). `aieos plan merge` merges every draft into `tasks.json`, keeps tasks
already there, refuses duplicate task IDs (listed) and `depends_on` that resolve nowhere, then runs `plan check` and
prints its result (errors, overlaps, parallelism, estimate). The orchestrator fixes cross-group seams and overlaps,
then `plan check --submit`. Small plans are written by the orchestrator directly.

**Overlapping stages.** `/ai-eos:ship` starts the final reviewers in the background and runs the mandatory
`check run-many` at the same time (reviewers write no code); corrections after their findings are re-checked with
`--if-stale`. `/ai-eos:verify` starts the `qa-engineer` coverage review in the background before the checks.
`/ai-eos:release` runs the documentation check while `release-engineer` writes the notes.

**Concurrency report.** The SubagentStart and SubagentStop hooks append `agent` events for AI-EOS agents (never
blocking). `aieos report timing` adds a **Concurrency per stage** table: wall time, agent-busy time, average and peak
agents running, and orchestrator-only time (stage time with no agent running). A stage that dispatched agents but
averaged below 1.5 running, or spent more than 50 % orchestrator-only, is flagged `serial`. JSON: `concurrency: {
STAGE: { wall_ms, agent_ms, avg, peak, solo_ms, flag } }`. `/ai-eos:ship` and `/ai-eos:status --timing` explain
each `serial` stage and how to widen it.

**Recovery in parallel.** Failures owned by different tasks with disjoint ownership are corrected at once (one
recovery item each, one dispatch message); several failures of one task share one correction dispatch.

## Writing good requirements and plans

- Requirement headings must be `## REQ-NNN — Title` with the field table. The engine parses them.
- Keep tasks small (S/M). Give each a precise `files_owned`. For a large plan, group requirements by module so each
  task planner owns a distinct area of the code. Shared files belong to one task; dependents wait.
- Plan for width: never give two tasks `src/**`, split XL tasks on the critical path, depend only on real needs, and
  fix every pair `plan check` reports as serialized.
- Validation commands must be the project's real commands; the same `check_id` must mean the same command everywhere.

## CI usage

The engine runs without Claude Code:

```bash
node path/to/ai-eos/scripts/aieos.mjs check run CHK-NODE-UNIT --json
node path/to/ai-eos/scripts/aieos.mjs gate --json      # exit 1 if any gate is unmet
```

## The live view module

Since 1.5.0 the plugin ships a hooks module next to the command hooks: `hooks/hooks.json` names
`"modules": ["./register.tsx"]`. It runs inside Claude Code, compiled by the engine, with no Node and no npm packages,
and it only reads and draws (see [docs/hooks-guide.md](hooks-guide.md#hooks-module-live-view)).

| File | Role |
|---|---|
| `hooks/register.tsx` | `register(on)`: declares the hooks, opens the pane, registers `/ai-eos-live` |
| `hooks/live/contract.ts` | Shared constants (empty board, default `live` config, pane id, file paths, glyphs, spinner frames, complexity weights) and re-exported types |
| `hooks/live/reader.ts` | Offset-based tail of `events.jsonl` (4 MiB guard) |
| `hooks/live/model.ts` | Folds events and `$.agent.list()` into the board |
| `hooks/live/motion.ts` | Frame clock, tweens, spinner; every frame a pure function of `(state, now)`; `live.motion` modes |
| `hooks/live/usage.ts` | `turn.complete` and `$.session.usage()` accumulation; writes `usage.json` |
| `hooks/live/format.ts` | Elapsed, token and cost formatting, width-aware truncation |
| `hooks/live/pane.tsx` | The pane: header with bar, agent rows, footer, per-agent view |
| `hooks/live/band.tsx` | The band above the prompt, narrow-width collapse |
| `hooks/live/cards.tsx` | Step cards through `$.ui.place` |
| `hooks/live/state.ts` | `$.state` atoms (board, motion, agentUsage, paneClosed) |
| `types/index.d.ts` | The `$.state` contract (`plugin.json` → `types`). Self-contained: no `import` line, by rule of the validator |

**Type-check:** once the plugin has loaded in Claude Code, the engine writes its API declarations under
`.claude-plugin/types/`. A `tsconfig.json` that includes `.claude-plugin/types/**/*.d.ts`, `types/index.d.ts` and
`hooks/**/*.ts*` with `"jsx": "react-jsx"` lets `npx tsc --noEmit` check the module. **Test:** `claude plugin test
plugins/ai-eos` runs `hooks/live/*.test.tsx` against the engine's test kit with mounted surfaces (terminal, desktop).
`claude plugin validate plugins/ai-eos --strict` checks the module statically.

**Event log contract** (`engineering/.ai-eos/events.jsonl`, one JSON object per line, `{ ts, seq, type, ...fields }`;
written by `scripts/lib/events.mjs` under the workspace lock, never throws, rotated at 5 MB):

| Type | Fields |
|---|---|
| `state` | `from, to, actor, reason` |
| `task` | `task_id, from, to, actor, reason` |
| `dispatch` | `task_id, agent, subagent_type, model, wave, description, rank, critical, scheduling, estimate_ms` |
| `report` | `task_id, agent_id, agent_type, status, valid, transition, superseded` |
| `lock` | `task_id, action: acquired \| bound \| released \| stale, agent_id` |
| `check` | `check_id, verdict, evidence_id, reused, duration_ms, recovery_id, attempt, concurrent` |
| `recovery` | `id, check_id, action: opened \| attempt \| resolved \| blocked \| reopened \| note, attempts, max_attempts` |
| `prompt` | `tool, summary, agent_type, agent_id` (a permission prompt the person must answer) |
| `tool` | `tool, agent_type, agent_id, task_id, summary` (a file written or command run; redacted) |
| `progress` | `percent, phase, eta_ms` |
| `archive` | `workflow_id, archive_dir, final_state` |
| `review` | `task_ids, reviewer, kind` (an incremental review recorded by `review mark`) |
| `agent` | `action: start \| stop, agent_type, agent_id`, plus `task_id` on stop (SubagentStart/SubagentStop hooks; feeds the concurrency table) |
| `usage` | `scope: workflow \| agent \| task \| phase, id, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd, model` |

`aieos events tail` prints the last events; `aieos events list --type check --json` filters. The same log feeds
`report timing` and the archive's run report.

## Optional integrations

`integrations/mcp/` contains opt-in MCP server examples (GitHub, Jira). Copy one into your project's `.mcp.json` if
your team wants Claude to read issues or open pull requests. AI-EOS works fully without them. Repository content must
not be sent to external services without your authorization.
