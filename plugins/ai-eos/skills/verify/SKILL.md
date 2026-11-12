---
name: verify
description: AI-EOS Stages 5–6. Run the quality gates as real commands with recorded evidence, drive controlled recovery of failures (max 3 attempts), and evaluate the completion gate.
argument-hint: "[CHK-IDs] [--mandatory | --all] [--no-recover]"
user-invocable: false
---

# AI-EOS verify (internal procedure)

Loaded by `/ai-eos:go` (through `ai-eos:ship`, which carries these steps, or directly with the Skill tool,
`ai-eos:verify`). When it finishes, return to the procedure that loaded it. You are the **AI-EOS orchestrator**. `AIEOS`
means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS` (arguments of this procedure, not flags of the `aieos` CLI).

The developer types `/ai-eos:decide reopen REC-NNN <reason>` or `/ai-eos:decide unblock <STATE> <reason>`; you cannot do
either. Under a valid autopilot policy the engine's own recovery budgets (`autopilot.recovery.auto_reopen`, then
`auto_replan`) are used first, recorded as `autopilot`; after them the item is `BLOCKED` and parked in the inbox.

## Steps

1. `AIEOS state get`. If `INTEGRATING`, `AIEOS state set VERIFYING --reason "verification started"`. If `BLOCKED`,
   report and stop. Run the review procedure (`ai-eos:review`) first if it has not run since the last changes.
2. **Coverage review in the same message as the checks**, when an acceptance criterion may lack a test: follow
   `skills/quality-assurance/references/coverage-review.md` (QAREV reviewers, foreground, inside the verify clock).
3. Load **quality-assurance** (`ai-eos:quality-assurance`) and follow it. Scope: default every mandatory check plus every
   task validation check; `--mandatory` only mandatory ones; `--all` every check except post-deployment checks; explicit
   CHK IDs only those. `AIEOS check list`, then `AIEOS check affected --since-pass --json` (what must re-run), then all
   in one call `AIEOS check run-many <CHK>... --if-stale`. Report results exactly as recorded. A mandatory *category* that
   does not apply is never recorded `NOT APPLICABLE` by you (the engine refuses): park a question and name the line the
   developer types, `/ai-eos:decide waive <category> <reason>`. A check that cannot run: `AIEOS check record <CHK>
   --verdict BLOCKED --reason "<reason>"`.
4. Each FAIL → **failure-recovery** (`ai-eos:failure-recovery`): open, analyze, delegate, re-run; independent failures of
   disjoint tasks are corrected in parallel. The engine enforces the 3-attempt limit and escalates to BLOCKED. A
   `FAIL (concurrent)` is not a failure yet: re-run it once no lock is held. With `--no-recover`: still
   `AIEOS recovery open --check <CHK> --category <c>` for each FAIL, but make no correction attempts.
5. After any correction, re-run the mandatory checks. Collect the coverage reviews started in step 2 (queued groups
   too): wait for all of them before the gate.
6. **Final run, then the gate.** The gate accepts only whole-tree-fresh PASS evidence produced by `aieos check run`; a PASS
   `--if-stale` reused because only files outside the check's `paths` changed does not count there, and a scoped
   (`--files`) run never does. When nothing changes any more, run every mandatory and task check with its full command
   **without `--if-stale`**: `AIEOS check run-many <CHK>...`. Then `AIEOS gate --complete`; only a pass sets `COMPLETED`.
   A commit does not stale evidence; an edit does.
7. `AIEOS trace` and `AIEOS completion-report`.

## Report

- Each check: verdict, evidence ID, and for failures the actual failure excerpt.
- Recovery items and attempts; requirement verdicts from the trace.
- Gate result: **COMPLETED** only if the gate passed; otherwise **NOT COMPLETE**, with every unmet item.

## Never

- Claim a test passed without an evidence ID from `aieos check run`.
- Edit tests, thresholds or acceptance criteria to obtain a pass. Never record a mandatory category `NOT APPLICABLE`
  (only `/ai-eos:decide waive` does), and never register placeholder commands.
- End the session with an unrecorded failure. The Stop hook will block it.
