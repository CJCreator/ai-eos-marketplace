# AI-EOS build decisions

Append-only record of significant decisions made while building AI-EOS v1.0.

## DEC-001: Repository layout and runtime
- Date: 2026-10-30 · Status: accepted (developer decision D-01, D-02)
- Decision: Marketplace repository with `.claude-plugin/marketplace.json` at the root and the plugin at
  `plugins/ai-eos`; all hooks and tooling in Node.js ≥ 18 ESM with zero npm dependencies.
- Consequences: Node becomes a prerequisite; guards fail closed without it. No `npm install` for users.

## DEC-002: No commits, continuous build
- Date: 2026-10-30 · Status: accepted (D-03, D-04)
- Decision: Build phases 1–6 continuously; the repository stays initialized without commits.

## DEC-003: Spike S-1 findings (hook payloads, Claude Code 2.1.314)
- Date: 2026-10-30 · Status: accepted
- Evidence: probe plugin, four headless runs (~$0.34).
- U1: Tool calls inside plugin subagents carry `agent_id` and `agent_type: "<plugin>:<agent>"`; main-session calls do
  not → per-task ownership via `claim` binding is feasible.
- U2: The Skill tool refuses `disable-model-invocation` skills; `UserPromptExpansion` fires only for typed commands
  (`command_name`, `command_args`), never for model Skill calls → human-only approval via hook.
- U3: `Stop`/`SubagentStop` carry `stop_hook_active`; PostToolUse exit 2 feeds stderr back; PreCompact could not be
  triggered headless (handler relies on common fields only).
- U4: `onFailure: "block"` makes a crashing hook block the call; without it the call proceeds → guards fail closed.
- Also: subagents run in the background; plugin agents accept both `ai-eos:<skill>` and bare skill names in `skills:`
  (namespaced form chosen).

## DEC-004: Deviations from the master prompt structure
- Date: 2026-10-30 · Status: accepted (approved with the build plan)
- DV-1 Commands as `skills/<name>/SKILL.md` with `disable-model-invocation: true` (commands/ is the documented older format).
- DV-2 `tests/` at the marketplace root (fixtures and deliberately failing tests are not shipped to developers).
- DV-3 No plugin `.mcp.json`; opt-in examples in `plugins/ai-eos/integrations/mcp/`.
- DV-4 Permissions/sandbox delivered as `templates/claude-settings.project.json` (plugins cannot ship them).
- DV-5 Approvals as `/ai-eos:plan approve` and `/ai-eos:release approve` (keeps six commands).
- DV-6 Additional schemas: workflow-state, approval, config.
- DV-7 Hook entry scripts in `hooks/scripts/`, shared logic in `scripts/lib/`.

## DEC-005: Approvals only through the typed command
- Date: 2026-10-30 · Status: accepted
- Context: The first design also offered `aieos human approve`. Testing showed a quoted Windows path could slip past
  command analysis, and inline scripts (`node -e`) can write files.
- Decision: Removed CLI approvals entirely; approvals come only from the `UserPromptExpansion` hook. Inline-interpreter
  commands that mention engine records are denied. Approval signing deferred to v1.1.
- Consequences: A deliberately adversarial process with filesystem access could still forge `approvals.json`
  (documented limitation).

## DEC-006: Engine fixes forced by tests
- Date: 2026-10-30 · Status: accepted
- `NODE_TEST_CONTEXT` inherited from a parent `node --test` made `npm test` skip all tests and exit 0, a silent false
  PASS. The runner now strips test-runner context variables (`checkEnv`).
- Windows lock files return `EPERM` during concurrent deletion → treated as contention, not an error.
- Shell tokenizer: bash keeps backslashes inside double quotes except before `$ \` " \\`; heredoc bodies skipped;
  `sudo -u <user>` value flags handled (previously `sudo -u root rm -rf /` was missed).
- Ownership overlap uses literal prefixes (sound and tighter than directory prefixes), so `test/api*` and
  `test/render*` can run in parallel.
- Evidence fingerprints ignore build/test artifacts and are taken before a check runs, so a test run cannot make its
  own evidence stale.

## DEC-007: Performance of guards
- Date: 2026-10-30 · Status: accepted
- Agent constants moved to a dependency-free module; approval hashing loaded lazily in `guard-write`.
- Result (Windows): guard-bash 155 ms, guard-write 144 ms (from 306), guard-read 137 ms; bare Node is 75 ms.

## DEC-008: Distribution mechanics verified
- Date: 2026-10-30 · Status: accepted
- Git-based marketplace verified over smart HTTP in an isolated `CLAUDE_CONFIG_DIR`: install, upgrade on version bump
  (`marketplace update` + `plugin update`), rollback by reverting the default branch (downgrades), tag pinning (`#vX`).
- Removing a marketplace uninstalls its plugins; re-pinning is remove → add `#vX` → install. Documented.
- `file://` URLs are not accepted as marketplace sources; URLs without `.git` are treated as marketplace.json downloads.

## DEC-009: Independent reviews and the hardening they forced
- Date: 2026-10-30 · Status: accepted
- Context: Three independent reviews ran with the code only (not the author's conclusions): plugin-validator,
  skill-reviewer, and an adversarial security review that executed payloads through the real hook scripts.
- Critical findings (both confirmed by two reviewers): (1) the engine auto-allow trusted any command whose words
  mentioned `aieos.mjs`, so `node -e "<anything>" …aieos.mjs help` was auto-approved, and redirects on engine commands
  skipped write checks; (2) PowerShell commands were tokenized with POSIX rules, so `Get-Content .\.env`,
  `Set-Content engineering\checks.md` etc. got no decision. Also verified end to end: a release approval forged with two
  no-opinion shell commands, and `--json human unblock` performing a human-only transition.
- Decisions:
  - Auto-allow only an exact `node <this installation's aieos.mjs>` invocation without flags, env prefixes, wrappers or
    redirects; subagents may run only read-only engine subcommands and `claim`.
  - Removed the `aieos human` CLI. All human-only actions (approve, reopen, unblock, accept-finding) are developer-typed
    slash commands recorded by the UserPromptExpansion hook; nested `claude` sessions referencing `ai-eos:` are denied.
  - Tokenizer rewritten: PowerShell mode, comments, heredoc/here-string bodies captured and evaluated when fed to
    shells/interpreters/DB clients, pipe awareness, `cmd /c`, `wsl`, `su -c`, value-taking wrapper flags, depth limit → ask.
  - Shell write targets are resolved (cd, `..`, `//`, globs, fd redirects) and checked with the same path policy as the
    Write tool for every actor (ownership, engine records, governance files, secrets).
  - Windows path canonicalization (\?\, ADS, 8.3 names via realpath; UNC refused for agents); case-insensitive matching
    on macOS too; Grep globs tested against secret names; secrets.* narrowed to data extensions.
  - Corrupted engine JSON no longer locks every tool call (fails safe: workflow privileges removed, guards still apply).
  - Skills: role scoping (orchestrator-only steps), legal re-plan transitions, verify-after-wave, task-scoped checks,
    NOT APPLICABLE only for categories without registered checks, waivers for non-automatable criteria, reserved
    dispatch ID prefixes, review → verify ordering, explicit deploy confirmation, release-time staleness rules.
- Evidence: 143 adversarial payloads and 19 PowerShell payloads are permanent regression tests
  (`tests/unit/policy-commands.test.mjs`); full deterministic suite green on Windows/Node 24 and Linux/Node 18.
- Consequences / still open (documented in docs/security.md): deliberate obfuscation can still evade command analysis
  (e.g. building paths from fragments); approvals are not cryptographically signed (v1.1); guard latency rose to about
  200–320 ms per call on Windows.

## DEC-010: License
- Date: 2026-10-30 · Status: accepted (repository owner: "use the open source license")
- MIT, copyright "Techgramam Engineering" (the author already named in the manifests).
- `LICENSE` at the repository root and a copy in `plugins/ai-eos/`, because only the plugin folder is installed;
  `license: "MIT"` in `plugin.json`, the marketplace entry and `package.json`. Strict validation still passes; the
  install test checks that installed copies include `LICENSE`.

## DEC-011: Defects found by the first CI run
- Date: 2026-10-30 · Status: accepted
- The first GitHub Actions run (Linux, Windows, macOS × Node 18/22) failed on two real defects that the local Windows
  and WSL runs had not exposed:
  1. **Aliased project roots.** Guards canonicalize the target path (real path), but the project root kept its alias
     form (macOS `/var/folders` → `/private/var/folders`; Windows runner temp `RUNNER~1` short name). In-project files
     looked outside the project: agents were denied, and for the main session engine records such as `approvals.json`
     lost their protection. Fix: `relToRoot` retries the comparison on the real paths of both sides. Regression test:
     hook contract "a project reached through a symlink or junction keeps every protection" (fails before the fix).
  2. **Stale Python bytecode.** Python trusts `__pycache__` when a source keeps its size and whole-second mtime. A
     same-size edit within one second ran the old code. Reproduced as a **false PASS** on broken code. Fix: checks run
     with an empty per-run `PYTHONPYCACHEPREFIX` and `PYTHONDONTWRITEBYTECODE=1`. Regression test: recovery suite
     "checks never run stale Python bytecode…" (fails before the fix).
- Both fixed before the `v1.0.0` tag, so the version stays 1.0.0.
