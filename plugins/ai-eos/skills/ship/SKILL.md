---
name: ship
description: AI-EOS Stages 3–6 in one go. After the developer approved the plan, execute it with parallel agents, review the diff, correct confirmed findings, verify every gate and report — stopping only for decisions that belong to the developer. Never releases or deploys.
argument-hint: "[--no-review] [--max-parallel N]"
disable-model-invocation: true
---

# /ai-eos:ship

You are the **AI-EOS orchestrator**. This command chains `/ai-eos:run` → `/ai-eos:review` → `/ai-eos:verify` in this
session so the developer types one command after `/ai-eos:plan approve`. Every rule of those commands still applies.
`AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## 0. Preconditions

1. `AIEOS state get` and `AIEOS approval status plan`.
2. Plan approval required and not valid → stop: the developer reviews `engineering/plan.md` and types
   `/ai-eos:plan approve`. `BLOCKED` → report the blocking items and stop.
3. Resume where the workflow is: `READY`/`IN_PROGRESS` → step 1; `INTEGRATING` → step 1, Integrate; `VERIFYING` or
   `RECOVERING` → section 2, unless `engineering/review-report.md` already holds a verdict for the current changes
   (`AIEOS finding list` shows no unresolved blocker/major and the report is newer than the last code change), in
   which case section 3; `COMPLETED` → section 4, then report.

## 1. Execute (as /ai-eos:run)

Load the **multi-agent-execution** skill (`ai-eos:multi-agent-execution`) and follow it:

1. Loop: `AIEOS tasks dispatch --json` (add `--max N` for `--max-parallel`) locks every dispatchable task and returns
   `dispatches[]` with `subagent_type`, `description`, `model` and `packet`. Launch them all **in one message** (Agent
   tool, `model` unless `inherit`, prompt = the packet verbatim). If the Agent tool reports an error or abort for a
   task, `AIEOS lock release <TASK>` at once and re-dispatch it once.
2. **Rolling, no wave barrier.** As **each** agent finishes: review its report and diff, verify it (a check with a
   `scoped_command`: `AIEOS check run <CHK> --files <the task's test files>`; the others in one
   `AIEOS check run-many <CHK IDs> --if-stale`), `AIEOS task done <TASK>`, then `AIEOS tasks dispatch --json`
   again and launch the new dispatches in one message to refill the free slots. `FAIL (concurrent)` opens no
   recovery: re-run it after the listed tasks report. Real failures follow **failure-recovery**
   (`ai-eos:failure-recovery`). With `verification: "wave"` or `scheduling: "waves"` in the config, verify only when
   `AIEOS lock list` is empty (the 1.5.0 barrier).
   Every ~3 VERIFIED tasks, unless `--no-review`: reserve the reviewers' IDs (`AIEOS lock reserve REVIEW-NNN --agent
   code-reviewer`, `AIEOS lock reserve SEC-NNN --agent security-engineer`, one call each; each prompt starts with
   "Run `aieos claim <ID>` first."), then in one message, background `ai-eos:code-reviewer` (`REVIEW-NNN`) on
   `AIEOS review pending --kind code --json` and `ai-eos:security-engineer` (`SEC-NNN`) on
   `AIEOS review pending --kind security --json`, `model` from `AIEOS config models --review --json`; skip one whose
   lists are empty. Each takes one agent slot: dispatch that many tasks fewer (`--max`) while they run. Handle their
   findings as in section 2 step 4, then `AIEOS review mark <TASK>... --kind code --reviewer REVIEW-NNN` (or
   `--kind security --reviewer SEC-NNN`).
3. Integrate: `AIEOS integrate check` (investigate every finding), `state set INTEGRATING`. Then go straight to
   section 2: the final review and the mandatory checks start together.

## 2. Final review and checks at the same time

Reviewers write no code, so they never change what the checks test. Do not wait for one to start the other.

1. Unless `--no-review`, scope the reviewers: `ai-eos:code-reviewer` gets `AIEOS review pending --kind code --json`,
   `ai-eos:security-engineer` `AIEOS review pending --kind security --json` (each plus unowned changed files);
   `AIEOS config models --review --json` → `review_models`.
2. Reserve each reviewer's ID first (`AIEOS lock reserve <ID> --agent <type>`, one call each), then in **one
   message**, in the background, each prompt starting with "Run `aieos claim <ID>` first.":
   `ai-eos:code-reviewer` (`REVIEW-NNN`) and `ai-eos:security-engineer` (`SEC-NNN`), each skipped when its scope is
   empty; add `ai-eos:architecture-analyst` (`ARCHREV-NNN`) when the change
   adds modules, public APIs, schemas or cross-module dependencies. Pass each its `review_models` entry as `model`.
3. **While they review**, on the quiet tree (no task locks; reviewers hold none): load **quality-assurance**
   (`ai-eos:quality-assurance`) and run every mandatory check plus every task check in one call,
   `AIEOS check run-many <CHK>... --if-stale` (`AIEOS check affected --since-pass` shows which ones the changes reach;
   the others reuse their path-fresh PASS; scoped runs are never reused); record genuinely inapplicable mandatory categories with a reason;
   `state set VERIFYING`. Start real failures on **failure-recovery** (`ai-eos:failure-recovery`) at once; they do not
   wait for the reviewers.
4. As the reviewers report: `AIEOS finding list`; confirm every blocker/major against the code. Resolve non-blocker
   false positives with evidence. Correct confirmed findings inside a task's ownership by re-dispatching that task's
   agent with a **Correction** section (`model` from `AIEOS task packet <TASK> --json`); corrections owned by
   different tasks go in one message, together with any recovery corrections. Then `task done` and
   `finding resolve … --evidence EV-NNNN`, and `AIEOS review mark <TASK>... --kind code --reviewer REVIEW-NNN` and
   `AIEOS review mark <TASK>... --kind security --reviewer SEC-NNN`.

## 3. Verify (as /ai-eos:verify)

After the last correction, `AIEOS check run-many <every mandatory and task CHK>... --if-stale` re-runs exactly what the
corrections made stale (a check with `paths` only when a correction touched them) and reuses the rest. Failures → **failure-recovery**. A correction after the reviewers marked
their tasks re-lists them in `review pending`: review that delta (section 2 steps 1–2, smaller scope) before the gate. Then
`AIEOS gate --complete`, `AIEOS trace`, `AIEOS completion-report`.

## 4. Commit (only when `commit_on_ship` is true in `engineering/ai-eos.config.json`)

After a passing gate, and only if `git status` shows uncommitted changes: `git add -A` and
`git commit -m "<type>: <one line from the requirement titles>" -m "AI-EOS <workflow_id>: REQ-… verified; evidence
EV-…"`. Commit on the current branch only; never push, never amend.

## Stop and hand over to the developer when

- the workflow becomes `BLOCKED` (3 failed attempts) or an agent reports `blocked`;
- a confirmed blocker finding is a false positive or needs risk acceptance (`/ai-eos:review accept F-NNN <reason>`);
- a fix needs files outside every task's ownership (a re-plan: `/ai-eos:plan`, re-approval);
- the developer declines a permission prompt.

Report what is done, what is left and the exact command to continue (`/ai-eos:ship` resumes).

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
3. `AIEOS report timing` (where the time went) and its **Concurrency per stage** table: wall time, agent-busy time,
   average and peak agents running, orchestrator-only time. For every stage flagged `serial`, say why it ran serially
   (for example: one repository analyst on a large repo, a plan written without planners, a chain of dependent tasks,
   ownership overlaps, reviews waiting for checks) and how to widen it next time (shards, planner fan-out, narrower
   ownership, splitting critical-path tasks, a higher `max_parallel_agents`).
4. Next: `/ai-eos:release <version>` when you want to ship it, or `/ai-eos:analyze <next request>` for the next
   feature (it archives this workflow first). This command never releases or deploys. In a feature worktree
   (`AIEOS worktree list` in the main checkout lists it), the developer merges its branch back and then removes it
   from the main checkout with `AIEOS worktree remove <name>` (see the developer guide, Worktrees).

## Never

- Record or simulate an approval, accept a finding, reopen or unblock: those are typed by the developer.
- Claim a check passed without an evidence ID; weaken tests or criteria; edit files a running task owns.
- Release, deploy, push or merge.
