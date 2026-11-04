---
name: review
description: AI-EOS Stage 4. Review implemented changes with the code reviewer, security engineer and (for structural changes) architecture analyst in parallel, verify their findings against the code, record them in review-report.md, and drive corrections.
argument-hint: "[base-ref | files...] [--security] [--architecture]"
user-invocable: false
---

# AI-EOS review (internal procedure)

Loaded by `/ai-eos:go` (through `ai-eos:ship`, or directly with the Skill tool, `ai-eos:review`); the developer no
longer types it. When it finishes, return to the procedure that loaded it.

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## Risk acceptance

The developer accepts a finding's risk by typing `/ai-eos:decide accept F-NNN <reason>`; the hook records it. The 1.7
typed `/ai-eos:review accept F-NNN <reason>` is retired since 1.9: the hook records nothing and prints the
`/ai-eos:decide accept …` line; if you see it, run `AIEOS finding list`, report the finding's status verbatim, and stop. You cannot accept findings yourself, and
autopilot never does.

## 1. Scope

- A base ref in the arguments → `git diff --name-only <base>...HEAD` plus uncommitted changes.
- Files in the arguments → those files.
- Default → the merge-base with the default branch (`git merge-base HEAD origin/HEAD`, else `main`/`master`) plus
  uncommitted changes (`git status --porcelain`). In repositories without that history, use the working tree.
- Map files to plan tasks (ownership) and requirements. Run `AIEOS integrate check`.
- After a run with incremental review (default scope only): each reviewer's scope is its own pending list,
  `AIEOS review pending --kind code --stage final --slices N --json` for the code reviewer and `--kind security` for the
  security engineer (tasks not yet reviewed for that kind or changed since, plus changed files no task owns; the
  security list also re-lists tasks that were only recorded as `skipped-low-risk`, so the final security review always
  runs). `slices[]` partitions the list for parallel reviewers, balanced by changed lines (`task_ids`, `files`,
  `unowned`, `lines`, `sensitive`): N = 1 for a small scope, 2-4 for a large diff. Skip a reviewer whose list is
  empty. A base ref, files or `--security` in the arguments mean the full scope above: split its changed files by
  task ownership into N groups of similar size, one reviewer per group.
- This procedure is the final review of a diff. The incremental reviews during a run (`review pending` without
  `--stage final`, sized with `AIEOS config models --review --scope pending`) follow `ai-eos:ship`: they run when 8 or
  more tasks are pending review or slots would sit idle, and skip the security review when the pending scope is low
  risk (`needed: false`).

## 2. Dispatch reviewers (read-only, in one message)

Task IDs use reserved prefixes; NNN is the next number not present in `engineering/.ai-eos/reports/`, and a kind with
several slices takes consecutive numbers. Reserve every reviewer's IDs before the dispatch message, one ID per slice:
`AIEOS lock reserve --ids REVIEW-NNN,REVIEW-MMM --agent code-reviewer --model <m>`,
`AIEOS lock reserve --ids SEC-NNN,SEC-MMM --agent security-engineer --model <m>`,
`AIEOS lock reserve ARCHREV-NNN --agent architecture-analyst` (a refused reservation means an ID is taken: use the
next number). Reviewers count against the model caps like every other agent, so each call returns `admitted[]`
(`id`, `model`, `spilled_from` when it dropped to a cheaper model) and `queued[]` (`id`, `reason`). Launch a reviewer
**only for an admitted ID**, with the `model` reserve returned, all in one message, in the **foreground**
(`run_in_background: false`), so your turn returns only when every reviewer has finished (a turn that ends with
background agents running abandons them after about ten minutes in non-interactive runs). Launch queued IDs in a
second foreground message right after the first returns. End each reviewer's prompt with its time box (`ai-eos:ship`
section 2: the minutes the verify clock gives the review phase, `coverage: partial` if it runs out). Start each reviewer's prompt with "Run `aieos claim <ID>` first." (AIEOS path spelled out), so the hook
binds it to its reservation, and name its slice: its task IDs and files.

- `ai-eos:code-reviewer` (`REVIEW-NNN`, one per slice): its slice's files (or the `review pending --kind code` list), base,
  related tasks with acceptance criteria and report summaries.
- `ai-eos:security-engineer` (`SEC-NNN`, one per slice): its slice's files (or the `review pending --kind security`
  list), AIEOS path, the `regulated` flag from config. Included unless its pending list is empty; it is the only
  reviewer when `--security` is the only flag.
- `ai-eos:architecture-analyst` (`ARCHREV-NNN`): when `--architecture` is given or the changes add modules, public
  APIs, schemas or cross-module dependencies.

For every reviewer of this final review, pass `model` from `AIEOS config models --review [--base <ref>] --json`
(`review_models.<name>`, same base as the scope; omit it when `inherit`; reserve may return a cheaper `model` when the
family is at its cap: use the one it returns). The whole branch is measured: small diffs without sensitive files are
reviewed by a faster model, large or sensitive ones by the strongest.

Reviewers write no files. Their `findings` are imported into `engineering/review-report.md` by the SubagentStop hook.

## 3. Verify findings

1. `AIEOS finding list`. For every blocker and major finding, open the cited code and confirm it.
2. False positives:
   - non-blocker → `AIEOS finding resolve F-NNN --note "false positive: <evidence>"`;
   - blocker → the developer decides; they may type `/ai-eos:decide accept F-NNN <reason>`. Never close a
     blocker by citing unrelated evidence. Under a valid autopilot policy do not ask inline: list it in the final
     report with that exact line, and continue with the rest.
3. Fill the narrative sections of `review-report.md` (Scope table, review notes per area, Verdict:
   `changes required` while any blocker is open).

## 4. Correct confirmed findings

For each confirmed blocker/major inside an existing task's ownership:

1. If the workflow is `COMPLETED`: `AIEOS state set VERIFYING --reason "review corrections"`.
2. `AIEOS lock acquire <TASK>` and `AIEOS task packet <TASK>`.
3. Append a **Correction** section to the packet: finding ID, location, failing scenario, recommendation.
   Dispatch the task's agent with it, with `model` from `AIEOS task packet <TASK> --json`.
4. After the agent reports: verify it as the run procedure does (a check with a `scoped_command`:
   `AIEOS check run <CHK> --files <the task's test files>`; otherwise `AIEOS check run-many <the task's CHK IDs>
   --if-stale`), then `AIEOS task done <TASK>`.
5. `AIEOS finding resolve F-NNN --note "<what changed>" --evidence EV-NNNN`, citing the PASS evidence of that run.

Corrections owned by different tasks with disjoint ownership run in parallel: lock each, dispatch them in one message,
then `check run-many` their checks together.

Once a reviewer's findings are handled, mark the tasks of its slice: `AIEOS review mark <TASK>... --kind code
--reviewer REVIEW-NNN` or `--kind security --reviewer SEC-NNN`. `AIEOS review status --kind code|security` shows what
is reviewed (and how many tasks only had a skipped security review).

A finding that needs files outside every task's ownership is a re-plan (`ai-eos:plan`; approval again, automatic
only inside the autopilot envelope).

## 5. Report

Findings by severity with locations, what was verified, corrections made, integration results and the verdict.
Then return to the procedure that loaded this one; verification (`ai-eos:verify`) re-runs all mandatory checks
against the corrected code.

## Never

- Edit `engineering/*.md` and other files with the Edit/Write tools, never with shell scripts (`python3 - <<EOF`, `node -e`, `sed -i`, `cp`/`printf >>` into engineering files): the guard cannot see what a script writes, so it asks, and under autopilot the call is parked and the edit is lost.
