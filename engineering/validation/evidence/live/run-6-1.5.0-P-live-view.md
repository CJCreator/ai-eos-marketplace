# Run 6 (1.5.0, Linux CI container): scenario P with the live-view engine (2026-11-02)

Model: sonnet · Claude Code 2.1.316 (Claude Code) · linux 6.18.44-fc-v185 · Node v22.23.4

Why this run: 1.5.0 adds the workflow event log (`engineering/.ai-eos/events.jsonl`), the weighted progress figure in
`state.json` and the hooks module that draws the live view. A `claude -p` run has no surface, so the module draws
nothing here; this run proves the engine side the module reads from, on a real workflow.

| Scenario | Permission mode | Status | Cost | Duration |
|---|---|---|---|---|
| P: Run and verify an approved plan with no pre-approved permissions (no prompts) | default | **PASS** | $0.4483 | 69s |

Assertions, copied from `results.md` (the last two are new in 1.5.0):

- ✅ plan approved by the typed command
- ✅ no permission prompts on the in-plan path (auto_allow)
- ✅ BE-001 and FE-001 verified without any approvals beyond the plan
- ✅ checks ran through the engine (real evidence)
- ✅ events.jsonl records dispatch, report and check events
- ✅ progress reaches 100 at COMPLETED

Raw JSON outputs stay local in `tests/e2e/results/2026-11-02T04-46-28-201Z/` (git-ignored).
