# AI-EOS 1.6.0: parallel development everywhere

Status: IMPLEMENTED (engine, skills, docs, live view; full suite green). Not yet exercised on a live multi-hour run.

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
