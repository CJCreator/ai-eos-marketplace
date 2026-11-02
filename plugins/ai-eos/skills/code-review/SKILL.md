---
name: code-review
description: AI-EOS procedure, used only inside an AI-EOS workflow (the project has engineering/.ai-eos/). Reviews actual diffs for correctness against acceptance criteria, edge cases, error handling, conventions, maintainability, architectural consistency, contract compatibility, performance and regression risk, producing severity-rated, line-referenced findings. Used by the code-reviewer agent and the review stage of /ai-eos:go (Stage 4).
user-invocable: false
---

# Code review (Stage 4)

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

## Objective

Decide whether independently produced changes are correct and fit together, based on the code itself, and report
only problems that matter, each precise enough to fix.

## Required inputs

- Review scope: base ref and/or changed files (from `git diff`/`git status` and `aieos integrate check`).
- Related tasks (acceptance criteria, file ownership) and their agent reports.

## Execution workflow

1. **Collect the diff.** `git diff <base>...HEAD` for committed work, `git diff` + untracked files for working-tree work.
   Read each changed file with enough surrounding context to understand callers and callees.
2. **Check claims.** Compare each report's `files_created/modified` and `tests_executed` with the actual changes and tests.
3. **Review** with [references/review-checklist.md](references/review-checklist.md): correctness per acceptance
   criterion, edge cases, error paths, concurrency, resource handling, input validation, conventions of surrounding
   code, duplication, naming, dead code, contract and schema compatibility, performance on hot paths, test quality.
4. **Integration.** Look across tasks: shared interfaces agree (field names, status codes, types), no duplicated
   helpers, no conflicting assumptions.
5. **Classify** each finding by the severity rubric in the checklist. Prefer fewer, high-confidence findings.

## Rules and constraints

- Never approve or comment on code you did not open. Line numbers must exist.
- Style preferences that contradict the surrounding code's conventions are not findings.
- Read-only. Fixes are made by the task's agent through a correction dispatch.

## Expected outputs

- Agent report with `files_inspected` (every file read) and `findings` (`severity`, `title`, `file`, `line`,
  `requirement_ids`, `recommendation`), imported into `engineering/review-report.md`.

## Validation requirements

- Each blocker/major finding states the failing scenario (input → wrong behavior).
- An "acceptable" verdict lists what was verified.

## Failure handling

- No diff available (nothing changed, wrong base): report `blocked` with the commands tried.
- Scope too large: review the highest-risk files first (auth, data, contracts) and state what was not reviewed.
