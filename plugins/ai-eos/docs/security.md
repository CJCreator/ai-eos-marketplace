# Security

## Threat model

| Threat | Control | Strength |
|---|---|---|
| Model fabricates test results | Verdicts only from `aieos check run` (exit code + hashed log); evidence write-protected; PASS cannot be recorded by hand; stale evidence rejected | Strong (deterministic) |
| Model approves its own plan/release | Approval only via `UserPromptExpansion` on a typed command; commands refuse model invocation; approvals bound to content hash; record write-protected | Strong against accidental/naive bypass; see limitations |
| Agents overwrite each other | Disjoint ownership per wave, locks, per-instance claim binding, per-edit ownership check for tool edits **and** resolved shell write targets; every edit (tool or shell) recorded per agent in `touched.json` for the integration audit | Strong for tool edits; shell writes are heuristically checked |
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

## Recommended settings (plugins cannot install these)

Merge `templates/claude-settings.project.json` into the project's `.claude/settings.json`. It includes `PowerShell(...)`
equivalents of the `Bash(...)` rules, because on Windows the PowerShell tool is enabled by default and Bash rules do not
cover it:

- `permissions.deny` for secret reads, engine records, `.git/**`, force pushes, `rm -rf /*`, destructive infra.
- `permissions.ask` for pushes, publishing, infra tools, CI and `.claude/` edits.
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
   permission rules are the boundary; human review of prompts is the backstop.
2. Approval records are protected but not cryptographically signed; a deliberately adversarial process with file
   access could forge one. Signed approvals are planned for 1.1.
3. Grep over a directory can surface contents of secret files that are not git-ignored. Keep `.env` in `.gitignore`.
4. Human-only actions (approvals, reopen, unblock, risk acceptance) exist only as developer-typed `/ai-eos:` commands
   recorded by a hook. They are not available through the CLI at all, and nested `claude` sessions that would type
   them are denied.
5. Native Windows has no sandbox. Git Bash does not provide one.
6. In headless runs with `--permission-prompts none`, every `ask` becomes a denial (safe by design).
7. macOS is not yet verified by the automated suites (Windows and Linux are).
8. Requires Claude Code 2.1.314+; older versions lack fields the guards rely on.

## Reporting a vulnerability

Report privately to the maintainers (see `plugin.json` author). Do not open a public issue with exploit details.
