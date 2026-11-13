# Hooks guide

Configured in `hooks/hooks.json`; scripts in `hooks/scripts/*.mjs` (Node, zero dependencies), sharing logic with the
engine in `scripts/lib/`. The input fields used here were captured from Claude Code 2.1.314 (see
`tests/fixtures/hook-inputs/`).

| Event | Matcher | Script | Behavior | Blocks? |
|---|---|---|---|---|
| SessionStart | `startup\|resume\|clear\|compact\|fork` | session-start | Injects workflow status, approvals, ready/blocked tasks, last checkpoint, rules and the CLI path; warns when Claude Code is older than 2.1.314 (`MIN_HOST_VERSION` in `scripts/lib/hostversion.mjs`) and records `host_version` in `session.json` | no |
| UserPromptExpansion | `^ai-eos:(decide\|go\|setup\|plan\|release\|verify\|review)$` | prompt-expansion | Human-only decisions typed by the developer: `/ai-eos:decide D-NNN <option>`, `approve autopilot\|plan\|release`, `accept F-NNN <reason>`, `reopen REC-NNN <reason>`, `unblock <STATE> <reason>`, `waive <category> <reason>` (a human waiver of a mandatory check category, evidence `CHK-WAIVER-<CATEGORY>`); `/ai-eos:setup --approve-envelope` records an approval intent, and a typed `/ai-eos:go` approves the envelope that `aieos autopilot propose` printed (see below); the retired 1.7 verbs (`plan approve`, `release approve`, `verify reopen`, `verify unblock`, `review accept`) record nothing and print the `/ai-eos:decide …` replacement (1.9); a trailing reply code from a notification binds an inbox answer to it | no |
| PreToolUse | `Bash\|PowerShell` | guard-bash | Command policy: catastrophic deny, secret exposure deny, engine-record tampering deny, deploy gating, P2 ask, read-only agents, `claim` binding (task locks and, since 1.7, ad-hoc reservations) | deny/ask |
| PreToolUse | `Write\|Edit\|NotebookEdit\|MultiEdit` | guard-write | Secrets/.git/engine records deny; approval gate; claim + ownership; read-only confinement; P2 ask | deny/ask |
| PreToolUse | `Read\|Grep` | guard-read | Secret files (`.env`, keys, credentials, tfstate…) deny | deny |
| PreToolUse | `mcp__.*` | guard-mcp | MCP tools (inside a workspace only): an input that references `engineering/.ai-eos` or a secret path is denied; a tool whose name (or `method`/`action`/`operation`/`command`/`verb` argument) has a mutating verb asks (category `mcp_mutation`, parked under a valid autopilot policy, never allowed by the envelope); `guards.mcp_allow_tools` globs silence that ask only. A tool whose operation hides elsewhere in its arguments is not classified | deny/ask |
| PostToolUse | `Write\|Edit\|NotebookEdit\|MultiEdit` | post-write | Records touched files per agent; optional formatter on that file; JSON/JS/Python syntax check (exit 2 feedback) | feedback |
| PostToolUse | `Bash\|PowerShell` | post-bash | Records files written through the shell (redirects, heredocs, `sed -i`, `cp`, `tee`) as touched by the acting agent and syntax-checks them | feedback |
| SubagentStart | all (filters `ai-eos:*`) | subagent-start | Appends an `agent` event `{ action: "start", agent_type, agent_id }` for the concurrency report (since 1.6.0) | never |
| SubagentStop | all (filters `ai-eos:*`) | subagent-stop | Report contract enforcement and capture (a second invalid report FAILs the task, releases its lock and saves the message under `reports/rejected/`); releases the agent's ad-hoc reservation (1.7); appends an `agent` event `{ action: "stop", agent_type, agent_id, task_id }` | once |
| Stop | all | stop | Blocks once if COMPLETED fails the gate or a mandatory FAIL has no recovery record. On the pass-through stop, a COMPLETED workflow whose gate fails goes back to `VERIFYING` | once |
| PreCompact | `manual\|auto` | pre-compact | Writes a checkpoint and refreshes progress.md | never |
| Notification | `permission_prompt` | notification | Logs each permission prompt to `engineering/.ai-eos/prompts.jsonl` for `aieos report timing` (Claude Code fires it only after a prompt has waited a few seconds, so quickly answered prompts are not counted) | never |

## Contract

- Input is JSON on stdin. Common fields: `session_id`, `cwd`, `hook_event_name`. Inside subagents, `agent_id` and
  `agent_type` (`ai-eos:<agent>`) are present on tool events. Windows tool paths are backslash-absolute.
- Output: PreToolUse uses `hookSpecificOutput.permissionDecision` (`deny`/`ask`/`allow`; see docs/security.md). Stop/SubagentStop use `decision: "block"` + `reason`, honoring `stop_hook_active`, so they never loop.
- **`allow`** depends on `auto_allow` (workspace only). With the default `"listed"` the hook emits `allow` for the
  engine's own commands, registered check commands, read-only git and listing commands and in-plan edits, and no
  opinion for everything else, so Claude Code's own permissions decide. `"all"` also allows every call the guard has no
  objection to (the 1.x behaviour); `"off"` allows only the engine's own commands. Deletions, off-plan changes and the
  other asks apply whatever the value. While `ai-eos.config.json` is invalid the hook allows only the engine's own
  commands, and a call that would have passed asks with the config error (`config_invalid`).
- **Permission mode aware:** the input's `permission_mode` lets the guards apply `guards.concerns = "classifier"` only
  in auto mode; they emit `additionalContext` with their reason instead of a decision in that case.
- **Fail closed:** PreToolUse guards are registered with `onFailure: "block"`. A crash or a missing Node blocks the
  tool call with the error instead of silently allowing it.
- **Inert without a workspace:** only universal protections (secrets, catastrophic commands, deployments, `.git`)
  apply in repositories without `engineering/.ai-eos/`.

## Autopilot approval by typed command

The model never approves an envelope. `aieos autopilot propose` only writes and prints the envelope (and, after
`/ai-eos:setup --approve-envelope`, stores its hash); it never approves. Only a typed `/ai-eos:go` or
`/ai-eos:decide approve autopilot` approves exactly that envelope, within 30 minutes, in the same session, while the
`autopilot` block is unchanged. `/ai-eos:go` is therefore a typed trigger of the prompt hook as well as a skill. The
1.x `human-cli` approval source no longer exists.

## Hooks module (live view)

`hooks/hooks.json` also names a hooks module, `"modules": ["./register.tsx"]`, since 1.5.0. It is TypeScript that the
engine compiles and runs inside Claude Code (no Node, no DOM; everything goes through `$`). It draws the AI-EOS pane,
the band above the prompt, the step cards, the status line and the notifications. Its code lives under
`hooks/live/`; its `$.state` contract is `types/index.d.ts`.

**What it hooks**

| Hook | Used for |
|---|---|
| `ui.render` on `Pane` | The AI-EOS pane (whole board on the main transcript, one agent's card with an agent transcript in view) |
| `ui.render` on `AbovePrompt` | The band: spinner, state, bar, slots in use (`▶ 5/7 slots`), task glyphs (`⌛` overdue), elapsed, ETA (`~38m left`, from `progress.eta_ms`), tokens, cost, context fill |
| `ui.render` on `Placed` | Step cards left in the transcript (`$.ui.place`) |
| `classic.PostToolUse`, `classic.SubagentStart`, `classic.SubagentStop`, `classic.Stop`, `classic.Notification` | Re-read the event log and `$.agent.list()`; mark a waiting prompt; stop timers when the last agent finishes |
| `turn.complete` | Per-agent tokens and cost (`usage`, `agentId`) |
| `command.run` | `/ai-eos-live open\|close\|toggle` |
| `ui.close` | Remember that the person closed the pane, so it is not reopened on the next event |

**What it never hooks:** `tool.call`, `tool.check`, `agent.spawn`. The module cannot allow, deny, delay or alter a
tool call or a dispatch; those decisions stay with the command hooks above. `claude plugin validate --strict` lists no
gating hooks for the module.

**Where the data comes from:** `engineering/.ai-eos/events.jsonl` (tailed by offset through `$.fs.read`, 4 MiB
guard), `$.agent.list()` for the live status of each subagent, `turn.complete` and `$.session.usage()` for tokens,
cost, context fill and rate-limit windows. It reads `state.json` only for the initial board.

**What it writes:** `engineering/.ai-eos/usage.json` (tokens and cost per workflow, agent, task and phase). Nothing
else: no state transition, no lock, no approval, no file of yours.

**Config** (`engineering/ai-eos.config.json`, `live`): `enabled`, `auto_open`, `motion` (`full` | `reduced` | `off`),
`cards` (`all` | `milestones` | `off`), `notify`, `tick_ms` (100–10000), `budget_usd` (number or `null`). Defaults in
`scripts/lib/config.mjs`.

**Fails quiet:** a missing or corrupt log draws "no workflow" and logs once through `$.ui.log`; a hook that throws is
skipped by the engine. Under `claude -p` there is no surface: the module loads and draws nothing.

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

## Stop hook and unfinished work (2.1)

The Stop hook blocks the end of a turn while the workflow has unfinished work and the run state shows progress is
possible, records a `stall` event when it is not, and notifies the developer about stuck inbox items. It still
returns a COMPLETED workflow with a failing gate to VERIFYING. `aieos state run` prints the run state (`run.json`).
