---
name: verify
description: AI-EOS Stages 5–6. Run the quality gates as real commands with recorded evidence, drive controlled recovery of failures (max 3 attempts), and evaluate the completion gate.
argument-hint: "[CHK-IDs] [--mandatory | --all] [--no-recover]"
user-invocable: false
---

# AI-EOS verify (internal procedure)

Loaded by `/ai-eos:go` (through `ai-eos:ship`, or directly with the Skill tool, `ai-eos:verify`); the developer no
longer types it. When it finishes, return to the procedure that loaded it.

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

## Reopen and unblock

The developer types `/ai-eos:decide reopen REC-NNN <reason>` or `/ai-eos:decide unblock <STATE> <reason>`; the hook
performs it. The 1.7 typed `/ai-eos:verify reopen …` and `/ai-eos:verify unblock …` are retired since 1.9: the
hook records nothing and prints the `/ai-eos:decide …` line; if you see one, run `AIEOS state get` and `AIEOS recovery list`, report the result verbatim, and stop.
You cannot perform these actions yourself. Under a valid autopilot policy the engine's own recovery budgets
(`autopilot.recovery.auto_reopen`, then `auto_replan`) are used first, recorded as `autopilot`; after them the item
is `BLOCKED` and parked in the inbox.

## Steps

1. `AIEOS state get`. If `INTEGRATING`, run `AIEOS state set VERIFYING --reason "verification started"`.
   If `BLOCKED`, report and stop. Run the review procedure (`ai-eos:review`) first if it has not run since the last
   changes.
2. **Coverage review in the same message as the checks.** If any acceptance criterion may lack a test (compare the task
   checks with the acceptance criteria in `tasks.json`), dispatch `ai-eos:qa-engineer` read-only, `QAREV-NNN` (NNN =
   next number not present in `engineering/.ai-eos/reports/`), in the **foreground** (`run_in_background: false`) in
   the same message as the check run, so your turn returns when both are done (never end a turn while an agent you
   launched is running: in non-interactive runs it is abandoned after about ten minutes). It reads code and writes
   nothing, so it runs alongside the checks. It works inside the verify clock (`AIEOS review clock`, see `ai-eos:ship`
   section 2): its prompt carries the time box and it may report `coverage: partial`.
   - **One reviewer per requirement group.** List the requirements that have such a criterion. Up to about 8: one
     reviewer for all of them. More than about 8: split them into groups of 4-8 requirements (requirements that share
     tasks or checks stay in one group), one reviewer per group, consecutive IDs.
   - Reserve every ID first: `AIEOS lock reserve --ids QAREV-NNN,QAREV-MMM --agent qa-engineer --model <m>` (refused →
     an ID is taken: use the next). QA agents count against the model caps like every other agent, so the call returns
     `admitted[]` (`id`, `model`, `spilled_from` when it dropped to a cheaper model) and `queued[]` (`id`, `reason`).
     Launch a reviewer **only for an admitted ID**, with the `model` reserve returned, all in one message; re-reserve the
     queued IDs each time an agent finishes (its reservation is released then) and launch them when admitted.
   - Each prompt starts with "Run `aieos claim <ID>` first." (AIEOS path spelled out) and names its group: the
     requirement IDs, their acceptance criteria and the task checks that cover them. Pass `model` from
     `AIEOS config models --json` (`agents.qa-engineer`) as the `--model` of the reserve; omit it when the value is `inherit`.
   Load the **quality-assurance** skill (Skill tool: `ai-eos:quality-assurance`) and follow it:
   - `AIEOS check list`. Scope:
     - default: every mandatory check plus every task validation check;
     - `--mandatory`: only checks marked mandatory;
     - `--all`: every check except post-deployment checks;
     - explicit CHK IDs: only those.
   - `AIEOS check affected --since-pass --json` shows what must re-run: `affected[]` (a check whose `paths` meet a
     file changed since its last PASS, or one without `paths`) and `unaffected[]` with the PASS each can reuse.
   - Run them all in one call: `AIEOS check run-many <CHK>... --if-stale` (parallel, Bash `timeout: 600000`). It re-runs the affected ones
     and reuses a PASS whose code is unchanged: the whole tree, or, for a check with `paths`, the files under those
     paths (path-fresh). A reused PASS counts like a new run. A scoped PASS (`check run --files`, taken to verify one
     task) is never reused here: the full command runs. Report results exactly as recorded.
   - A mandatory *category* with **no registered check** that genuinely does not apply:
     `AIEOS check record CHK-<CATEGORY> --verdict "NOT APPLICABLE" --category <category> --reason "<specific reason>"`.
     Checks that cannot run: `--verdict BLOCKED` with the reason.
3. For each FAIL, follow the **failure-recovery** skill (`ai-eos:failure-recovery`): open, analyze, delegate, re-run.
   Failures owned by different tasks with disjoint ownership are corrected in parallel; several failures of one task
   go in one correction. The engine enforces the 3-attempt limit and escalates to BLOCKED. A `FAIL (concurrent)` (run
   while a task held a lock) is not a failure yet: re-run it once no lock is held.
   With `--no-recover`: still `AIEOS recovery open --check <CHK> --category <c>` for each FAIL (it must be recorded)
   but make no correction attempts.
4. After any correction, re-run all mandatory checks (`check run-many … --if-stale`, Bash `timeout: 600000`, re-runs exactly the stale ones).
5. Collect the coverage review(s) started in step 2 (if any), including groups that were queued and launched later:
   their gaps come back as findings, one report per group. New tests require a planned task. Wait for all of them
   before the gate.
6. `AIEOS gate --complete`. Only a passing gate sets `COMPLETED`. It accepts a full-command PASS that is fresh for the
   whole tree or, for a check with `paths`, path-fresh; it never accepts a scoped run.
7. `AIEOS trace` and `AIEOS completion-report`.

## Report

- Each check: verdict, evidence ID, and for failures the actual failure excerpt.
- Recovery items and their attempts.
- Gate result: **COMPLETED** only if the gate passed; otherwise **NOT COMPLETE**, with every unmet item.
- Requirement verdicts from the trace.

## Never

- Edit `engineering/*.md` and other files with the Edit/Write tools, never with shell scripts (`python3 - <<EOF`, `node -e`, `sed -i`, `cp`/`printf >>` into engineering files): the guard cannot see what a script writes, so it asks, and under autopilot the call is parked and the edit is lost.
- Claim a test passed without an evidence ID from `aieos check run`.
- Edit tests, thresholds or acceptance criteria to obtain a pass. Never record a registered mandatory check as NOT
  APPLICABLE, and never register placeholder commands.
- End the session with an unrecorded failure. The Stop hook will block it.
