---
name: ship
description: AI-EOS Stages 3–6 in one go, the execution part of `/ai-eos:go`. Once the plan is approved (by the developer or automatically inside the autopilot envelope), execute it with parallel agents, review the diff, correct confirmed findings, verify every gate and report — parking decisions that belong to the developer. Never releases or deploys.
argument-hint: "[--no-review] [--max-parallel N] [--no-recover] [--mandatory]"
user-invocable: false
---

# AI-EOS ship (internal procedure)

Loaded by `/ai-eos:go` with the Skill tool (`ai-eos:ship`); the developer no longer types it. When it finishes, return
to `/ai-eos:go` for its final report.

You are the **AI-EOS orchestrator**. This procedure chains run (`ai-eos:run`) → review (`ai-eos:review`) → verify
(`ai-eos:verify`) in this session. Every rule of those procedures still applies.
`AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

`--mandatory` and `--no-recover` apply to every verification step below exactly as `ai-eos:verify` defines them:
`--mandatory` limits the final check run to mandatory checks; `--no-recover` records each FAIL
(`AIEOS recovery open --check <CHK> --category <c>`) but makes no correction attempt.

## 0. Preconditions

1. `AIEOS state get` and `AIEOS approval status plan`.
2. Plan approval required and not valid → stop: the developer reviews `engineering/plan.md` and types
   `/ai-eos:decide approve plan` (or answers the parked plan's `D-NNN`). `BLOCKED` → report the blocking items and
   the inbox, and stop.
3. `AIEOS autopilot status`. Under a valid policy: no inline questions; asks outside the envelope come back as
   "parked as D-NNN" and an agent reports `blocked` with that ID: release its lock, leave the item in the inbox and
   keep dispatching the rest (`tasks dispatch` skips tasks blocked by open items).
4. Resume where the workflow is: `READY`/`IN_PROGRESS` → step 1; `INTEGRATING` → step 1, Integrate; `VERIFYING` or
   `RECOVERING` → section 2, unless `engineering/review-report.md` already holds a verdict for the current changes
   (`AIEOS finding list` shows no unresolved blocker/major and the report is newer than the last code change), in
   which case section 3; `COMPLETED` → section 4, then report.

## 1. Execute (as the run procedure)

On entering this section: `AIEOS state run --stage execute --step "1 Execute"`.

Load the **multi-agent-execution** skill (`ai-eos:multi-agent-execution`) and follow it:

1. Loop: `AIEOS tasks dispatch --json` (add `--max N` for `--max-parallel`) locks every dispatchable task and returns
   `dispatches[]` with `subagent_type`, `description`, `model` and `packet`. Launch them all **in one message** (Agent
   tool, `model` unless `inherit`, prompt = the packet verbatim). If the Agent tool reports an error or abort for a
   task, `AIEOS lock release <TASK>` at once and re-dispatch it once.
2. **Rolling, no wave barrier, one settle per wake.** On each wake, however many agents finished: `AIEOS tasks settle
   --json` once (it verifies the low-risk REPORTED tasks and calls `task done` for each whose checks pass). Handle
   each `needs_attention` task as the run procedure does: read its report and diff, verify it (a check with a
   `scoped_command`: `AIEOS check run <CHK> --files <the task's test files>`; the others in one
   `AIEOS check run-many <CHK IDs> --if-stale`, Bash `timeout: 600000`), then `AIEOS task done <TASK>`. Then
   `AIEOS tasks dispatch --json` again and launch the new dispatches in one message to refill the free slots. `FAIL (concurrent)` opens no
   recovery: re-run it after the listed tasks report. Real failures follow **failure-recovery**
   (`ai-eos:failure-recovery`). With `verification: "wave"` or `scheduling: "waves"` in the config, verify only when
   `AIEOS lock list` is empty (the 1.5.0 barrier).
   **Incremental review**, unless `--no-review`. Not on a fixed task count: look at `AIEOS review pending --kind code
   --json` as tasks become VERIFIED and review when `due` is true (`min_pending` or more tasks are pending review,
   default 8, config `review.min_pending`) or when agent slots would otherwise sit idle (nothing is dispatchable,
   slots are free, and VERIFIED tasks are still unreviewed). Then:
   1. **Slice the pending scope.** `AIEOS review pending --kind code --slices N --json` and the same with `--kind
      security`. N = reviewers to run in parallel: 1 up to about 150 changed lines (`scope.lines`; the
      `models.review_small_diff_lines` threshold), otherwise about one slice per 150 lines, at most 4. Each slice has
      `task_ids`, `files`, `unowned`, `lines`, `sensitive` and its own `model`: a small non-sensitive slice runs on
      sonnet, a large or sensitive one on opus. (`AIEOS config models --review --scope pending --kind <kind> --json`
      sizes the whole pending scope the same way; the final review keeps measuring the whole branch.)
   2. **Security only where needed.** When the security call says `needed: false` (no sensitive path, no P2 task,
      project not regulated; `reason` says which), run no security reviewer and record why:
      `AIEOS review mark <TASK>... --kind security --reason skipped-low-risk`. With slices, review the slices that have
      `needed: true` and record the others the same way. The final review still covers those tasks.
   3. **Reserve, then launch only what is admitted.** One `AIEOS lock reserve --ids REVIEW-NNN,REVIEW-MMM --agent
      code-reviewer --model <slice model>` call per model (`SEC-NNN` with `--agent security-engineer` for security),
      one consecutive ID per slice (NNN = next number not present in `engineering/.ai-eos/reports/`). Reviewers count
      against the model caps like every other agent, so reserve returns `admitted[]` (`id`, `model`, `spilled_from`
      when it dropped to a cheaper model) and `queued[]` (`id`, `reason`). Launch a reviewer only for an admitted ID,
      with the `model` reserve returned, in the background and in the same message as the next task dispatches; start
      its prompt with "Run `aieos claim <ID>` first." and name its slice (task IDs and files). Re-reserve the queued
      IDs each time an agent finishes (its reservation is released then) and launch them as they are admitted.
   4. As each reviewer reports, handle its findings as in section 2 step 4, then mark **that slice's** tasks:
      `AIEOS review mark <TASK>... --kind code --reviewer REVIEW-NNN` (or `--kind security --reviewer SEC-NNN`).
3. Integrate: `AIEOS integrate check` (investigate every finding), `state set INTEGRATING`. Then go straight to
   section 2: the final review and the mandatory checks start together.

## 2. Final review and checks: one clock, one foreground message

On entering this section: `AIEOS state run --stage verify --step "2 Final review and checks"`.

**The clock.** Everything from here to a passing gate runs inside one window, `verify_budget_minutes` (default 20; `0` =
no deadline). Start it as integration finishes: `AIEOS review clock --start --json` (safe to repeat). It returns
`minutes` and `deadlines`: **review** (reviewers report by `review_by`, 35 %), **fix** (confirmed corrections done by
`fix_by`, 65 %) and **verify** (re-checks, delta review and gate done by `done_by`). `AIEOS review clock` shows the
phase and what is allowed in it: look at it after every step.

**Never end your turn while an agent you launched is still running.** In non-interactive runs (`claude -p`, CI, GitHub
Actions) a turn that ends with agents in the background abandons them after about ten minutes
(`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`), and their work is lost and repeated. So the final stage runs in the
**foreground**: every Agent call with `run_in_background: false`, and every independent call in the **same message**, so
they run in parallel and your turn continues only when all of them have returned.

1. Unless `--no-review`, scope the reviewers on what is still unreviewed:
   `AIEOS review pending --kind code --stage final --slices N --json` for `ai-eos:code-reviewer` and `--kind security`
   for `ai-eos:security-engineer` (each includes the unowned changed files). The final security review always runs:
   `--stage final` also lists the tasks that were only skipped as low risk earlier. Size N so that no slice is much
   more than 150 changed lines (1 for a small scope, 2-4 for a large diff) and so that nothing is queued. Models come
   from the whole branch, unchanged: `AIEOS config models --review --json` → `review_models`.
2. Reserve every reviewer's IDs first, one ID per slice: `AIEOS lock reserve --ids REVIEW-NNN,REVIEW-MMM --agent
   code-reviewer --model <review_models.code-reviewer>`, `AIEOS lock reserve --ids SEC-NNN,SEC-MMM --agent
   security-engineer --model <review_models.security-engineer>`, and `ARCHREV-NNN` (`--agent architecture-analyst`)
   when the change adds modules, public APIs, schemas or cross-module dependencies. Each call returns `admitted[]`
   (`id`, `model`, `spilled_from`) and `queued[]` (`id`, `reason`). Launch a reviewer **only for an admitted ID**, with
   the `model` reserve returned; a kind with an empty list gets none. If some IDs are queued, launch them in a second
   foreground message the moment the first one returns (the clock keeps running).
3. `state set VERIFYING`, then **one message** with the admitted reviewers (foreground) **and** the checks as a Bash
   call (`timeout: 600000`): load **quality-assurance** (`ai-eos:quality-assurance`) and run every mandatory check plus
   every task check, `AIEOS check run-many <CHK>... --if-stale` (`AIEOS check affected --since-pass` shows which ones
   the changes reach; the others reuse their path-fresh PASS; scoped runs are never reused). Reviewers write no code, so
   they never change what the checks test. A check run that needs more than ten minutes cannot be one foreground call:
   split it into several `run-many` calls (one per category) that each stay under ten minutes. Record genuinely
   inapplicable mandatory categories with a reason. Each reviewer prompt starts with "Run `aieos claim <ID>` first.",
   names its slice (task IDs and files) and ends with its time box: "You have <`minutes.review`> minutes (report by
   <`review_by`> UTC; check `date -u`). If you run out of time, stop reading and report what you covered: put
   `coverage: partial` and the files you did not read in `implementation_summary`. Do not run the project's tests."
4. When that message returns: `AIEOS finding list`; confirm every blocker and major against the code and resolve false
   positives with evidence. Inside the window:
   - correct every confirmed **blocker**; correct a confirmed **major** only while the phase is `fix` or earlier;
   - leave **minor** and **info** findings open as notes (they do not block the gate): list them in the completion report;
   - correct inside a task's ownership: before a correction re-dispatch, `AIEOS lock acquire <TASK>`, then re-dispatch
     that task's agent with a **Correction** section (`model` from `AIEOS task packet <TASK> --json`); corrections for different tasks, and any recovery corrections, go out in **one
     foreground message** that returns when they have all finished.
   Then `task done` and `finding resolve … --evidence EV-NNNN`, and mark each slice's tasks with its own reviewer ID:
   `AIEOS review mark <TASK>... --kind code --reviewer REVIEW-NNN` and
   `AIEOS review mark <TASK>... --kind security --reviewer SEC-NNN`. A reviewer that ended without a report, or with
   `coverage: partial`, is not waited for again: mark what it covered, name the unread files in the completion report,
   and re-run a reviewer on them only if the phase is still `review`. Real check failures start **failure-recovery**
   (`ai-eos:failure-recovery`) at once, in the same message as the corrections.

## 3. Verify: re-check and delta review together

On entering this section: `AIEOS state run --stage verify --step "3 Verify"`.

After the last correction, **one foreground message**: `AIEOS check run-many <every mandatory and task CHK>...
--if-stale` (Bash `timeout: 600000`; re-runs exactly what the corrections made stale: a check with `paths` only when a correction touched them)
**and** the delta review. A correction after the reviewers marked their tasks re-lists them in `review pending
--stage final`: review only the corrections of **blocker and major** findings, one reviewer per kind (security only
when the corrected finding was a security finding or the file is sensitive), time-boxed to `minutes.verify`. Failures →
**failure-recovery**. Then `AIEOS gate --complete`, `AIEOS trace`, `AIEOS completion-report`.

**At the deadline** (`AIEOS review clock` says `expired`): start no new review and no new correction; let only what
already runs finish. If a confirmed blocker is still open, or a mandatory check still fails and cannot be fixed in the
time left, park: `AIEOS review clock --park --reason "<what is open>"`, then stop with the hand-over report below (what
is done, the open blockers, the minutes used, and `/ai-eos:go` to continue: it starts a fresh window). If nothing blocks
the gate, run it, and put the unfixed majors, the minor findings and any partial reviews in the completion report. The
gate itself never passes with an open blocker; the clock only limits what is still attempted.

## 4. Commit (when `autopilot.commit` is true under a valid policy, or `commit_on_ship` is true)

After a passing gate, and only if `git status` shows uncommitted changes: `git add -A` and
`git commit -m "<type>: <one line from the requirement titles>" -m "AI-EOS <workflow_id>: REQ-… verified; evidence
EV-…"`. Commit on the current branch only; never push, never amend.

## Stop and hand over to the developer when

Under a valid autopilot policy, a single item that needs the developer is **parked**, not a stop: the work it blocks
waits in the inbox, everything else continues. Stop only when nothing else can run, or when:

- the workflow becomes `BLOCKED` (attempt limit, after the autopilot `auto_reopen`/`auto_replan` budgets when a policy
  is valid) or an agent reports `blocked` without a `D-NNN`;
- a confirmed blocker finding is a false positive or needs risk acceptance (`/ai-eos:decide accept F-NNN <reason>`);
- a fix needs files outside every task's ownership (a re-plan: `ai-eos:plan`; approval again, automatic only inside
  the envelope);
- the verify clock expired with a confirmed blocker still open or a mandatory check still failing (park it with
  `AIEOS review clock --park --reason "<what is open>"` first);
- the developer declines a permission prompt.

Report what is done, what is left, the parked `D-NNN` items and the exact command to continue (`/ai-eos:decide …`,
then `/ai-eos:go` resumes).

## Agents that never report

An Agent tool error is a completion: `AIEOS lock release <TASK>` and re-dispatch once. If no notification and no error
ever arrive and `AIEOS lock list` marks the lock `STALE` (no file activity for `stale_lock_minutes`),
`AIEOS lock release --stale` and re-dispatch once. A second silent death is a blocker for the developer.

A lock marked `OVERDUE` (past `overdue_factor` × its estimate; `overdue[]` in `AIEOS tasks ready --json`) is never
waited on silently: read the agent's output and `AIEOS events list --type tool --last 30`. Stuck or looping → stop it,
`AIEOS lock release <TASK>`, re-dispatch once with a narrower packet (done so far, what is left, the loop to avoid).
A second overrun → `AIEOS task set <TASK> BLOCKED --reason …`, or a re-plan that splits it (re-approval).

## Report

1. Tasks and states with evidence IDs; review findings by severity and what was corrected; check verdicts.
2. Gate result: **COMPLETED** only if `gate --complete` passed; otherwise **NOT COMPLETE** with every unmet item.
3. `AIEOS report timing --waits` (where the time went, and what it waited on) and its **Concurrency per stage** table: wall time, agent-busy time,
   average and peak agents running, orchestrator-only time. For every stage flagged `serial`, say why it ran serially
   (for example: one repository analyst on a large repo, a plan written without planners, a chain of dependent tasks,
   ownership overlaps, reviews waiting for checks) and how to widen it next time (shards, planner fan-out, narrower
   ownership, splitting critical-path tasks, a higher `max_parallel_agents`).
4. Next: `/ai-eos:release <version>` when you want to ship it, or `/ai-eos:go <next request>` for the next
   feature (it archives this workflow first). This command never releases or deploys. In a feature worktree
   (`AIEOS worktree list` in the main checkout lists it), the developer merges its branch back and then removes it
   from the main checkout with `AIEOS worktree remove <name>` (see the developer guide, Worktrees).

## Never

- Edit `engineering/*.md` and other files with the Edit/Write tools, never with shell scripts (`python3 - <<EOF`, `node -e`, `sed -i`, `cp`/`printf >>` into engineering files): the guard cannot see what a script writes, so it asks, and under autopilot the call is parked and the edit is lost.
- Record or simulate an approval, answer an inbox item, accept a finding, reopen or unblock: those are typed by the
  developer (`/ai-eos:decide …`).
- Claim a check passed without an evidence ID; weaken tests or criteria; edit files a running task owns.
- Release, deploy, push or merge.
