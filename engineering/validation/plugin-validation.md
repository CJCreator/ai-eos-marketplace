# Plugin validation report

Date: 2026-10-30 · Claude Code 2.1.314 · Windows 11 Pro 22631 (primary), WSL2 Ubuntu (secondary)

## Official validator

| Target | Command | Result | Evidence |
|---|---|---|---|
| Plugin | `claude plugin validate ./plugins/ai-eos --strict --json` | **PASS** (exit 0, `success: true`, 0 errors, 0 warnings) | [evidence/validate-plugin.json](evidence/validate-plugin.json) |
| Marketplace | `claude plugin validate . --strict --json` | **PASS** (exit 0, `success: true`) | [evidence/validate-marketplace.json](evidence/validate-marketplace.json) |

License: MIT (`LICENSE` at the repository root and in `plugins/ai-eos/`, `license: "MIT"` in `plugin.json`, the
marketplace entry and `package.json`). The install test confirms that installed copies include `LICENSE`. The
validator's *directory-submission* profile now reports only `ICON_MISSING`. That notice concerns publication in
Anthropic's public plugin directory, not loading.

## Discovery (AC-002)

`claude --plugin-dir ./plugins/ai-eos plugin details ai-eos` ([evidence/plugin-details.txt](evidence/plugin-details.txt)):

| Component | Count | Names |
|---|---|---|
| Skills | 18 | 6 commands (analyze, plan, run, verify, review, release) + 12 procedures |
| Agents | 9 | requirement-analyst, repository-analyst, architecture-analyst, frontend-engineer, backend-engineer, qa-engineer, security-engineer, code-reviewer, release-engineer |
| Hooks | 7 events | SessionStart, UserPromptExpansion, PreToolUse, PostToolUse, SubagentStop, Stop, PreCompact |
| MCP / LSP | 0 / 0 | intentionally none (opt-in examples only) |

Projected always-on context cost: **~3,450 tokens** per session. Bodies load only when a skill or agent fires.

## Structure tests (`tests/structure/`, 12 tests, all PASS)

- Manifests: name, semver, author; marketplace entry version equals plugin version; relative source resolves; CHANGELOG
  has the current version.
- Agents: nine files; frontmatter name equals file; `model: inherit`; tools limited to a known set; no `Agent` tool; no
  fields that plugin agents ignore; namespaced `skills:` exist; untrusted-content rule; report example validates
  against `agent-report.schema.json`; implementation agents carry the claim instruction; code-reviewer has no write tools.
- Skills: 12 procedures with `user-invocable: false` and all seven required sections; reference links resolve;
  6 commands with `disable-model-invocation: true`, `argument-hint`, `$ARGUMENTS`, and the portable CLI path.
- Templates: eleven engineering artifacts with the spec-required fields; config template validates; settings template keys.
- Schemas: six schemas load with only supported keywords.
- No `TODO:`/`FIXME:`/`TBD` markers in shipped files.
- Docs: ten documents exist; README has every required section; all relative links resolve; documented CLI commands exist.

## Independent review

A `plugin-dev:plugin-validator` agent reviewed the plugin without access to the author's conclusions. It confirmed clean
loading and found two critical guard issues (engine auto-allow hijack, PowerShell tokenization), six warnings and ten
suggestions. All critical issues and warnings were fixed (see [security-validation.md](security-validation.md) and
`engineering/decisions.md` DEC-009), except:

| Item | Status |
|---|---|
| License for directory submission | **Done:** MIT |
| Icon for directory submission | Not added (needed only for the public directory) |
| Exec-form hook commands (avoid shell dependency) | Not adopted; documented Node-on-PATH requirement instead |
| Native Windows sandbox | Not available in Claude Code; documented |
