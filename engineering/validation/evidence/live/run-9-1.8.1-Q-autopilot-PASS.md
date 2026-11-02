# Run 9 (1.8.1 + run-8 fixes, Linux CI container): scenario Q **PASS 12/12** (2026-11-02)

Model: sonnet · Claude Code 2.1.316 · total cost **$1.74** (preflight $0.05, setup $0.63, approval $0.05, go $1.01)
· 287 s from setup to the end of go.

Flow: a fresh copy of `tests/fixtures/node-web`, with **no pre-approved permissions** (default mode; in `-p` mode
every prompt becomes a recorded denial).

1. `/ai-eos:setup`
2. `/ai-eos:decide approve autopilot`, typed
3. `/ai-eos:go Implement the feature request in FEATURE_REQUEST.md`

- ✅ setup proposed an autopilot envelope from the analysis
- ✅ setup registered checks with `paths`
- ✅ typed `/ai-eos:decide approve autopilot` records a valid policy
- ✅ **no permission prompts in setup or go** (no denials)
- ✅ the plan was approved by autopilot, not by a human
- ✅ **exactly one human approval in the whole run** (the autopilot policy)
- ✅ no decisions left waiting in the inbox
- ✅ workflow COMPLETED through the gate
- ✅ no guard asks or parks recorded
- ✅ the project's own test suite passes independently of the engine
- ✅ a health endpoint was implemented
- ✅ autopilot committed the result locally

| Run | Version | Result | Prompts | Cause found and fixed |
|---|---|---|---|---|
| 7 | 1.8.0 | 9/12 | 2 | `claim` listed only the analyst's fragment; the orchestrator edited files through shell scripts |
| 8 | 1.8.1 | 10/12 | 2 | `$A` engine alias judged as an unknown reader; an analyst ran a temporary script |
| 9 | 1.8.1 + fixes | **12/12** | **0** | none |

Concurrency (`aieos report timing`): every stage peaked at 2 agents (averages 0.63–1.21). The fixture has one
survey shard and a 2-task plan, so a wider fan-out needs a larger repository (1.9's `node-chain` fixture).

Raw outputs are kept locally in `tests/e2e/results/2026-11-02T15-14-52-893Z/` (git-ignored).
