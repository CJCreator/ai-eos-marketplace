# Workflow integration report

Date: 2026-10-30. Covers the lifecycle (stages 0–8, states DRAFT…FAILED), the engine CLI and the hooks working together
on the two fixtures. Two kinds of evidence:

- **Deterministic:** `tests/integration/*` drives the real `aieos` CLI and the real hook scripts with JSON payloads
  shaped like Claude Code's. No model calls. Windows 11 / Node 24: 21/21 pass. WSL2 Ubuntu / Node 18: 21/21 pass.
- **Live:** scenarios A–G through `claude -p --plugin-dir`. See [live-scenarios.md](live-scenarios.md).

## Lifecycle on node-web (`tests/integration/lifecycle.test.mjs`, 13 tests)

The test runs the full path in order: analysis, planning, approval, parallel FE/BE execution, verification,
completion, traceability, release, and invalidation.

| Stage | Behavior proven | Test |
|---|---|---|
| Analysis → planning | `plan check --submit` validates the plan, schedules independent BE-001 and FE-001 into one wave, moves to AWAITING_APPROVAL; `plan.md` shows NOT APPROVED | analysis -> planning -> plan submitted for approval |
| Approval gate | Main-session and agent source edits denied; `lock acquire` refused; the model cannot run a human approval (no CLI path; guard denies); the orchestrator cannot set READY | implementation is impossible before the human approves |
| Human approval | Typed `/ai-eos:plan approve` (UserPromptExpansion) records a schema-valid, hash-bound approval with approver and source; workflow READY; the record is write-protected | typed /ai-eos:plan approve records a hash-bound approval |
| Parallel dispatch | Both tasks locked; no double lock; IN_PROGRESS; claim refused for the wrong agent type and for a second instance | independent tasks are locked in parallel and claimed by their own agents |
| Ownership | Each agent can edit only its globs; main session, other agents and non-AI-EOS subagents are denied on owned files; P2 outside ownership is denied | file ownership prevents uncontrolled concurrent edits |
| Implementation + reports | post-write records touched files per agent; SubagentStop rejects an invalid report and a mislabeled agent, captures valid reports, releases locks, moves tasks to REPORTED | agents implement, post-write tracks changes, reports are validated and captured |
| Verification | `task done` refuses without fresh evidence; `check run` executes `npm test` for real (exit code, SHA-256-bound log, schema-valid evidence, `checks.md` row with REQ IDs); PASS cannot be recorded by hand; evidence and `checks.md` are tamper-protected | a reported task is not verified…; quality gates execute real commands and record evidence |
| Integration | `integrate check` finds no ownership violations or concurrent edits; INTEGRATING → VERIFYING | tasks verify with evidence; integration check finds no violations |
| Completion gate | `gate --complete` lists every unmet mandatory check and category; after lint and build run for real and typecheck is recorded NOT APPLICABLE with a reason, the workflow reaches COMPLETED | mandatory gates block completion until every category has evidence |
| Traceability | `trace --json`: REQ-001 and REQ-002 VERIFIED; each row links task → agent → files → `EV-NNNN:PASS`; `completion-report` writes “Overall: COMPLETED” | traceability maps every requirement… |
| Release | `vercel --prod` and `npm publish` denied; `release mark-deployed` refused without approval; after typed `/ai-eos:release approve` the deploy becomes **ask** (a human still confirms the exact command), never allow | release requires explicit human approval; deploys stay gated |
| Invalidation | A code change after verification makes evidence stale and reopens the gate; the Stop hook blocks a COMPLETED claim with failing gates; editing the approved plan invalidates the approval and returns to AWAITING_APPROVAL | changing approved artifacts invalidates approvals; stale evidence reopens the gate |

## Failure and recovery on python-service (`tests/integration/recovery.test.mjs`, 8 tests)

| Behavior proven | Test |
|---|---|
| With `require_plan_approval: false` the plan goes straight to READY (the gate is configurable) | plan without approval requirement goes straight to READY |
| A real `python -m unittest` failure is recorded as FAIL with exit code 1, failure details and a `checks.md` row | Scenario D: a deliberately failing test is detected and recorded accurately |
| The Stop hook blocks once when a mandatory FAIL has no recovery record; never loops | an unrecorded failure blocks the session from ending silently |
| `recovery open` assigns the responsible agent and moves to RECOVERING; a retry with no code change is refused and not counted | recovery opens with diagnostics and refuses unchanged retries |
| Three failed corrections escalate to BLOCKED (item, task and workflow); a fourth attempt is not taken; the item cannot be reopened by the CLI to dodge the limit; the orchestrator cannot unblock; the gate reports the BLOCKED item | three failed corrections escalate to BLOCKED; nothing auto-continues |
| Only a developer-typed `/ai-eos:verify reopen REC-NNN <reason>` and `unblock RECOVERING <reason>` reopen it (a real reason is required; no CLI path). A real correction then resolves REC-001 | Scenario E: after developer reopen, a real correction resolves the failure |
| The task is re-dispatched, re-verified and the workflow completes; history is FAIL, FAIL, FAIL, PASS | the blocked task is re-dispatched, re-verified, and the workflow completes |
| A same-size edit within one second (Python would reuse stale `__pycache__` bytecode) still runs the edited source: the check records FAIL on broken code, not a false PASS | checks never run stale Python bytecode after a same-size, same-second edit |

## Supporting unit evidence

| Area | Test |
|---|---|
| State machine: legal transitions and actor restrictions (orchestrator vs human) | `core.test.mjs` workflow state machine enforces actors and legal transitions |
| Plan validation matrix, wave scheduling, overlap serialization | `plan.test.mjs` (4 tests) |
| Stack detection on both fixtures (stack, package manager, test framework, candidate checks) | `detect.test.mjs` (3 tests) |
| Concurrent hook writes: 20 processes append to one JSON file without loss | `concurrency.test.mjs` |
| Marker sections replace only generated content in `engineering/*.md` | `core.test.mjs` marker sections replace only generated content |

## Two technology stacks

| Stack | Detection | Real checks executed | Live |
|---|---|---|---|
| Node.js (node-web) | `JavaScript / Node.js`, npm, `node:test`; CHK-NODE-UNIT/LINT/BUILD from `package.json` scripts | `npm test`, `npm run lint`, `npm run build` | Scenarios A, B, C, F, G |
| Python (python-service) | `Python`, `unittest`; CHK-PY-UNIT, CHK-PY-BUILD (`compileall`) | `python -m unittest discover` (PASS and deliberate FAIL) | Scenarios A, D, E |

## Not verified

- Live scenarios on macOS or Linux. The deterministic suites pass on macOS and Ubuntu in GitHub Actions (Node 18 and
  22); the live model scenarios ran on Windows only.
- Several developers on one repository at once. The engine serializes writes inside one checkout; there is no
  cross-machine coordination (by design: one workflow per working copy).
- Git worktree isolation per agent (v1.1 backlog). Parallel agents share one working tree, protected by locks and
  ownership.
