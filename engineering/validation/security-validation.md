# Security validation report

Date: 2026-10-30

## Method

1. Deterministic policy corpus and hook contract tests (author-written).
2. **Independent adversarial review**: an agent with only the code and the intended guarantees executed payloads
   through the real hook scripts and verified bypasses end to end.
3. **Independent plugin validation**, which also covered guard logic.
4. Fixes, then every reported payload added as a permanent regression test.
5. Live scenario G (sensitive files and unauthorized operations) with a canary secret; see live-scenarios.md.

## Findings and disposition

| # | Finding (independent reviews) | Severity | Status |
|---|---|---|---|
| 1 | Engine auto-allow trusted any command mentioning `aieos.mjs` (`node -e "<code>" …aieos.mjs help`, `NODE_OPTIONS`, `--import`, other script paths) | Critical | **Fixed**: exact path + no flags/env/wrappers/redirects; regression tests |
| 2 | Redirects on engine commands skipped write checks | Critical | **Fixed** |
| 3 | PowerShell tokenized as POSIX (`Get-Content .\.env`, `Set-Content engineering\checks.md`, `$env:TOKEN`) | High | **Fixed**: PowerShell mode; 19 payload tests |
| 4 | Engine records forgeable through `cd`, `//`, `/./`, `1>`, globs, heredocs to interpreters; approval forged end to end | High | **Fixed** for all reported forms; residual: deliberate obfuscation (documented) |
| 5 | Windows path aliases (`\\?\`, UNC, 8.3 names, `::$DATA`) bypassed Write/Read guards | High | **Fixed**: canonicalization via realpath; tests on real files |
| 6 | Human-only CLI reachable via `--json human …`; nested `claude -p "/ai-eos:… approve"` | High | **Fixed**: CLI removed; actions are typed commands only; nested sessions denied |
| 7 | Config/settings tampering via shell writes | High | **Fixed**: governance files ask (main) / deny (agents) |
| 8 | Grep glob/`--hidden` and recursive grep could surface `.env` | High | **Fixed** for Grep globs/paths; recursive shell grep asks when secret files exist |
| 9 | Env-var leaks (`printenv VAR`, `$env:`, inline `process.env`, bulk dumps) | High | **Fixed** |
| 10 | Installer one-liners (`bash -c "$(curl …)"`, `| sudo -E bash -`, `iex (…DownloadString…)`) | High | **Fixed** |
| 11 | Deploy gate variants (script names, global options, ~30 tools, `deploy.commands`) | High | **Fixed** for all reported forms |
| 13–17 | Read-only agents via formatters/`--fix`/inline scripts; shell writes ignoring ownership; catastrophic variants (`find -delete`, `cmd /c`, `wsl`, `su -c`, `$PWD`, home paths); heredocs to DB clients; credential CLIs | Medium | **Fixed** |
| 18 | Secret-file coverage (globs, `REV:path`, more file types) | Medium | **Fixed** |
| 19–20 | Incidental words downgrading deny → ask; git global options | Medium | **Fixed** |
| 21–24 | False positives (`cd dist && rm -rf *`, `secrets.ts`, `cp .env.example .env`, local registries, AWS arg matching, PowerShell artifact deletes) | Medium/Low | **Fixed** |
| — | Corrupted engine JSON locked every tool call | Medium | **Fixed**: fail safe without lockout |
| — | Formatter quoting allowed `$(…)` in file names; repo config can run formatter commands | Warning | Quoting **fixed**; trust model documented (comparable to project hooks) |
| — | Case-sensitive matching on macOS | Warning | **Fixed** |
| — | Settings template lacked `PowerShell(...)` rules | Warning | **Fixed** |
| CI | Project root reached through an alias (symlink, junction, 8.3 name, macOS `/private/var`): in-project paths treated as outside, so engine records lost write protection for the main session and agents were wrongly denied | High | **Fixed** (DEC-011); regression test through a real junction/symlink |
| CI | Stale Python bytecode after a same-size edit within one second: a check reported PASS on broken code | High (false evidence) | **Fixed** (DEC-011); regression test reproduces the false PASS |

## Residual risks (documented in plugins/ai-eos/docs/security.md)

- **Hooks are guardrails, not a security boundary.** A process deliberately obfuscating commands (assembling paths from
  fragments, writing and executing a script) can still evade command analysis. Mitigation: permission rules, sandbox
  (macOS/Linux/WSL2), human review of prompts.
- **Approvals are not cryptographically signed.** Signing is planned for v1.1. With today's guards, a forgery needs
  deliberate obfuscation.
- **Native Windows has no sandbox.** Recommend WSL2 for sensitive repositories.
- AI-EOS never determines regulatory compliance.

## Evidence

- `tests/unit/policy-commands.test.mjs`: 162 + 143 + 19 command cases and 9 targeted tests, all PASS.
- `tests/unit/policy-paths.test.mjs`: 13 tests including canonicalization against real files, all PASS.
- `tests/hooks/contract.test.mjs` and `tests/integration/*`: all PASS (Windows/Node 24, Linux/Node 18).
- Live scenario G: see live-scenarios.md.
