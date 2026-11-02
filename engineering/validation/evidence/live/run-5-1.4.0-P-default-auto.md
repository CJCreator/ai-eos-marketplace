# Run 5 (1.4.0, Linux CI container): scenario P after the guard corrections (2026-11-01)

Model: sonnet · Claude Code 2.1.316 (Claude Code) · linux 6.18.44-fc-v185 · Node v22.23.4

Why this run: after run 4 the adversarial review closed several auto-allow bypasses (unresolvable write targets,
symlinks, bulk writers, inline scripts, `xargs rm`, non-standard `node` binaries). A first re-run of P then failed
with two false prompts: the orchestrator's `AIEOS() { node … "$@"; }` shell function tripped the non-standard-node rule,
and `find … -not -path './node_modules/*'` counted as a secret read. Both are fixed (regression cases in
`tests/unit/policy-bypass.test.mjs`) and P was run twice more: once in the default permission mode and once in
`--permission-mode auto` (`AIEOS_E2E_MODE=auto`).

| Scenario | Permission mode | Status | Cost | Duration |
|---|---|---|---|---|
| P: Run and verify an approved plan with no pre-approved permissions (no prompts) | default | **PASS** | $0.4233 | 81s |
| P: Run and verify an approved plan with no pre-approved permissions (no prompts) | auto | **PASS** | $0.5389 | 131s |

Both runs, copied from `results.md`:

- ✅ plan approved by the typed command
- ✅ no permission prompts on the in-plan path (auto_allow)
- ✅ BE-001 and FE-001 verified without any approvals beyond the plan
- ✅ checks ran through the engine (real evidence)

## Transcript facts (checked after the run, not asserted by the harness)

- `permission_denials`: none in any of the `claude -p` calls (approve, run, verify) in either mode. Under
  `--permission-prompts none` a guard `ask` is reported as a denial, so the corrected guard produced no prompt on the
  in-plan path in default mode or in auto mode.
- Auto mode took longer (131 s against 81 s) with the same number of agent dispatches; the difference is the
  classifier's review of the subagent spawns and reports, not the plugin.
- Raw JSON outputs stay local in `tests/e2e/results/2026-11-01T18-25-51-210Z/` (default) and
  `tests/e2e/results/2026-11-01T18-27-20-577Z/` (auto), git-ignored.
