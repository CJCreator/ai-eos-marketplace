# Run 8 (1.8.1, Linux CI container): scenario Q re-run after the run-7 fixes (2026-11-02)

Model: sonnet · Claude Code 2.1.316 · total cost **$1.88** (preflight $0.06, setup $0.71, approval $0.06, go $1.05)
· 323 s. Same flow as run 7: setup, then the typed approval, then go, with no pre-approved permissions.

Result: **FAIL, 10 of 12** (run 7 was 9 of 12). `go` ran with **no prompts and no parked decisions**: plan
approved by autopilot, COMPLETED, the project tests pass on their own, the health endpoint exists, committed
locally, and the policy approval was the only human approval. The remaining failures were both in **setup**:

1. **Orchestrator denial.** The command was `A="node …/aieos.mjs"; $A check add CHK-UNIT … --paths 'src/**' …`.
   - The guard saw `$A` as an unknown command reading `src/**`, which could match secret files, and denied the call
     as "would expose secret file contents".
   - Fix: the shell parser now expands literal `NAME="value"` assignments made earlier in the same command when a
     later command word is exactly `$NAME` or `${NAME}`.
   - Values containing `$`, backticks or parentheses are never expanded. PowerShell is untouched.
   - Covered by `tests/unit/shell-vars.test.mjs`. The exact command from this run, which was DENY, is now allowed.
2. **Architecture analyst wrote and ran a temporary script** (`cat > /tmp/.../p.mjs <<'EOF' …`). The guard asked
   with the `temp_script` category. It was logged in `prompts.jsonl`, and it is the second failed assertion.
   - Fix: the six read-only agents now have an "Inspect, do not script" rule: Read, Grep and Glob only, and never
     write or run a script.

Concurrency: ANALYZING, IN_PROGRESS, INTEGRATING and VERIFYING each peaked at 2 agents (averages 0.72–0.99). The
fixture is still too small to measure fan-out.

Raw outputs are kept locally in `tests/e2e/results/2026-11-02T15-05-26-226Z/` (git-ignored).
