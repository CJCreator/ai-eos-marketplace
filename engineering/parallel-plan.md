# AI-EOS 1.6.0: parallel development everywhere

Status: IMPLEMENTED, rounds 1 and 2 (engine, skills, docs, live view; full suite green). Not yet exercised on a live multi-hour run.

## Why runs take hours

A 1.5.0 `/ai-eos:ship` has four barriers that leave agent slots idle:

1. **Dispatch waits for whole waves.** `tasks ready/dispatch` only take tasks from the first wave that has a ready
   task. A wave-3 task whose dependencies are already VERIFIED still waits for every wave-2 task.
2. **Verification waits for whole waves.** `task done` needs PASS evidence whose `tree_fingerprint` matches the
   whole working tree. Any agent still editing changes the tree, so the skills tell the orchestrator to verify
   only when `lock list` is empty. One slow agent therefore holds up every dependent task in the plan.
3. **Review runs only after everything is verified.** Reviewers start after integration, so their findings come
   late and lead to a second round of corrections.
4. **Recovery is one item at a time.** Independent failing checks, owned by different tasks, are corrected one
   after another.

The plan also gives no feedback on how parallel it really is. Two tasks that share a broad glob, such as `src/**`,
are quietly serialized.

## Design

### P1 Rolling scheduler (critical path first)

- New `scripts/lib/schedule.mjs`:
  - `criticalPath(plan)` returns `{ rank: {task_id: weight}, path: [task_id...], length }`. The weight is the task's
    own complexity weight (XS 1, S 2, M 3, L 5, XL 8) plus the heaviest chain of tasks that depend on it.
  - `selectDispatchable({ plan, state, locks, config, max })` returns `{ dispatchable, ready, blocked_by_overlap:
    [{task_id, conflicts_with}], free_slots }`.
    - Candidates are ready tasks (`readyTasks`) from **any** wave, sorted by critical-path rank (descending), then
      priority, then ID.
    - A candidate is greedily skipped when its `files_owned` overlap a running lock's `files_owned` or a candidate
      already picked (`anyOverlap`, ANCHORED).
    - The pick stops at `free_slots` = `max_parallel_agents` minus running locks, and at `max` when it is given.
- New config `scheduling: "rolling" | "waves"`, default `"rolling"`. `"waves"` keeps 1.5.0 behaviour exactly.
- `tasks ready` and `tasks dispatch` use `selectDispatchable`.
  - JSON gains `scheduling`, `critical_path`, `blocked_by_overlap`.
  - Every dispatch keeps `wave`, its plan wave for display, and gains `rank` and `critical: boolean` (on the
    critical path).
  - The dispatch event carries `rank`, `critical` and `scheduling`.
- `plan check` reports parallelism:
  - JSON `parallelism: { tasks, waves, max_width, critical_path: [...], critical_length, total_weight, speedup }`,
    where speedup = total_weight / critical_length.
  - A warning for each pair serialized by an ownership overlap, naming the overlapping globs.
  - The plain-text output gets one summary line.
  - `computeWaves` is unchanged.

### P2 Rolling verification (verify each task as it reports)

- `treeFingerprint(root, { exclude })` in `fingerprint.mjs`. `exclude` is a list of ownership globs, and files
  matching them are left out of the hash. With no `exclude` the result is byte-identical to today, so existing
  evidence stays valid.
- `runCheck` records `concurrent_tasks` in each evidence record. These are the task IDs holding a lock when the
  run starts. When that list is not empty, the record also gets:
  - `scoped_fingerprint`: the tree fingerprint with those tasks' `files_owned` excluded;
  - `excluded_owned`: the excluded globs.

  `tree_fingerprint` stays the full fingerprint.
- `task done` accepts a PASS when either fingerprint is current:
  - the full fingerprint matches, as today; or
  - the record has a `scoped_fingerprint` and the current tree, fingerprinted with the same `excluded_owned`
    excluded, matches it. In that case the task's own `files_owned` must not intersect `excluded_owned`; it cannot,
    because the task was not running.

  The "predates the agent's report" rule is unchanged. Output names the evidence as `concurrent` when that path is
  used.
- A FAIL whose run had `concurrent_tasks` may have been caused by another agent's half-finished work, so it opens
  no recovery item and burns no attempt in `runCheckWithRecovery`.
  - The evidence gets `concurrent: true`.
  - The result says: "FAIL while T1, T2 were running: re-run after they report (no recovery attempt counted)".
  - With an open recovery item, a concurrent run never counts as an attempt.
  - `check run-many` prints these runs as `FAIL (concurrent)` and they count as not ok.
  - The progress and live views count them as fail.
- `--if-stale` reuse and `gate --complete` stay strict and use the full fingerprint. Integration still runs every
  mandatory check on a quiet tree, so a regression between tasks cannot slip through.
- New config `verification: "rolling" | "wave"`, default `"rolling"`.
  - `"wave"` behaves as 1.5.0: `task done` ignores `scoped_fingerprint` and concurrent FAILs open recovery as before.
  - The skills read this key.

### P3 Review alongside execution

- New `scripts/lib/review.mjs` and `scripts/cmd/review.mjs`:
  - `aieos review pending [--json]` lists VERIFIED tasks whose owned files changed since they were last reviewed,
    with `{task_id, agent, files}`. It also lists changed files that no task owns. Ownership is expanded against
    the files actually touched (`git diff --name-only` against the merge base, plus untracked files) and the
    task's report `files_created`/`files_modified`.
  - `aieos review mark <TASK...> [--reviewer REVIEW-NNN]` records `review.json` in the workspace,
    `{ tasks: { T: { fingerprint, reviewed_at, reviewer } } }`. The fingerprint covers the task's touched files.
  - `aieos review status` prints a summary.
  - These subcommands are read-only for subagents (policy `ro`) except `mark`.
- During `/ai-eos:run` and `/ai-eos:ship`, once about three tasks are VERIFIED, or a wave of them is, the
  orchestrator dispatches `code-reviewer` in the background on `review pending`. The reviewer is read-only, uses
  1 slot, and its task ID is `REVIEW-NNN`. The orchestrator then runs `review mark` on those tasks.
- The final review stage covers only `review pending`, plus security over the whole diff, which stays as today.
  `review pending` is empty when everything was reviewed and nothing changed since.
- Archive resets `review.json`.

### P4 Parallel recovery

- In the failure-recovery skill, failing checks whose root causes belong to **different tasks with disjoint
  ownership** are corrected in parallel:
  1. Open each item.
  2. Note all of them.
  3. Run `lock acquire` for each owning task.
  4. Dispatch every correction in one message.
  5. Re-run after they all report, with `check run-many`.
- One task with several failures gets a single correction dispatch that covers all of them.

### P5 Skills and docs

- **run, ship, multi-agent-execution and dispatch-protocol:** a rolling loop with no wave barrier.
  1. On each completion, review the report and diff.
  2. Run the task's checks at once with `check run-many --if-stale`.
  3. `task done`.
  4. Dispatch again immediately with `tasks dispatch`, which refills the free slots.

  A concurrent FAIL is re-run after the listed tasks report and is not sent to recovery. With
  `verification: "wave"` the old barrier stays.
- **engineering-planning:** plan for width.
  - Keep ownership narrow; never give two tasks `src/**`.
  - Split XL tasks on the critical path.
  - Make dependencies real, not ordering preferences.
  - Read `plan check`'s parallelism line and fix serialized pairs before submitting.
- **review and verify:** incremental review, and verify runs the parallel recovery above.
- **README, CHANGELOG 1.6.0 and docs:** the developer guide and troubleshooting cover the concurrent FAIL and
  scheduling. The version is bumped to 1.6.0 everywhere, including the template pin.

### P6 Live view

- The band shows `▶ 5/7 slots` (running over `max_parallel_agents`) where the wave is shown today. In rolling mode
  it shows `wave a–b` when running tasks span several waves.
- The pane marks critical-path tasks with `◆`, shows `rank`, and marks a concurrent FAIL as `✖~`, meaning to
  re-run and not a real failure yet.
- It also shows a "review" row for background reviewers when it can tell them apart from task agents.

## Work split (parallel agents, disjoint files)

| Agent | Owns |
|---|---|
| A scheduler | `scripts/lib/schedule.mjs` (new), `scripts/cmd/tasks.mjs`, `scripts/lib/plan.mjs`, `scripts/cmd/plan.mjs`, `scripts/lib/config.mjs` DEFAULTS (`scheduling` **and** `verification`), `schemas/config.schema.json`, `templates/ai-eos.config.json`, `tests/unit/schedule.test.mjs` |
| B verification | `scripts/lib/fingerprint.mjs`, `scripts/lib/checks.mjs`, `scripts/lib/recovery.mjs`, `scripts/cmd/check.mjs`, `scripts/cmd/task.mjs`, `scripts/lib/progress.mjs` (if needed), `tests/unit/rolling-verify.test.mjs` |
| C review | `scripts/lib/review.mjs`, `scripts/cmd/review.mjs` (new), `scripts/lib/cli.mjs`, `scripts/lib/policy.mjs` (ro list), `scripts/lib/archive.mjs`, `scripts/lib/init.mjs` (gitignore if needed), `tests/unit/review.test.mjs` |
| D skills and docs | `skills/**`, `docs/**`, `README.md`s, `CHANGELOG.md`, versions in `plugin.json` and `marketplace.json`, the template version pin, `agents/**` (if a note is needed) |
| E live view | `hooks/live/**`, `types/index.d.ts`, `hooks/register.tsx` |

Integration (orchestrator): run the full suite, `tsc`, strict validation and `claude plugin test`, then fix seams.

## Acceptance

- PAR-1: With `scheduling: rolling`, a task whose dependencies are VERIFIED is dispatchable while tasks of earlier
  waves still run, if its ownership is disjoint from theirs. `waves` reproduces 1.5.0.
- PAR-2: The critical path is dispatched first when slots are scarce.
- PAR-3: `task done` succeeds on a PASS taken while another task held a lock, if nothing outside the excluded
  ownership changed since. It fails if a file outside it changed.
- PAR-4: A FAIL taken while other tasks ran opens no recovery item, counts no attempt, and is labelled concurrent.
- PAR-5: `gate --complete` and `--if-stale` reuse still need a full-tree fingerprint match.
- PAR-6: `review pending` and `review mark` record incremental reviews, and a later change re-lists the task.
- PAR-7: `plan check` reports parallelism and the speedup.
- PAR-8: The full suite passes on Linux, and CI is green on Windows and macOS before merging.

## Round 2: keep the run time in check

1.6.0 removes the barriers. What remains is that nothing *predicts* or *bounds* run time, a slow or stuck agent
is only noticed after `stale_lock_minutes` without file activity, security review still runs once at the end,
and check concurrency is a fixed 4.

### P7 Duration estimate before approval (engine)
- `scripts/lib/estimate.mjs` (new):
  - `taskMinutes(root, config)` → minutes per complexity. Uses the median of `started_at → REPORTED`
    durations from earlier workflows when at least 3 samples exist (state histories in
    `engineering/archive/*/.ai-eos/state.json` plus the current one), else `config.estimates`
    (default `{XS:5,S:10,M:20,L:35,XL:60}`).
  - `simulate({plan, minutes, slots, scheduling, state?, now?})` → `{ makespan_ms, by_task: {id:{start_ms,end_ms}} }`.
    A list-scheduling simulation of the real scheduler (rolling: critical path first, ownership overlap and
    slots; waves: barrier per wave). Adds a fixed verification cost per task (`estimates.verify_minutes`,
    default 2).
- `plan check` prints `estimate: ~1h10m with 7 slots (waves ~2h05m, one agent ~4h30m)`; JSON `estimate`
  `{ rolling_ms, waves_ms, serial_ms, minutes_per_complexity, source: 'history'|'defaults', samples }`.
- New config `time_budget_minutes` (default null). When the rolling estimate exceeds it, `plan check` warns and
  names the critical-path tasks to split (the L/XL ones on the path).
- Dispatch event and `tasks dispatch` JSON carry `estimate_ms` per task.

### P8 Overdue agents (engine)
- `annotateLocks` marks a lock `overdue: true` when it has run longer than `overdue_factor` (default 2) × its
  estimate, even while it still writes files (stale stays as is). `lock list` shows `OVERDUE`, `tasks ready`
  JSON gains `overdue: [task_id]`.
- `refreshProgress` also writes `progress.eta_ms` (simulated remaining makespan from now with current states and
  running locks) into `state.json` and the progress event.

### P9 Faster checks and incremental security review (engine)
- `parallel_checks: "auto"` (new default) = max(2, min(8, cpus − 1)); a number still wins.
- `review pending|mark|status --kind code|security` (default `code`): `review.json` keeps one record per kind
  (`tasks.T.code`, `tasks.T.security`; an old flat record reads as `code`). Security review then runs
  incrementally during execution as well; the final security review covers only `--kind security` pending.

### P10 Skills, docs, live view
- run/ship: dispatch `security-engineer` alongside `code-reviewer` on incremental batches (`--kind security`);
  on an OVERDUE lock, look at the agent (its transcript/output), and if it is looping, stop it, release the lock
  and re-dispatch with a narrower packet or split the task via re-plan; never wait silently.
- plan: present the estimate; with `time_budget_minutes` exceeded, split the named tasks before submitting.
- docs/README/CHANGELOG (1.6.0 entry extended).
- Live view: ETA in the band (`~38m left`) from `progress.eta_ms`; overdue tasks marked `⌛` in pane and band.

| Agent | Owns |
|---|---|
| F estimate | `lib/estimate.mjs` (new), `lib/plan.mjs`, `cmd/plan.mjs`, `cmd/tasks.mjs`, `lib/progress.mjs`, `lib/locks.mjs`, `cmd/lock.mjs`, `lib/status.mjs`, `lib/config.mjs`, `schemas/config.schema.json`, `templates/ai-eos.config.json`, `tests/unit/estimate.test.mjs` |
| G checks+review | `cmd/check.mjs`, `lib/review.mjs`, `cmd/review.mjs`, `tests/unit/review.test.mjs`, `tests/unit/checks-auto.test.mjs` |
| H skills/docs | `skills/**`, `agents/**`, `docs/**`, READMEs, CHANGELOG |
| I live view | `hooks/live/**`, `types/index.d.ts`, `hooks/register.tsx` |

Acceptance: PAR-9 the estimate matches a hand-computed schedule on a fixture; PAR-10 an over-budget plan warns
and names the tasks; PAR-11 a lock past 2× estimate is OVERDUE; PAR-12 `auto` resolves within [2,8];
PAR-13 code and security reviews are tracked separately and old review.json still reads.

## Round 3: every stage fans out, and the run proves it

Audit after round 2 (what still runs one agent or the orchestrator alone):

| Stage | Before round 3 | Remaining serial work |
|---|---|---|
| analyze | 3 analysts in parallel | one repository analyst surveys the whole repo (the slowest of the three on a big repo); one requirement analyst reads every source document |
| plan | orchestrator alone | the whole decomposition is written by one session |
| run | rolling, critical path first | — |
| review | incremental, code + security | — |
| verify | checks in parallel, parallel recovery | QA coverage review starts only after the checks |
| ship | run → review → verify | final reviewers and the mandatory check run wait for each other |
| release | gate → notes | documentation check waits for the notes |
| hooks | ~60–110 ms per tool call (measured) | not a bottleneck |
| measurement | per-task agent time only | no view of how parallel each stage really was |

### P11 Analysis fan-out (engine + skills)
- `aieos analyze shards [--max N] [--json]` splits the tracked source tree (git ls-files, else a walk; `engineering/`
  and artifact dirs excluded) into ≤ N shards of similar file counts by top-level directory, splitting a dominant
  directory one level deeper. Default N = min(max_parallel_agents − 2, ceil(files / 300)), at least 1.
  JSON `{ files, shards: [{ id: 'S1', globs: [...], files }] }`.
- One `repository-analyst` per shard (`REPO-NNN` each, consecutive numbers), all in one message with the two other
  analysts. Each writes `engineering/.ai-eos/analysis/<TASK_ID>.md` (policy: the analysts may write only their own
  task's fragment there).
- `aieos analyze merge [--json]` replaces the region between `<!-- ai-eos:survey:start -->` and
  `<!-- ai-eos:survey:end -->` in `engineering/repo-analysis.md` with the fragments in shard order (markers
  appended when missing). Idempotent.
- Several requirement sources (files) → one `requirement-analyst` per source, fragments merged the same way into
  `requirements.md` between `<!-- ai-eos:requirements:start/end -->` (`aieos analyze merge --kind requirements`).
  REQ IDs: each analyst gets a reserved ID range from the orchestrator (`REQ-100…199`, `REQ-200…299`).

### P12 Planning fan-out (engine + new agent + skills)
- New read-only agent `task-planner` (model routing like architecture-analyst). The orchestrator groups the
  requirements (by module/ownership area from the survey) and dispatches one planner per group in one message
  (`PLANDR-NNN`), with the group's REQ IDs, the survey and the task-ID range it may use (`BE-100…`).
- Each planner writes `engineering/.ai-eos/drafts/<TASK_ID>.json` = `{ tasks: [task…] }` (task schema) and
  reports. `depends_on` may name tasks of other groups.
- `aieos plan merge [--json]` merges all drafts into `tasks.json` (keeps tasks already there, refuses duplicate IDs
  with a clear list, checks every `depends_on` resolves), then runs `plan check` and prints its result (errors,
  overlaps, parallelism, estimate). The orchestrator fixes cross-group seams and overlaps, then submits.

### P13 Overlapping stages (skills)
- ship: the final code/security reviewers start in the background, and the mandatory `check run-many` runs at the
  same time (reviewers write no code). Corrections after findings → `--if-stale` re-runs exactly what changed.
- verify: `qa-engineer` coverage review starts in the background at the start, alongside the checks.
- release: the documentation check (documentation-management) runs alongside `release-engineer`.

### P14 Concurrency report (engine + hook)
- New `SubagentStart` command hook (`hooks/scripts/subagent-start.mjs`) appends an `agent` event
  `{ action: 'start', agent_type, agent_id }`; `subagent-stop` appends `{ action: 'stop', agent_type, agent_id,
  task_id }`. AI-EOS agents only; never blocks.
- `aieos report timing` gains a "Concurrency per stage" table: wall time, agent-busy time, average and peak agents
  running, and **orchestrator-only time** (stage time with no agent running). A stage with agents dispatched but
  average < 1.5 or orchestrator-only > 50 % is flagged `serial`. JSON `concurrency: { STAGE: { wall_ms,
  agent_ms, avg, peak, solo_ms, flag } }`.

| Agent | Owns |
|---|---|
| J fan-out engine | `scripts/lib/shards.mjs`, `scripts/cmd/analyze.mjs`, `scripts/lib/drafts.mjs`, `scripts/cmd/plan.mjs` (merge subcommand), `scripts/lib/policy.mjs`, `scripts/lib/cli.mjs`, `scripts/lib/models.mjs` (task-planner routing), `scripts/lib/agents.mjs` (if it lists agents), `tests/unit/fanout.test.mjs` |
| K concurrency | `hooks/scripts/subagent-start.mjs` (new), `hooks/scripts/subagent-stop.mjs`, `hooks/hooks.json`, `scripts/lib/timing.mjs`, `scripts/lib/events.mjs` (comment), `tests/unit/concurrency-report.test.mjs` |
| L skills/docs | `skills/**`, `agents/**` (new `task-planner.md`), `docs/**`, READMEs, CHANGELOG |

Acceptance: PAR-14 shards are balanced, cover every file once and respect N; PAR-15 merge is idempotent and keeps
shard order; PAR-16 plan merge assembles drafts, refuses duplicates and unresolved dependencies; PAR-17 the
concurrency table computes avg/peak/solo on a fixture event log and flags a serial stage; PAR-18 policy lets an
analyst write only its own fragment and a planner only its own draft.
