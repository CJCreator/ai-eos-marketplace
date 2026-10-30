# Hook validation report

Date: 2026-10-30 · Input fields verified against payloads captured from Claude Code 2.1.314 (Spike S-1).

## Configuration

`plugins/ai-eos/hooks/hooks.json` wires only documented events to existing scripts via `${CLAUDE_PLUGIN_ROOT}`.
PreToolUse guards use `onFailure: "block"`, verified to fail closed (a crashing or missing script blocks the call).
Test: `hooks.json wires only documented events to existing scripts; guards fail closed`.

## Contract tests (`tests/hooks/contract.test.mjs`, 14 tests, all PASS on Windows and Linux)

| Contract | Result |
|---|---|
| Every hook: malformed stdin → exit 1 with an "AI-EOS" message; empty payload → exit 0, no output | PASS |
| PreToolUse output shape: `hookSpecificOutput.{hookEventName, permissionDecision, permissionDecisionReason}` | PASS |
| Guards never emit `allow` for ordinary calls (user permissions stay in charge) | PASS |
| Captured Windows subagent payload (backslash paths, `agent_type`) resolves; unclaimed agent denied | PASS |
| SessionStart injects context only with a workspace | PASS |
| PreCompact writes a checkpoint and never blocks | PASS |
| SubagentStop ignores non-AI-EOS agents; blocks once on an invalid report; honors `stop_hook_active` | PASS |
| UserPromptExpansion handles only human actions; refusals carry reasons | PASS |
| PostToolUse records touched files; JSON/JS syntax errors → exit 2 feedback | PASS |
| PostToolUse (Bash/PowerShell) records shell-written files per agent (heredoc, redirect) and syntax-checks them | PASS |
| A project reached through a symlink/junction keeps every protection (engine records, secrets, ownership, post-write) | PASS |
| Guard performance budget | PASS |
| Hook script inventory matches configuration | PASS |

## Behavior tests through the real scripts (integration)

| Behavior | Test |
|---|---|
| Plan-approval gate blocks agents and main-session source edits while awaiting approval | lifecycle "implementation is impossible before the human approves" |
| Typed `/ai-eos:plan approve` records a hash-bound approval; the record is write-protected | lifecycle "typed /ai-eos:plan approve…" |
| Claim binding: wrong agent type refused; one instance per task | lifecycle "independent tasks are locked in parallel…" |
| Ownership: cross-task, main-session and non-AI-EOS subagent edits denied | lifecycle "file ownership prevents uncontrolled concurrent edits" |
| Stop hook blocks a COMPLETED claim with failing gates and an unrecorded failure; never loops | lifecycle + recovery tests |
| Typed `/ai-eos:verify reopen|unblock` performs human-only recovery actions; no CLI path exists | recovery "Scenario E" |

## Policy corpus (`tests/unit/policy-commands.test.mjs`)

- 162 baseline commands (catastrophic, secrets, engine records, deploys, P2, benign look-alikes)
- 143 adversarial-review payloads (permanent regressions)
- 19 PowerShell payloads
- Plus targeted tests for exact-path auto-allow, deploy gating after approval, check-run inheritance, subagent
  engine restrictions, shell-write ownership, read-only agents, config extensions, protected branches with HEAD
  resolution, and secret-aware recursive search.

## Latency (Windows 11, Node 24)

| Hook | Mean per call | Bare Node startup |
|---|---|---|
| guard-bash | 216 ms (PowerShell input 317 ms) | 110 ms |
| guard-write | 221 ms | 110 ms |
| guard-read | 242 ms | 110 ms |

All well inside the 10–15 s timeouts. No hook runs a test suite.

## Found live

Live scenario C (run 2) showed the frontend agent appending to a file through a Bash heredoc. PostToolUse covered
only Write/Edit, so `touched.json` missed that edit and the per-agent audit was incomplete. Fix: the `post-bash` hook
records shell write targets per agent and syntax-checks them; engineer agents and the task packet now say to use
Write/Edit. Scenario C passed on the re-run (run 3). Ownership was never at risk: guard-bash already applied the path
policy to shell write targets before execution. See [live-scenarios.md](live-scenarios.md).

## Not verified

- PreCompact's input payload could not be triggered in headless mode. The handler relies only on common fields,
  and its output path is tested.
- `ask` decisions inside **background** subagents: Claude Code's prompt behavior there was not observed. With
  `--permission-prompts none` they are denials, which is the safe direction.
