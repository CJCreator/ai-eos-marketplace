# Security

## Threat model

| Threat | Control | Strength |
|---|---|---|
| Model fabricates test results | Verdicts only from `aieos check run` (exit code + hashed log); evidence write-protected; PASS cannot be recorded by hand; stale evidence rejected | Strong (deterministic) |
| Model approves its own plan/release | Approval only via `UserPromptExpansion` on a typed command; commands refuse model invocation; approvals bound to content hash; record write-protected | Strong against accidental/naive bypass; see limitations |
| Agents overwrite each other | Disjoint ownership between running tasks (scheduler) and per wave (plan check), locks, per-instance claim binding, per-edit ownership check for tool edits **and** resolved shell write targets; every edit (tool or shell) recorded per agent in `touched.json` for the integration audit | Strong for tool edits; shell writes are heuristically checked |
| Secret exposure | Read/Grep/shell guards on secret files; env dumps and secret-variable echoes denied; logs redacted; scan reports no values | Good; see limitations |
| Destructive commands | Shell parser (quotes, `&&`, pipes, `$()`, backticks, heredocs/here-strings fed to interpreters, `bash -c`, `eval`, `cmd /c`, `wsl`, `su -c`, `find -exec`, wrappers like `sudo -u`, comments) with a separate PowerShell mode (backtick escapes, literal backslashes); `cd` within a command is followed; 160+ case corpus plus 140+ adversarial regressions | Good; heuristic |
| Unauthorized deployment | Deploy/infra/publish commands denied until release approval, then still `ask` | Good; heuristic for unknown deploy scripts (add `guards.extra_deploy_commands`) |
| Prompt injection via repository content | Agents treat content as untrusted; guards do not depend on model compliance | Partial (inherent to LLMs) |
| Data exfiltration | `scp`, `nc`, `curl` uploads `ask`; no MCP servers shipped | Partial; use the sandbox network allowlist |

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

## Auto-allow (`auto_allow`, default on)

In a project with an AI-EOS workspace, the guards **approve tool calls themselves** when they have no objection, so the
workflow runs without permission prompts. Only these still stop for you:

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

Set `"auto_allow": false` in `engineering/ai-eos.config.json` to get your normal permission prompts back. Without a
workspace (`engineering/.ai-eos/`), the guards never auto-allow. `aieos guard explain <command>` and
`aieos guard explain --write <path>` show exactly what the guards decide and why (`--agent`, `--task` simulate an agent).

## Auto mode

AI-EOS is built for Claude Code's auto mode (`claude --permission-mode auto`, or `permissions.defaultMode: "auto"` in
`~/.claude/settings.json`; project settings cannot set it). How the pieces combine, from the Claude Code docs:

- A guard `allow` skips the permission prompt, so in-plan work does not wait for you. Whether Claude Code's
  classifier still looks at such a call is not stated in its documentation; the live scenario P (no pre-approved
  tools) completed with zero denials.
- A guard `ask` is shown to **you** in every mode that can prompt (auto mode included; the classifier never answers
  it). `dontAsk` and headless `-p` runs turn it into a denial. With the defaults those are exactly the prompts listed
  above.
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

What a `/ai-eos:go` run **without** an approved autopilot envelope still stops for, with the default config: a deletion the plan does not list,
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
   file names from fragments, or running a script that does the writing) can evade shell analysis. The OS sandbox and
   permission rules are the boundary; human review of prompts is the backstop. With `auto_allow` on, fewer calls reach
   a human, so a script run by an agent (`node tools/x.js`, `bash setup.sh`) is trusted like any other in-plan command.
2. Approval records are protected but not cryptographically signed; a deliberately adversarial process with file
   access could forge one. Signing is not scheduled yet.
3. Grep over a directory can surface contents of secret files that are not git-ignored. Keep `.env` in `.gitignore`.
4. Human-only actions (approvals, reopen, unblock, risk acceptance) exist only as developer-typed `/ai-eos:` commands
   recorded by a hook. They are not available through the CLI at all, and nested `claude` sessions that would type
   them are denied.
5. Native Windows has no sandbox. Git Bash does not provide one.
6. In headless runs with `--permission-prompts none`, every `ask` becomes a denial (safe by design).
7. Live agent sessions were exercised on Windows and Linux; the self-test suites run on Windows, Linux and macOS in CI.
8. Requires Claude Code 2.1.314+; older versions lack fields the guards rely on.

## Reporting a vulnerability

Report privately to the maintainers (see `plugin.json` author). Do not open a public issue with exploit details.
