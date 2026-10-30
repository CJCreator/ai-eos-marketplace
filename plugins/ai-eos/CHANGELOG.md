# Changelog

All notable changes to the AI-EOS plugin. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/). Bump `version` in **both**
`plugins/ai-eos/.claude-plugin/plugin.json` and the marketplace entry. Installed copies update only when it changes.

## [1.0.0] - 2026-10-30

### Added
- Six developer commands: `/ai-eos:analyze`, `/ai-eos:plan` (`approve`, `status`), `/ai-eos:run`, `/ai-eos:verify`,
  `/ai-eos:review`, `/ai-eos:release` (`approve`, `deploy`, `verify-deploy`), all human-initiated.
- Nine specialized agents: requirement-analyst, repository-analyst, architecture-analyst, frontend-engineer,
  backend-engineer, qa-engineer, security-engineer, code-reviewer, release-engineer.
- Twelve procedure skills covering requirement intelligence through release management.
- `aieos` deterministic engine (zero dependencies): workflow state machine, plan validation and wave scheduling,
  locks with agent binding, evidence-producing check runner, recovery engine (≤3 attempts, unchanged-retry refusal),
  completion and release gates, traceability, secret scanning, checkpoints.
- Hooks: SessionStart, UserPromptExpansion (human-only approvals), PreToolUse guards (commands, writes, reads; fail
  closed), PostToolUse (touched files, syntax checks, optional formatting), SubagentStop (report contract),
  Stop (completion validation), PreCompact (checkpoints).
- Schemas: task, agent-report, evidence, workflow-state, approval, config.
- Workspace templates for the eleven `engineering/` artifacts, project settings template (permissions, sandbox,
  marketplace auto-setup), task packet, CLAUDE.md snippet.
- Documentation set and opt-in MCP integration examples.
- MIT license (`LICENSE` in the repository root and in the plugin folder; `license` in the manifests).

### Security
- Human-only actions (plan/release approval, recovery reopen, unblock, risk acceptance) exist only as developer-typed
  `/ai-eos:` commands recorded by a hook; approvals are bound to the SHA-256 of the approved artifact. No CLI path.
- Guards deny secret reads, engine-record tampering, catastrophic commands and unapproved deployments; P2 changes ask.
  Shell commands are parsed with POSIX or PowerShell rules (heredocs, `cd`, wrappers, nested shells); shell write
  targets get the same path policy as tool edits; Windows path aliases are canonicalized. Guards fail closed.
- The engine is auto-approved only for an exact invocation of this installation's CLI; subagents cannot run
  state-changing engine commands.
- Check logs are redacted; secret scan findings never include values.
- Projects reached through an alias (symlink, Windows junction or 8.3 short name; macOS `/var` → `/private/var`) keep
  every protection: in-project paths are compared on real paths when the plain comparison misses.
- Python checks always compile from source (empty per-run `PYTHONPYCACHEPREFIX`), so stale `__pycache__` bytecode
  can never produce a false PASS or FAIL after a same-size edit within one second.
- Hardened after independent plugin-validation, skill and adversarial security reviews (all reported payloads are
  regression tests).
