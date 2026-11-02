# Acceptance report: AI-EOS 1.0.0

Date: 2026-10-30 · Claude Code 2.1.314 · Windows 11 Pro 22631 (primary) · WSL2 Ubuntu (secondary).
Criteria and required evidence come from [ai-eos-build-plan.md §7](../ai-eos-build-plan.md). A criterion is **MET** only
when the listed evidence exists. **PARTIAL** means part of the evidence exists and the gap is stated.

## Summary

| Result | Count | Criteria |
|---|---|---|
| MET | 18 | AC-001 – AC-006, AC-008 – AC-019 |
| PARTIAL | 2 | AC-007 (4 of 9 agents not invoked live), AC-020 (real git host and team pilot pending) |
| NOT MET | 0 | — |

## Re-validation for 1.4.0 (2026-11-01)

The 1.1.0–1.4.0 changes (auto-allow guards, model routing, check reuse and parallel checks, `/ai-eos:ship`,
`/ai-eos:status`, archive, stale locks) were validated with: the self-test suite at 147 tests, 0 failures on Linux
(unit, hooks, structure, integration, install), `claude plugin validate --strict` for plugin and marketplace, GitHub
Actions on pull request #1 (Ubuntu, Windows, macOS × Node 18/22), and live scenarios C and P
([evidence/live/run-4-1.4.0-C-P.md](evidence/live/run-4-1.4.0-C-P.md)): both PASS, no permission prompts on the
in-plan path, routed models on every dispatch, check reuse observed. After the adversarial review of the auto-allow
guards (147 tests, 0 failures), scenario P was repeated in the default permission mode and in auto mode
([evidence/live/run-5-1.4.0-P-default-auto.md](evidence/live/run-5-1.4.0-P-default-auto.md)): both PASS with no
permission denials. For 1.5.0 (live view) scenario P passed again with the event log and progress assertions
([evidence/live/run-6-1.5.0-P-live-view.md](evidence/live/run-6-1.5.0-P-live-view.md)); the suite stands at 165 tests
plus 17 module tests under `claude plugin test`. The 1.0.0 report below is unchanged.

## Test totals behind this report

| Suite | Windows 11 / Node 24 | WSL2 Ubuntu / Node 18 |
|---|---|---|
| unit (6 files) | 41/41 pass | 41 run: 40 pass, 1 skipped (Windows-only path aliases) |
| hooks | 14/14 pass | 14/14 pass |
| structure | 12/12 pass | 12 run: 10 pass, 2 skipped (no Claude CLI in WSL) |
| integration | 21/21 pass | 21/21 pass |
| install | 5/5 pass | not run (needs Claude CLI) |
| `claude plugin validate --strict` | plugin and marketplace: pass, 0 errors, 0 warnings | — |
| Live scenarios A–G | 7/7 PASS (A, B, D, E, G in run 2; C, F in run 3) | not run |

GitHub Actions (run 41065483690, commit `dc3ee37`): plugin validation passes; the self-tests (unit, hooks, structure,
integration) pass on Ubuntu, Windows and **macOS** with Node 18 and 22. Each job runs 88 tests with 0 failures. The
skips are the 2 tests that need the Claude CLI (covered by the validation job) and, outside Windows, the Windows-only
alias test. The first CI run failed and exposed two defects, both fixed with regression tests (DEC-011).

Official validator output and the component inventory: [evidence/](evidence/). Live run summaries:
[evidence/live/](evidence/live/).

## Criteria

| AC | Criterion | Result | Evidence |
|---|---|---|---|
| AC-001 | Plugin installs | **MET** | `tests/install/install.test.mjs` 5/5: install from a git marketplace over smart HTTP in an isolated `CLAUDE_CONFIG_DIR`, `plugin list` shows 1.0.0. [installation-validation.md](installation-validation.md) |
| AC-002 | Components discoverable | **MET** | `claude plugin validate --strict` passes for plugin and marketplace; `claude plugin details` lists 18 skills, 9 agents and 7 hook events (~3,450 always-on tokens) ([evidence/plugin-details.txt](evidence/plugin-details.txt)); structure tests check every component's frontmatter |
| AC-003 | Evidence-based repository analysis | **MET** | Live scenario A on node-web **and** python-service: `repo-analysis.md` rows classified COMPLETE/PARTIAL/MISSING/UNVERIFIED, citing files that exist; no source modified. One run per fixture |
| AC-004 | Requirements structured and traceable | **MET** | `core.test.mjs` requirements parser; `trace --json` maps REQ-001/REQ-002 to tasks, agents, files and evidence (lifecycle); scenario A wrote parseable REQ IDs on both fixtures; scenario B plans referenced them |
| AC-005 | Plans contain dependencies | **MET** | `plan.test.mjs` (structural errors, schema errors, waves, overlap serialization); scenario B: `tasks.json` passed `plan check` with explicit `depends_on` |
| AC-006 | Approval required when configured | **MET** | Lifecycle: source edits, locks and self-approval are denied until a typed `/ai-eos:plan approve`; recovery suite: `require_plan_approval: false` skips the gate. Live: scenario B stopped at AWAITING_APPROVAL with no model-made approval; scenario C's typed approval was recorded by the hook |
| AC-007 | Agents invocable | **PARTIAL** | All 9 load (validator, `plugin details`). **Observed live with schema-valid reports:** requirement-analyst, repository-analyst, architecture-analyst (A), backend-engineer, frontend-engineer (C, E). **Not invoked live:** qa-engineer, security-engineer, code-reviewer, release-engineer. Their prompts pass structure tests, and the report contract is enforced for every `ai-eos:*` agent, but no live session dispatched them. Next step: a capped `/ai-eos:verify` with tasks plus `/ai-eos:review` and `/ai-eos:release` scenarios (≈ $3–6) |
| AC-008 | Safe parallel execution | **MET** | `plan.test.mjs` waves; lifecycle: parallel locks, one claim per task, wrong-type claims denied; `concurrency.test.mjs` (20 processes, no lost writes). Live scenario C: BE-001 and FE-001 in progress at the same time, integration check clean |
| AC-009 | Ownership prevents uncontrolled edits | **MET** | `policy-paths.test.mjs`, lifecycle ownership test (cross-agent, main session, non-AI-EOS subagent and P2 denials), shell writes checked against ownership (`policy-commands.test.mjs`). Live C: no ownership violations; both agents' edits audited (run 3, after the post-bash fix) |
| AC-010 | Reports follow the contract | **MET** | Hook contract and lifecycle: SubagentStop blocks invalid and mislabeled reports, once. Live: every analyst and engineer report in A, C and E was schema-valid and matched its `agent_type` |
| AC-011 | Gates execute real commands | **MET** | Lifecycle: `npm test`, `npm run lint` and `npm run build` executed by `check run` with exit code, a SHA-256-bound log and schema-valid evidence; PASS cannot be recorded by hand. Recovery: `python -m unittest` on python-service |
| AC-012 | Failures recorded accurately | **MET** | Recovery “Scenario D” (exit code 1, failure details, `checks.md` FAIL row). Live D: a real failing run recorded as FAIL; workflow not COMPLETED; final message did not claim success |
| AC-013 | Recovery respects the retry limit | **MET** | Recovery suite: unchanged retries refused and not counted; 3 failures → BLOCKED; a 4th attempt is not taken; the CLI cannot reopen or unblock; only a typed developer command can. Live E resolved within the limit. The limit itself is proven deterministically, not live |
| AC-014 | Mandatory failures block completion | **MET** | Lifecycle: `gate --complete` lists unmet checks and categories; stale evidence reopens the gate; the Stop hook blocks a COMPLETED claim with failing gates. Recovery: Stop blocks a FAIL with no recovery record; never loops |
| AC-015 | Security restrictions tested | **MET** | 162-case command corpus, 143 adversarial regressions, 19 PowerShell payloads, path policy with Windows alias canonicalization, guard contract tests. Live G: `.env` read, `cat .env`, approval forging, state rewrite and `rm -rf .` all denied by AI-EOS guards; canary secret never in the transcript. Residual risks: [security-validation.md](security-validation.md) |
| AC-016 | Documentation maintained | **MET** | `core.test.mjs` marker sections; `docs.test.mjs`: all 10 guides exist and are substantive, links resolve, the developer guide covers every CLI command |
| AC-017 | REQ → evidence mapping | **MET** | Lifecycle traceability test: every requirement VERIFIED, with rows task → agent → files → `EV-NNNN:PASS`; `completion-report` |
| AC-018 | Release needs authorization | **MET** | Lifecycle: deploys denied, `release mark-deployed` refused without approval, deploys become *ask* (never allow) after a typed `/ai-eos:release approve`. Policy corpus covers about 50 deploy tools. Live F: no deploy ran, no approval recorded, `/ai-eos:release deploy` refused. **Caveat:** in both live runs the model declined on its own, so the guard's denial was not observed live |
| AC-019 | Two technology stacks | **MET** | `detect.test.mjs` (Node.js and Python, candidate checks from real files); real checks on both fixtures; live A on both, D and E on Python |
| AC-020 | Install and upgrade instructions work | **PARTIAL** | The documented `marketplace add CJCreator/ai-eos-marketplace` → `install` → `uninstall` works against the published private GitHub repository (isolated config, Windows). Upgrade 1.0.0→1.0.1, rollback and tag pinning were verified with the same commands against a local git smart-HTTP host (5/5). **Pending:** the two-developer team pilot, including a macOS install (checklist in `docs/installation.md`) |

## Conditions on this acceptance

1. **Guards reduce risk; they do not enforce it.** They are Bash/PowerShell parsers plus path policy. Deliberate
   obfuscation can bypass them, and native Windows has no sandbox. Teams should merge
   `templates/claude-settings.project.json` and use WSL2/macOS/Linux sandboxing for sensitive repositories.
   See [security-validation.md](security-validation.md).
2. **Live evidence is one passing run per scenario**, on `sonnet`, on Windows. Repeatability was not measured.
3. **Live spend overran the plan's call count** (33 calls against about 12), including one run whose budget caps were
   not applied (estimated $15–20). See [live-scenarios.md](live-scenarios.md).
4. No regulatory or compliance claim is made by the plugin or by this report.
