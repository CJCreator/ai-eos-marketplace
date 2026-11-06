---
name: failure-recovery
description: AI-EOS procedure, used only inside an AI-EOS workflow (the project has engineering/.ai-eos/). Controlled correction of failed checks. Records the exact failure, analyzes the root cause, delegates a targeted fix to the responsible agent, re-runs the check and regressions, and escalates after 3 attempts (enforced by the engine). Used whenever an `aieos check run` result is FAIL (Stage 6).
user-invocable: false
---

# Failure recovery (Stage 6)

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`. **Role:** orchestrator (main session) only.
Subagents fix code; they never run `aieos check run` or `aieos recovery`. With an open recovery item, every check run
counts as an attempt.

## Objective

Turn each failure into a recorded, analyzed, targeted correction, with at most three attempts, and never hide an
unresolved failure.

## Required inputs

- A FAIL evidence record (`aieos check list` / `engineering/checks.md`) and its log
  (`engineering/.ai-eos/evidence/logs/EV-NNNN.log`).
- The related task(s), their agent reports and file ownership.

Only a settle attribution of `real` is an input. `FAIL (concurrent)` (the run overlapped tasks still holding locks)
opens no item and counts no attempt: re-run it after the `attributed_tasks` report, and only a FAIL that repeats
without them comes here (it is then `real`). `environment` (a missing tool, a network or service fault) is not a code
failure: open an inbox item (`aieos inbox`) for the developer and open no recovery item. `flaky` gets one retry first
(`aieos check run <CHK>`): a PASS clears it, a second FAIL is `real`. With `verification: "wave"` every FAIL comes here.

## Execution workflow

1. **Capture.** `aieos recovery open --check <CHK> --category <c>`. Recovery categories describe the *failure*:
   `build | test | lint | type | security | integration | environment | flaky | other`. They are not the check
   categories (`unit`, `typecheck` …). The item records the failure excerpt, tasks, requirements and responsible
   agent. If the workflow is `VERIFYING` it moves to `RECOVERING`.
2. **Analyze.** Read the log and the code. Find the root cause, not the symptom (see
   [references/failure-taxonomy.md](references/failure-taxonomy.md)). Record it:
   `aieos recovery note REC-NNN --root-cause "<cause>" --correction "<planned change>"`.
3. **Decide the owner.** The fix belongs to the task whose ownership covers the faulty code. The single exception:
   a **lint/format-only change with no behavior change** in a file that no running task holds may be made by you directly.
   Anything else outside every task's ownership is a plan change (re-approval), not a recovery.
4. **Delegate.** `aieos lock acquire <TASK>` and re-dispatch the same agent type with the task packet plus a
   *Correction* section: check ID, evidence ID, failure excerpt, root cause, and the expected change. Pass `model`
   from `aieos task packet <TASK> --json` (`model`): the engine escalates to a stronger model for each correction
   attempt. Wait for its report.
5. **Re-run.** `aieos check run <CHK>` (Bash `timeout: 600000`; the full command: a scoped `--files` run is refused while a recovery item is
   open). This counts as an attempt, and it is refused if the code has not changed since
   the last attempt.
6. **Regression.** After a PASS, re-run every mandatory check in one call: `aieos check run-many <CHK>... --if-stale` (Bash `timeout: 600000`).
7. **Close.** A PASS resolves the item automatically. Re-verify the task with `aieos task done <TASK>` after its report.
8. **Several failures at once.** Group them by owning task first.
   - One task with several failures → one correction dispatch whose Correction section covers all of them.
   - Different tasks with **disjoint ownership** → correct in parallel: `recovery open` each item, `recovery note`
     each, `lock acquire` each owning task, dispatch every correction **in one message**, and after all have
     reported re-run their checks together with `aieos check run-many <CHK>...` (Bash `timeout: 600000`).
   - Overlapping ownership, or one root cause behind several tasks' failures → one at a time, the root cause first.
9. **Escalate.** The last allowed failure marks the item **BLOCKED** and blocks only the tasks it attributes (the named
   tasks); the workflow stays `RECOVERING` while other work runs. Stop correcting that item. Report the evidence IDs, root-cause notes and what was tried. Only the developer can reopen
   (they type `/ai-eos:decide reopen REC-NNN <reason>`) or unblock (`/ai-eos:decide unblock RECOVERING <reason>`).

## Rules and constraints

- Never retry an unchanged operation (the engine refuses it). Understand first.
- Never weaken tests, acceptance criteria or thresholds. Never mark tests skipped. Never edit evidence.
- Never report overall completion while any recovery item is OPEN or BLOCKED (the gate enforces it).
- Environment failures (missing tool, network) are reported to the developer through the inbox. Do not "fix" them by
  changing the check command without approval.

## Expected outputs

- `engineering/recovery-log.md` (append-only entries written by the engine), resolved or escalated recovery items,
  fresh evidence for the fixed check and regressions.

## Validation requirements

- Every FAIL in the latest results has a recovery item (the Stop hook checks this).
- Attempts ≤ `max_recovery_attempts` (≤ 3), each after a real code change.

## Failure handling

- Fix needs scope outside the plan: record the finding, propose a plan change, and ask the developer.
- Same failure persists after a plausible fix: re-read the evidence log; check for stale builds, caches or environment
  differences before the next attempt.
