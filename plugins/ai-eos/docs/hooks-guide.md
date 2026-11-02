# Hooks guide

Configured in `hooks/hooks.json`; scripts in `hooks/scripts/*.mjs` (Node, zero dependencies), sharing logic with the
engine in `scripts/lib/`. The input fields used here were captured from Claude Code 2.1.314 (see
`tests/fixtures/hook-inputs/`).

| Event | Matcher | Script | Behavior | Blocks? |
|---|---|---|---|---|
| SessionStart | `startup\|resume\|clear\|compact\|fork` | session-start | Injects workflow status, approvals, ready/blocked tasks, last checkpoint, rules and the CLI path | no |
| UserPromptExpansion | `^ai-eos:(plan\|release\|verify\|review)$` | prompt-expansion | Human-only actions typed by the developer: `plan approve`, `release approve`, `verify reopen REC-NNN <reason>`, `verify unblock <STATE> <reason>`, `review accept F-NNN <reason>` | no |
| PreToolUse | `Bash\|PowerShell` | guard-bash | Command policy: catastrophic deny, secret exposure deny, engine-record tampering deny, deploy gating, P2 ask, read-only agents, `claim` binding | deny/ask |
| PreToolUse | `Write\|Edit\|NotebookEdit\|MultiEdit` | guard-write | Secrets/.git/engine records deny; approval gate; claim + ownership; read-only confinement; P2 ask | deny/ask |
| PreToolUse | `Read\|Grep` | guard-read | Secret files (`.env`, keys, credentials, tfstate…) deny | deny |
| PostToolUse | `Write\|Edit\|NotebookEdit\|MultiEdit` | post-write | Records touched files per agent; optional formatter on that file; JSON/JS/Python syntax check (exit 2 feedback) | feedback |
| PostToolUse | `Bash\|PowerShell` | post-bash | Records files written through the shell (redirects, heredocs, `sed -i`, `cp`, `tee`) as touched by the acting agent and syntax-checks them | feedback |
| SubagentStop | all (filters `ai-eos:*`) | subagent-stop | Report contract enforcement and capture | once |
| Stop | all | stop | Blocks once if COMPLETED fails the gate or a mandatory FAIL has no recovery record | once |
| PreCompact | `manual\|auto` | pre-compact | Writes a checkpoint and refreshes progress.md | never |
| Notification | `permission_prompt` | notification | Logs each permission prompt to `engineering/.ai-eos/prompts.jsonl` for `aieos report timing` (Claude Code fires it only after a prompt has waited a few seconds, so quickly answered prompts are not counted) | never |

## Contract

- Input is JSON on stdin. Common fields: `session_id`, `cwd`, `hook_event_name`. Inside subagents, `agent_id` and
  `agent_type` (`ai-eos:<agent>`) are present on tool events. Windows tool paths are backslash-absolute.
- Output: PreToolUse uses `hookSpecificOutput.permissionDecision` (`deny`/`ask`/`allow`; see docs/security.md). Stop/SubagentStop use `decision: "block"` + `reason`, honoring `stop_hook_active`, so they never loop.
- **`allow`** is emitted for the engine's own commands and, with `auto_allow` (default on, workspace only), for every
  call the guard has no objection to. Deletions and off-plan changes still `ask`. With `auto_allow: false` the guards
  never emit `allow` for ordinary calls and your permission settings stay in charge.
- **Permission mode aware:** the input's `permission_mode` lets the guards apply `guards.concerns = "classifier"` only
  in auto mode; they emit `additionalContext` with their reason instead of a decision in that case.
- **Fail closed:** PreToolUse guards are registered with `onFailure: "block"`. A crash or a missing Node blocks the
  tool call with the error instead of silently allowing it.
- **Inert without a workspace:** only universal protections (secrets, catastrophic commands, deployments, `.git`)
  apply in repositories without `engineering/.ai-eos/`.

## Performance

Each guard is one Node process: about 140–320 ms on Windows, of which 75–110 ms is Node startup (measured on the
development machine). They never run test suites. PostToolUse runs at most a single-file formatter and syntax check.

## Testing hooks

```bash
npm run test:hooks                                  # contract tests (stdin JSON → exit code + JSON)
echo '{"cwd":".","tool_name":"Bash","tool_input":{"command":"cat .env"}}' | node plugins/ai-eos/hooks/scripts/guard-bash.mjs
claude --debug --plugin-dir ./plugins/ai-eos        # watch hook execution live
```

The command policy is covered by a 160+ case corpus in `tests/unit/policy-commands.test.mjs`. Add a case for every
new rule, including benign look-alikes.
