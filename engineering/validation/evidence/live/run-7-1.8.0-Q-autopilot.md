# Run 7 (1.8.0, Linux CI container): scenario Q, the autopilot proof (2026-11-02)

Model: sonnet · Claude Code 2.1.316 · linux · Node v22 · total cost **$1.95** (preflight $0.17, setup $0.73,
approval $0.06, go $1.00) · 306 s from setup to the end of go.

Flow: a fresh copy of `tests/fixtures/node-web`, with **no pre-approved permissions** (default mode). In `-p` mode,
every prompt becomes a recorded denial.

1. `/ai-eos:setup`
2. `/ai-eos:decide approve autopilot`, typed
3. `/ai-eos:go Implement the feature request in FEATURE_REQUEST.md`

| Status | Assertion |
|---|---|
| ✅ | setup proposed an autopilot envelope from the analysis |
| ✅ | setup registered checks with `paths` |
| ✅ | typed `/ai-eos:decide approve autopilot` records a valid policy |
| ❌ | no permission prompts in setup or go: **1 denial in setup** |
| ✅ | the plan was approved by autopilot, not by a human |
| ✅ | exactly one human approval in the whole run (the autopilot policy) |
| ❌ | no decisions left waiting in the inbox: **D-001 parked in go** |
| ✅ | workflow COMPLETED through the gate |
| ❌ | no guard asks or parks recorded: 1 (the same D-001) |
| ✅ | the project's own test suite passes independently of the engine |
| ✅ | a health endpoint was implemented |
| ✅ | autopilot committed the result locally |

Result: **FAIL, 9 of 12**. The feature was built, verified and committed with one human approval and no plan
approval. The two remaining prompts were real and had the same root cause, which is fixed below.

## Root causes and fixes

1. **Setup denial.** The orchestrator ran `cp engineering/.ai-eos/analysis/ARCHAN-001.md engineering/architecture.md`,
   followed by a `python3 - <<E` heredoc that wrote `risks.md`.
   - Why: `aieos claim` told the architecture analyst it could write only its fragment, so it never wrote
     `architecture.md` and the orchestrator promoted the fragment with a shell script.
   - The guard cannot see what a script writes, so it asked. With no policy yet, that became a denial.
   - Fix: `claim` now lists the analyst's own document as well. The guard already allowed it; only the message was
     wrong.
2. **Parked D-001 in go.** The orchestrator edited `requirements.md` with a `python3 - <<EOF` script.
   - Under autopilot the guard parked it (category `stdin_script`), exactly as designed. The workflow still
     completed, but that edit was lost.
   - Fix: every stage skill now states the rule: edit engineering files with the Edit/Write tools, never with shell
     scripts.

## Concurrency (`aieos report timing`)

ANALYZING, IN_PROGRESS and INTEGRATING each peaked at 2 agents, with averages of 0.7–0.86, and all three were
flagged `serial`. The fixture is tiny: a single survey shard and a 2-task plan. A larger repository is needed to
measure fan-out.

Raw outputs are kept locally in `tests/e2e/results/2026-11-02T14-50-18-107Z/` (git-ignored).
