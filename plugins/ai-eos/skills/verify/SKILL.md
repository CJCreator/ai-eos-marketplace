---
name: verify
description: AI-EOS Stages 5–6. Run the quality gates as real commands with recorded evidence, drive controlled recovery of failures (max 3 attempts), and evaluate the completion gate.
argument-hint: "[CHK-IDs] [--mandatory | --all] [--no-recover] | reopen REC-NNN <reason> | unblock <STATE> <reason>"
disable-model-invocation: true
---

# /ai-eos:verify

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## If the first argument is `reopen` or `unblock`

The developer typed `/ai-eos:verify reopen REC-NNN <reason>` or `/ai-eos:verify unblock <STATE> <reason>`. The AI-EOS
hook has already performed the action, or refused it. Run `AIEOS state get` and `AIEOS recovery list`, report the
result verbatim, and stop. You cannot perform these actions yourself.

## Steps

1. `AIEOS state get`. If `INTEGRATING`, run `AIEOS state set VERIFYING --reason "verification started"`.
   If `BLOCKED`, report and stop. Run `/ai-eos:review` first if it has not run since the last changes.
2. **Coverage review in the background, first.** If any acceptance criterion may lack a test (compare the task
   checks with the acceptance criteria in `tasks.json`), dispatch `ai-eos:qa-engineer` read-only with task
   `QAREV-NNN` (NNN = next number not present in `engineering/.ai-eos/reports/`) **before** running the checks, in the
   background; it reads code and writes nothing, so it runs alongside them. Pass `model` from
   `AIEOS config models --json` (`agents.<name>`); omit it when the value is `inherit`.
   Load the **quality-assurance** skill (Skill tool: `ai-eos:quality-assurance`) and follow it:
   - `AIEOS check list`. Scope:
     - default: every mandatory check plus every task validation check;
     - `--mandatory`: only checks marked mandatory;
     - `--all`: every check except post-deployment checks;
     - explicit CHK IDs: only those.
   - Run them all in one call: `AIEOS check run-many <CHK>... --if-stale` (parallel). A reused PASS is evidence the
     code has not changed since it ran; it counts like a new run. Report results exactly as recorded.
   - A mandatory *category* with **no registered check** that genuinely does not apply:
     `AIEOS check record CHK-<CATEGORY> --verdict "NOT APPLICABLE" --category <category> --reason "<specific reason>"`.
     Checks that cannot run: `--verdict BLOCKED` with the reason.
3. For each FAIL, follow the **failure-recovery** skill (`ai-eos:failure-recovery`): open, analyze, delegate, re-run.
   Failures owned by different tasks with disjoint ownership are corrected in parallel; several failures of one task
   go in one correction. The engine enforces the 3-attempt limit and escalates to BLOCKED. A `FAIL (concurrent)` (run
   while a task held a lock) is not a failure yet: re-run it once no lock is held.
   With `--no-recover`: still `AIEOS recovery open --check <CHK> --category <c>` for each FAIL (it must be recorded)
   but make no correction attempts.
4. After any correction, re-run all mandatory checks (`check run-many … --if-stale` re-runs exactly the stale ones).
5. Collect the coverage review started in step 2 (if any): its gaps come back as findings. New tests require a
   planned task. Wait for it before the gate.
6. `AIEOS gate --complete`. Only a passing gate sets `COMPLETED`.
7. `AIEOS trace` and `AIEOS completion-report`.

## Report

- Each check: verdict, evidence ID, and for failures the actual failure excerpt.
- Recovery items and their attempts.
- Gate result: **COMPLETED** only if the gate passed; otherwise **NOT COMPLETE**, with every unmet item.
- Requirement verdicts from the trace.

## Never

- Claim a test passed without an evidence ID from `aieos check run`.
- Edit tests, thresholds or acceptance criteria to obtain a pass. Never record a registered mandatory check as NOT
  APPLICABLE, and never register placeholder commands.
- End the session with an unrecorded failure. The Stop hook will block it.
