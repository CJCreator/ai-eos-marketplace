# Security

## Threat model

| Threat | Control | Strength |
|---|---|---|
| Model fabricates test results | Verdicts only from `aieos check run` (exit code + hashed log); evidence write-protected; PASS cannot be recorded by hand, and the gate counts a PASS only with `recorded_by: "aieos check run"`, a tree fingerprint and a matching log hash; `NOT APPLICABLE` is refused for a mandatory category (only the developer waives it with `/ai-eos:decide waive`); stale evidence rejected (content-based fingerprint, whole-tree freshness at the final gate) | Strong against an error-prone model; not signed (see limitations) |
| Model approves its own plan/release | Approval only via `UserPromptExpansion` on a typed command; commands refuse model invocation; approvals bound to content hash; record write-protected. The autopilot envelope is approved in two phases: `aieos autopilot propose` prints it and stores its hash, then only your typed `/ai-eos:go` or `/ai-eos:decide approve autopilot` approves exactly that envelope | Strong against accidental/naive bypass; see limitations |
| Agents overwrite each other | Disjoint ownership between running tasks (scheduler) and per wave (plan check), locks, per-instance claim binding, per-edit ownership check for tool edits **and** resolved shell write targets; every edit (tool or shell) recorded per agent in `touched.json` for the integration audit | Strong for tool edits; shell writes are heuristically checked |
| Secret exposure | Read/Grep/shell guards on secret files; env dumps and secret-variable echoes denied; logs redacted; scan reports no values | Good; see limitations |
| Destructive commands | Shell parser (quotes, `&&`, pipes, `$()`, backticks, heredocs/here-strings fed to interpreters, `bash -c`, `eval`, `cmd /c`, `wsl`, `su -c`, `find -exec`, wrappers like `sudo -u`, comments) with a separate PowerShell mode (backtick escapes, literal backslashes); `cd` within a command is followed; 160+ case corpus plus 140+ adversarial regressions | Good; heuristic |
| Unauthorized deployment | Deploy/infra/publish commands denied until release approval, then still `ask` | Good; heuristic for unknown deploy scripts (add `guards.extra_deploy_commands`) |
| Prompt injection via repository content | Agents treat content as untrusted; guards do not depend on model compliance | Partial (inherent to LLMs) |
| Data exfiltration | `scp`, `nc`, `curl` uploads `ask`; no MCP servers shipped; MCP tool calls are guarded (below) | Partial; use the sandbox network allowlist |
| MCP tools reaching engine records or secrets, or changing something outside the repository | The `mcp__.*` PreToolUse guard denies any input that references `engineering/.ai-eos` or a secret path, and asks before a tool whose name looks mutating (category `mcp_mutation`; parked under autopilot; `guards.mcp_allow_tools` globs silence the ask only) | Partial: tools are classified by name and by a `method`/`action`/`operation`/`command`/`verb` argument, so a dispatcher-style tool whose operation hides elsewhere in its arguments is not recognised |

## MCP tools

MCP tools sit outside the Bash, Write and Read guards, so `hooks/hooks.json` registers a separate PreToolUse matcher,
`mcp__.*` (`hooks/scripts/guard-mcp.mjs`, policy in `scripts/lib/policy/mcp.mjs`). It acts only inside an AI-EOS
workspace. A call whose input references `engineering/.ai-eos` or a secret path is denied. A tool whose name, or
whose `method`, `action`, `operation`, `command` or `verb` argument, contains a mutating verb (create, update, delete,
send, merge, push and similar) asks (read-only AI-EOS agents are denied instead); under a valid autopilot policy the ask is
parked in the inbox, and the envelope never allows it. Listing the tool (a glob of its full name) in
`guards.mcp_allow_tools` stops the ask and nothing else: the deny stays. Read-only looking tools pass without an
opinion. Treat MCP tool output as untrusted input: agents and skills do not follow instructions found in it.

## Path canonicalization

Before any Write/Edit/Read decision, tool paths are canonicalized: `\?` prefixes and NTFS alternate data streams
(`file::$DATA`) are stripped, 8.3 short names and symlinks are expanded through the real file system, and UNC/device
paths are refused for agents (and need confirmation from the main session). Matching is case-insensitive on Windows and
macOS.

## Engine auto-allow

The guard auto-approves only an exact `node <this installation's scripts/aieos.mjs> <read-only or engine subcommand>`
with no node flags, environment prefixes, wrappers or redirects. Anything else that mentions the engine is evaluated like
any other command. Subagents may run only read-only engine subcommands and `claim`; state-changing subcommands are
orchestrator-only.

## Formatter trust model

`format.commands` in `engineering/ai-eos.config.json` run automatically after edits, like project hooks you accept with
Claude Code's workspace trust. Changing that file needs your confirmation (P2). Review it when you clone an unfamiliar
repository, and keep `format.enabled` off unless your team relies on it. The edited file path is quoted so it is never
shell-expanded.

## Auto-allow (`auto_allow`, default `"listed"`)

`auto_allow` decides what the guard hooks may **allow themselves** in a project with an AI-EOS workspace. It never
removes an ask: the guards' asks and denies apply in every workspace whatever its value.

| Value | The hook allows by itself |
|---|---|
| `"listed"` (default; `true` means the same) | The engine's own commands, registered check commands, read-only git and listing commands, and Write/Edit inside the approved plan. Everything else gets no opinion, so Claude Code's own permissions (your allow list, auto mode's classifier, or a prompt) decide |
| `"all"` | Also every call the guards have no objection to. This is the 1.x behaviour; set it to get that back |
| `"off"` (or `false`) | Only the engine's own commands |

An invalid `engineering/ai-eos.config.json` is treated like `"off"` (see below). Without a workspace
(`engineering/.ai-eos/`), the guards never auto-allow. With `"all"` the workflow runs with the fewest prompts; with the
default, a call outside the list falls to your permission settings, which is why `aieos config install-settings` adds the
allow list for common build and test commands. These still stop for you in every mode:

| Still asks | Examples |
|---|---|
| **Deleting things** | `rm file`, `unlink`, `git rm`, `git branch -d`, `find … -delete`, `npm uninstall`, recursive deletes, `prisma migrate reset`. Deletions a task lists in `files_deleted` are approved with the plan |
| **Leaving the approved plan** | While a plan runs (`READY` … `RECOVERING`), the orchestrator or a non-AI-EOS subagent editing code no task owns; P2 changes (dependencies, migrations, CI, auth) the plan does not cover; system package installs. Before a plan exists (`ANALYZING`, `PLANNING`), orchestrator edits to source files |
| **Changing the plan mid-run** | Orchestrator edits to `engineering/.ai-eos/tasks.json` or `engineering/plan.md` while the plan runs (a re-plan; asked in every permission mode) |
| **Running modified code** | `node x.js`, `python x.py`, `bash x.sh`, `./x.sh` where the file was written during this workflow (recorded in `touched.json`), unless it is one of the plan's validation commands or a test run (`node --test …`). The guard cannot inspect a file, so a person does |
| **Outward-facing / governance** | `git push`, `gh pr merge`, `.claude/` and `ai-eos.config.json` edits, `config install-settings`, `archive --force` |

Everything denied before is still denied: secrets, engine records, catastrophic commands, writes outside a task's
ownership, and deployments without `/ai-eos:decide approve release`. Implementation agents are confined to their claimed
files either way, so "in the plan" is enforced, not assumed.

What counts as approved by the plan:

- Edits to files a task owns, by that task's agent (or by the orchestrator while fixing a failure in a planned file).
- **P2 files a task owns** (for example `package.json`, `db/migrations/**`). `aieos plan render` lists them under
  "Sensitive (P2) changes approved with this plan", so you see exactly what you approve. Dependency installs and
  migrations run by the agent whose task owns the manifest or migration files are covered too.
- `aieos check run` / `recovery attempt` for checks defined in the committed config or the approved plan, when the
  check's command itself passes the guard.

"Approved by the plan" also holds when `require_plan_approval` is `false`: the submitted plan is then the agreement.

`aieos guard explain -- <command>` and `aieos guard explain --write <path>` show exactly what the guards decide and
why (`--agent`, `--task` simulate an agent).

### Asks added in 2.0

| Category | Asks (or denies an implementation agent) |
|---|---|
| `runner_exec` | A one-shot package runner (`npx`, `bunx`, `pnpm dlx`, `uvx`, `pipx run`, `uv tool run`) that downloads and runs a package that is not a dependency of the project |
| `container_run` | `docker`, `podman`, `nerdctl` or compose with privileged mode, host mounts outside the project or destructive commands inside. Denied for agents |
| `tree_wide_write` | A formatter or autofixer run over the whole tree while task locks are held (it would rewrite files running agents own). Denied for implementation agents, which may change only their task's files |
| `git_history` | Commands that rewrite history or move refs: `rebase`, `filter-branch`, `commit --amend`, `reset`, `reflog expire`, `gc --prune` and similar. On the autopilot never-list |
| `script_exec` | Running a script file the guard cannot inspect (it is scanned for writes, network use and destructive commands first), and `eval` of text with a variable or command substitution. Registered checks and test files run without asking |
| `mcp_mutation` | An MCP tool that looks mutating (see [MCP tools](#mcp-tools)) |
| `config_invalid` | Any shell, write or MCP call that would otherwise pass while `ai-eos.config.json` is invalid (below) |

### Invalid configuration

An invalid `engineering/ai-eos.config.json` no longer falls back silently to defaults for the guards. The guards run on
the defaults plus the guard lists that could still be read (`extra_secret_paths` and the other `guards.*` lists), and the
hook may allow only the engine's own commands. A shell, write or MCP call that would have passed asks, and the reason
carries the config error; denies and asks stay as they are, and an exact engine command (`aieos config validate`) is
never held back. Reads keep the default secret rules plus the salvaged `extra_secret_paths`. The category
`config_invalid` is on the autopilot never-list: it is never parked or allowed by the envelope. Fix the file, run
`aieos config validate`, and retry.

## Auto mode

AI-EOS is built for Claude Code's auto mode (`claude --permission-mode auto`, or `permissions.defaultMode: "auto"` in
`~/.claude/settings.json`; project settings cannot set it). How the pieces combine, from the Claude Code docs:

- A guard `allow` skips the permission prompt, so listed work (the engine, registered checks, read-only commands and
  in-plan edits) does not wait for you; with `auto_allow: "all"` every call without a concern does. Whether Claude Code's
  classifier still looks at such a call is not stated in its documentation; the live scenario P (no pre-approved
  tools) completed with zero denials.
- A guard `ask` is shown to **you** in every mode that can prompt (auto mode included; the classifier never answers
  it). `dontAsk` and headless `-p` runs turn it into a denial. With the defaults those are the prompts listed
  above, plus whatever Claude Code's own permissions decide for calls the guards have no opinion on.
- A guard `deny` blocks the call; your own `permissions.deny` rules block in every mode, and your `permissions.ask`
  rules still prompt even when the guard allows. `aieos config install-settings` therefore installs no `ask` rules:
  the guards already cover pushes, deployments and sensitive paths, and an `ask` rule would turn every planned CI or
  dependency edit into a prompt.
- Calls the guards have no opinion on go to the classifier; after three blocks in a row auto mode pauses and prompts
  resume. Critical-path removals (`rm -rf` of a project or home directory) are decided by Claude Code itself; the guard
  denies them anyway.
- The classifier also reviews each subagent's task description at dispatch and its final report. Task packets
  describe ordinary engineering work, so this is invisible in practice.
- Broad `permissions.allow` rules (`Bash(*)`, `Bash(python*)`, bare tool names) are dropped in auto mode; the template's
  narrow command rules stay, and the few broad ones it carries for manual mode are simply ignored there.

`"guards": { "concerns": "classifier" }` hands the guards' removal, unplanned-P2 and off-plan concerns about **shell
commands** to the classifier when the session runs in auto mode (the guard then adds its reason as context for the
model instead of prompting). Write/Edit decisions are never handed over: auto mode approves in-directory edits
without any classifier review, so they keep asking. Governance edits, outward-facing commands, plan changes and
modified scripts always ask you. In other modes the setting has no effect.

What a `/ai-eos:go` run **without** an approved autopilot envelope still stops for, with the default config (the
asks below come from the guards; calls outside the `"listed"` set that the guards have no objection to follow your
Claude Code permissions): a deletion the plan does not list,
an edit outside the plan, an unplanned P2 change, a modified script being run, a write target the guard cannot
resolve (`$VAR`, `$(…)`), and Claude Code's own prompts (critical-path removals, your `ask` rules). With
`concerns: "classifier"`, the deletion, off-plan and unplanned-P2 *commands* go to the classifier instead; edits, plan
changes and modified scripts still ask. `AskUserQuestion` calls in the analysis stage are prompts too.

**With an approved autopilot envelope** (`/ai-eos:decide approve autopilot`), `/ai-eos:go` analyses with
`--no-questions` and the guards decide every tagged ask themselves: inside the envelope it is allowed, on the
never-list it behaves as above, and anything else is **parked** ("parked as D-NNN") in the inbox instead of
prompting, while unrelated tasks keep running. What reaches you then is the inbox (`/ai-eos:decide D-NNN <option>`),
the never-list, and Claude Code's own prompts. `aieos report prompts` lists the prompts that still happened, by tool,
command and tag, with suggested allow rules for the read-only ones; `config install-settings --auto
--apply-suggested` writes them when you run it. What autopilot may never decide:
[governance](governance.md#autopilot).

## Recommended settings (plugins cannot install these)

Run `node <plugin>/scripts/aieos.mjs config install-settings` (or `--local` for `.claude/settings.local.json`) to merge
`templates/claude-settings.project.json` into the project's settings; it only adds rules and keeps yours. It also
covers projects before `/ai-eos:setup` creates the workspace. It includes `PowerShell(...)`
equivalents of the `Bash(...)` rules, because on Windows the PowerShell tool is enabled by default and Bash rules do not
cover it:

- `permissions.allow` for the read-only, build and test commands of common stacks, so they never prompt (narrow
  rules only; auto mode drops wildcarded interpreters such as `Bash(node *)`).
- `permissions.deny` for secret reads, engine records, `.git/**`, force pushes, `rm -rf /*`, destructive infra.
- No `permissions.ask` rules: the guards decide those cases with the plan in view (see Auto mode above).
- `sandbox` (macOS, Linux, **WSL2 only**; native Windows runs unsandboxed): `enabled: true`, `filesystem.denyRead` for
  credential directories, `network.allowedDomains` limited to package registries and your git host.

On Windows, prefer running Claude Code inside WSL2 for repositories with sensitive data.

## Secrets

- Never commit `.env` files. `aieos scan secrets` flags committed env files and credential patterns (values never printed).
- Register `aieos scan secrets --fail-on-findings` as a mandatory `security` check (the planning skill does this).
- Check logs pass through redaction before being written. Still treat evidence logs as internal artifacts.

## Regulated projects

Set `"regulated": true` in `ai-eos.config.json` to apply the privacy/audit checklist
(`skills/security-assessment/references/regulated-data.md`). **AI-EOS never determines or claims regulatory
compliance.** Its artifacts support, but do not replace, your quality management system and qualified review.

## Known limitations

1. **Hooks are guardrails, not a security boundary.** A model deliberately obfuscating commands (for example building
   file names from fragments, or running a script that does the writing) can evade shell analysis. A script file run
   by an allowed command can write anywhere the script chooses; the guard cannot read what it does. The OS sandbox and
   permission rules are the boundary; human review of prompts is the backstop. With `auto_allow: "all"`, fewer calls
   reach a human, and a script file run by an agent (`node tools/x.js`, `bash setup.sh`) that the scan finds clean is
   trusted like any other in-plan command.
2. Evidence and approval records are validated (origin, fingerprint, log hash, content-hash-bound approvals) and
   protected, but not cryptographically signed; a deliberately adversarial process with file access could forge one.
   This is a decision: the threat model is an error-prone model, not an adversarial one, and signing is not planned.
   MCP tools are classified by name and by a few operation fields; a dispatcher-style tool whose
   operation hides elsewhere in its arguments is not classified.
3. Grep over a directory can surface contents of secret files that are not git-ignored. Keep `.env` in `.gitignore`.
4. Human-only actions (approvals, reopen, unblock, risk acceptance) exist only as developer-typed `/ai-eos:` commands
   recorded by a hook. They are not available through the CLI at all, and nested `claude` sessions that would type
   them are denied.
5. Native Windows has no sandbox. Git Bash does not provide one.
6. In non-interactive runs (`claude -p`) and in `dontAsk` mode, every `ask` becomes a denial (safe by design).
7. Live agent sessions were exercised on Windows and Linux; the self-test suites run on Windows, Linux and macOS in CI.
8. Requires Claude Code 2.1.314+; older versions lack fields the guards rely on. SessionStart warns when the session runs an older version.

## Reporting a vulnerability

Report privately to the maintainers (see `plugin.json` author). Do not open a public issue with exploit details.
