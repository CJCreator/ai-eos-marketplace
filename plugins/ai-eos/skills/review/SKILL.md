---
name: review
description: AI-EOS Stage 4. Review implemented changes with the code reviewer, security engineer and (for structural changes) architecture analyst in parallel, verify their findings against the code, record them in review-report.md, and drive corrections.
argument-hint: "[base-ref | files...] [--security] [--architecture] | accept F-NNN <reason>"
disable-model-invocation: true
---

# /ai-eos:review

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## If the first argument is `accept`

The developer typed `/ai-eos:review accept F-NNN <reason>`. The AI-EOS hook has already recorded the risk
acceptance, or refused it. Run `AIEOS finding list`, report the finding's status verbatim, and stop. You cannot accept findings yourself.

## 1. Scope

- A base ref in the arguments → `git diff --name-only <base>...HEAD` plus uncommitted changes.
- Files in the arguments → those files.
- Default → the merge-base with the default branch (`git merge-base HEAD origin/HEAD`, else `main`/`master`) plus
  uncommitted changes (`git status --porcelain`). In repositories without that history, use the working tree.
- Map files to plan tasks (ownership) and requirements. Run `AIEOS integrate check`.
- After a run with incremental review (default scope only): each reviewer's scope is its own pending list,
  `AIEOS review pending --kind code --json` for the code reviewer and `--kind security` for the security engineer
  (tasks not yet reviewed for that kind or changed since, plus changed files no task owns). Skip a reviewer whose
  list is empty. A base ref, files or `--security` in the arguments mean the full scope above.

## 2. Dispatch reviewers (read-only, in one message)

Task IDs use reserved prefixes; NNN is the next number not present in `engineering/.ai-eos/reports/`. Reserve each
reviewer's ID before the dispatch message, one call each: `AIEOS lock reserve REVIEW-NNN --agent code-reviewer`,
`AIEOS lock reserve SEC-NNN --agent security-engineer`, `AIEOS lock reserve ARCHREV-NNN --agent architecture-analyst`
(a refused reservation means the ID is taken: use the next number). Start each reviewer's prompt with
"Run `aieos claim <ID>` first." (AIEOS path spelled out), so the hook binds it to its reservation. Reservations take
no parallel slot and are released when the agent stops.

- `ai-eos:code-reviewer` (`REVIEW-NNN`): changed files (or the `review pending --kind code` list), base, related tasks with
  acceptance criteria and report summaries.
- `ai-eos:security-engineer` (`SEC-NNN`): changed files (or the `review pending --kind security` list), AIEOS path,
  the `regulated` flag from config. Included unless its pending list is empty; it is the only reviewer when
  `--security` is the only flag.
- `ai-eos:architecture-analyst` (`ARCHREV-NNN`): when `--architecture` is given or the changes add modules, public
  APIs, schemas or cross-module dependencies.

For every reviewer, pass `model` from `AIEOS config models --review [--base <ref>] --json` (`review_models.<name>`,
same base as the scope; omit it when `inherit`). Small diffs without sensitive files are reviewed by a faster
model; large or sensitive ones by the strongest.

Reviewers write no files. Their `findings` are imported into `engineering/review-report.md` by the SubagentStop hook.

## 3. Verify findings

1. `AIEOS finding list`. For every blocker and major finding, open the cited code and confirm it.
2. False positives:
   - non-blocker → `AIEOS finding resolve F-NNN --note "false positive: <evidence>"`;
   - blocker → the developer decides; they may type `/ai-eos:review accept F-NNN <reason>`. Never close a
     blocker by citing unrelated evidence.
3. Fill the narrative sections of `review-report.md` (Scope table, review notes per area, Verdict:
   `changes required` while any blocker is open).

## 4. Correct confirmed findings

For each confirmed blocker/major inside an existing task's ownership:

1. If the workflow is `COMPLETED`: `AIEOS state set VERIFYING --reason "review corrections"`.
2. `AIEOS lock acquire <TASK>` and `AIEOS task packet <TASK>`.
3. Append a **Correction** section to the packet: finding ID, location, failing scenario, recommendation.
   Dispatch the task's agent with it, with `model` from `AIEOS task packet <TASK> --json`.
4. After the agent reports: verify it as `/ai-eos:run` does (a check with a `scoped_command`:
   `AIEOS check run <CHK> --files <the task's test files>`; otherwise `AIEOS check run-many <the task's CHK IDs>
   --if-stale`), then `AIEOS task done <TASK>`.
5. `AIEOS finding resolve F-NNN --note "<what changed>" --evidence EV-NNNN`, citing the PASS evidence of that run.

Corrections owned by different tasks with disjoint ownership run in parallel: lock each, dispatch them in one message,
then `check run-many` their checks together.

Once a reviewer's findings are handled, mark the tasks it reviewed: `AIEOS review mark <TASK>... --kind code
--reviewer REVIEW-NNN` or `--kind security --reviewer SEC-NNN`. `AIEOS review status --kind code|security` shows what
is reviewed.

A finding that needs files outside every task's ownership is a re-plan (`/ai-eos:plan`, re-approval required).

## 5. Report

Findings by severity with locations, what was verified, corrections made, integration results and the verdict.
Next: `/ai-eos:verify` (it re-runs all mandatory checks against the corrected code).
