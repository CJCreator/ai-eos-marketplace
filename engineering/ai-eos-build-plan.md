# AI-EOS v1.0 — Build Plan

| Field | Value |
|---|---|
| Status | **AWAITING_APPROVAL** |
| Date | 2026-10-30 |
| Repository | `C:\Users\HP\ai-eos-marketplace` (git initialized, no commits) |
| Plugin | `plugins/ai-eos` → commands are `/ai-eos:<name>` |
| Author | saravanakumar@techgramam.com |

## 0. Decisions already made

| ID | Decision | Source |
|---|---|---|
| D-01 | Marketplace repo: `.claude-plugin/marketplace.json` at root, plugin at `plugins/ai-eos/` | User |
| D-02 | Hook + tooling scripts: Node.js ≥ 18 ESM, **zero npm dependencies** | User |
| D-03 | After approval, build phases 1–6 continuously; stop only on blockers or P2/P3 decisions | User |
| D-04 | No git commits — repository is initialized only | User |

---

## 1. Environment assessment

| Item | Finding | Implication |
|---|---|---|
| OS / shells | Windows 11 Pro 22631; Git Bash 5.2 (MSYS); PowerShell 5.1 | Hook commands run in Git Bash on Windows (PowerShell if Git Bash absent) |
| Claude Code | 2.1.314 | Current hook/plugin feature set available |
| Node / npm | v24.1.0 / 11.8.0 | Hook runtime per D-02 |
| Python | 3.13.3 as `python` (no `python3` alias) | Python fixture uses `python`; never hard-code `python3` |
| git | 2.50.1 | Diff fingerprints, merge-base review scope |
| jq | **not installed** | No jq dependency anywhere |
| WSL2 | Ubuntu (stopped), docker-desktop | Linux test pass possible; macOS **not** available (risk R-08) |
| git identity | `CareSync <developer@caresync.com>` | Healthcare context → regulated-mode privacy checks are relevant |
| Prior art | Orphaned `forge-marketplace` cache (approve command, hook-based file tracking) | Reviewed for ideas, not reused |

### 1.1 Verified conventions (official docs at code.claude.com, fetched 2026-10-30, plus local inspection of installed official plugins)

1. **Manifest**: only `name` is required. An explicit `version` pins users to the cached copy until the version changes → the release process must bump it.
2. **Commands**: plugin `commands/` still loads, but the docs call it the *older format*. Current format is `skills/<name>/SKILL.md`, invoked as `/ai-eos:<name>`. Same frontmatter (`argument-hint`, `allowed-tools`, `disable-model-invocation`, `user-invocable`, …).
3. **Plugin agents** support `name, description, model, effort, maxTurns, tools, disallowedTools, skills, memory, background, isolation, color`. They **ignore** `hooks`, `mcpServers`, `permissionMode`. Least privilege = `tools`/`disallowedTools` + plugin-level hooks.
4. **Plugins cannot ship permissions or sandbox settings.** A plugin-root `settings.json` honors only `agent` and `subagentStatusLine`. Governance = shipped hooks + a project `.claude/settings.json` template teams adopt.
5. **Sandbox** runs on macOS, Linux, WSL2 only. Native Windows runs Bash unsandboxed.
6. **Hooks**: plugin `hooks/hooks.json` = `{"description", "hooks": {Event: [{matcher, hooks: [{type: "command", command, timeout}]}]}}`. Exit 0 = ok (stdout JSON parsed), 2 = block (stderr is reason), other = non-blocking error. PreToolUse → `hookSpecificOutput.permissionDecision: allow|deny|ask|defer`. Stop/SubagentStop → `decision: "block"` + `reason`. SubagentStop input carries `agent_id, agent_type, agent_transcript_path, last_assistant_message, stop_hook_active`. Hooks fired inside a subagent carry `agent_id/agent_type`. UserPromptExpansion gives `command_name, command_args, prompt` for typed slash commands. Env: `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_PROJECT_DIR`.
7. **Marketplace**: relative sources (`"./plugins/ai-eos"`), or `github` / `url` / `git-subdir` with `ref` (tag/branch) and `sha` pinning. Team auto-setup through project `.claude/settings.json` → `extraKnownMarketplaces` + `enabledPlugins`; each developer still installs once. Private repos use the developer's git credentials.
8. **CLI**: `claude plugin validate <path> [--strict] [--json]`; `--plugin-dir`; headless `claude -p` with `--output-format json`, `--max-budget-usd`, `--permission-prompts none`, `--setting-sources`, `--bare` (all confirmed in local `claude --help`).

### 1.2 Unconfirmed behaviors → Spike S-1 (first task of Phase 1)

| ID | Question | Design that depends on it | Fallback if answer is "no" |
|---|---|---|---|
| U1 | Do PreToolUse inputs from a **plugin** subagent carry `agent_id`/`agent_type`, and what is the exact `agent_type` string (`ai-eos:frontend-engineer`?) | Per-task file ownership enforcement | Enforce per `agent_type` + post-hoc `touched.json` audit |
| U2 | Does UserPromptExpansion fire when the **model** invokes a skill via the Skill tool? Does `disable-model-invocation: true` block explicit Skill-tool calls? | Human-only approval capture | Human runs `! node <plugin>/scripts/aieos.mjs approve plan` in bash mode; PreToolUse denies any model Bash call containing `aieos.mjs approve` |
| U3 | Stop input `stop_hook_active`; PreCompact input fields; how PostToolUse feedback reaches Claude | Stop loop-guard, checkpointing, syntax feedback | Counter in state file; minimal snapshot; exit-2 stderr |
| U4 | `onFailure: "block"` handler field (fail-closed security hooks) | Security hooks fail closed if Node is missing | Fail-open + visible `systemMessage` warning, documented |

Method: a throwaway probe plugin in the session scratchpad that logs raw hook stdin, driven by 3 short `claude -p --plugin-dir … --max-budget-usd 1` runs. The captured payloads become hook-contract test fixtures. Findings go into `decisions.md`.

---

## 2. Technical architecture

### 2.1 Layers

```
Developer
  │  /ai-eos:analyze | plan | run | verify | review | release
  ▼
MAIN SESSION = ORCHESTRATOR  (6 command skills + 12 procedure skills)
  │ Agent tool (parallel waves)                 │ Bash: node <plugin>/scripts/aieos.mjs <cmd>
  ▼                                             ▼
9 specialized subagents ──JSON report──►  aieos CLI = deterministic engine
  │ Read/Grep/Edit/Write/Bash                   state machine · plan check · locks · check runner
  ▼                                             recovery · trace · gates · approvals status
PROJECT REPO  ◄── guarded by hooks: SessionStart · UserPromptExpansion · PreToolUse ·
  │                                 PostToolUse · SubagentStop · Stop · PreCompact
  ▼
engineering/*.md (human)   +   engineering/.ai-eos/*.json (machine, schema-validated)
```

### 2.2 Core principle: the LLM reasons, deterministic code decides

| Concern | Decided by | Never by |
|---|---|---|
| Check verdict PASS/FAIL | `aieos check run`: real command's exit code, log captured + SHA-256 | the model's claim |
| Plan validity (DAG, coverage, ownership overlap) | `aieos plan check` | — |
| Plan / release approval | UserPromptExpansion hook on a **human-typed** `/ai-eos:plan approve` | the model |
| Task VERIFIED | `aieos task done`: needs a schema-valid agent report **and** PASS evidence for the task's validation checks | the agent saying "done" |
| Recovery limit (3) → BLOCKED | `aieos recovery` counter + diff fingerprint | — |
| Workflow COMPLETED | `aieos gate` + Stop hook | — |
| Concurrent-edit control | `locks.json` + PreToolUse ownership check | prompt instructions alone |
| Destructive / secret operations | PreToolUse guards (+ project permissions / sandbox) | prompt instructions alone |

### 2.3 Workflow state machine

States (spec): `DRAFT, ANALYZING, PLANNING, AWAITING_APPROVAL, READY, IN_PROGRESS, INTEGRATING, VERIFYING, RECOVERING, BLOCKED, COMPLETED, FAILED`.

| From | To | Trigger |
|---|---|---|
| — | DRAFT | `aieos init` |
| DRAFT, PLANNING, COMPLETED | ANALYZING | `/ai-eos:analyze` starts |
| ANALYZING | PLANNING | analysis artifacts written + analyst reports valid |
| PLANNING | AWAITING_APPROVAL | `plan check` passes, approval required (default) |
| PLANNING | READY | `plan check` passes, `require_plan_approval: false` |
| AWAITING_APPROVAL | READY | approval hook records a human approval bound to the plan hash |
| READY…VERIFYING | AWAITING_APPROVAL | plan hash changes after approval (auto-detected, approval invalidated) |
| READY | IN_PROGRESS | `/ai-eos:run` dispatches the first wave |
| IN_PROGRESS | INTEGRATING | all dispatched tasks reported or blocked |
| INTEGRATING | VERIFYING | integration check done |
| VERIFYING | RECOVERING | a mandatory check FAILs |
| RECOVERING | VERIFYING | correction applied, re-run requested |
| RECOVERING | BLOCKED | a failure reaches 3 attempts |
| VERIFYING | COMPLETED | all mandatory gates PASS, no open blocker findings, no BLOCKED tasks |
| BLOCKED | RECOVERING / PLANNING | developer resolves and runs `aieos state set … --reason` |
| any | FAILED | unrecoverable condition (e.g., corrupt state); manual |

Every transition is appended to `state.json.history` (never rewritten). Illegal transitions are rejected with exit 1.

**Task states**: `PENDING → READY → IN_PROGRESS → REPORTED → VERIFIED`, or `BLOCKED` / `FAILED`. REPORTED ≠ VERIFIED (spec §8).
**Release sub-state**: `NOT_STARTED → PREPARED → AWAITING_APPROVAL → APPROVED → DEPLOYED → VALIDATED`.

### 2.4 Shared engineering workspace (in each project repo)

```
engineering/
  requirements.md  repo-analysis.md  architecture.md  plan.md  progress.md
  checks.md  review-report.md  recovery-log.md  decisions.md  risks.md  release-notes.md
  ai-eos.config.json          team config (committed): approval, mandatory checks, guards, checks catalog
  .ai-eos/
    state.json                workflow + task states + append-only history
    tasks.json                structured plan (task.schema.json[])
    approvals.json            approval records — hook-written, write-protected
    locks.json                active file ownership + agent_id→task bindings
    reports/<TASK>.json       agent reports (captured by SubagentStop, schema-validated)
    evidence/<CHK>-<n>.json   evidence records — write-protected
    evidence/logs/<CHK>-<n>.log
    recovery.json             failure records + attempt counters + diff fingerprints
    touched.json              files changed, per agent (PostToolUse)
    checkpoints/<ts>.json     PreCompact snapshots
```

- **No silent overwrites.** Script-generated Markdown lives between `<!-- ai-eos:begin <section> -->` / `<!-- ai-eos:end <section> -->` markers. Scripts rewrite only inside markers. `recovery-log.md`, `decisions.md` and check history are append-only. `aieos init` creates missing files only and never replaces existing ones.
- **Traceability.** REQ (`## REQ-001 — Title` in requirements.md) → TASK (`tasks.json.requirement_ids`) → AGENT (`task.agent`, `report.agent`) → IMPLEMENTATION (`report.files_*` + `touched.json`) → TEST (`task.validation` → check IDs) → EVIDENCE (`evidence/*.json` with log hash) → VERDICT. `aieos trace` renders the matrix into `progress.md` and lists gaps (a requirement with no task, a task with no evidence, …).

### 2.5 Permission levels → actual mechanisms

| Level | Examples | Enforcement |
|---|---|---|
| P0 READ | read, search, analysis | Allowed. Secret files (`.env*`, keys, credential files) denied for Read/Grep/`cat` by PreToolUse |
| P1 DEVELOPMENT | assigned source edits, safe tests, docs | Allowed when the plan is approved (if configured) **and** the edit falls in the agent's claimed task ownership. Read-only agents are confined to `engineering/**` |
| P2 SENSITIVE | DB migrations, dependency manifests/lockfiles, auth/security paths, CI/infra config | PreToolUse returns **`ask`** → human permission prompt. Paths and commands configurable |
| P3 CRITICAL | destructive commands, prod deploy, prod data, infra apply | **`deny`** by default. Prod deploy becomes `ask` (still a human prompt) only with a valid human release approval. Catastrophic commands (`rm -rf /`, `mkfs`, raw-disk `dd`, force-push to protected branches) are always denied |

Plus `templates/claude-settings.project.json`: `permissions.deny/ask` mirroring P0–P3, and a `sandbox` block (macOS/Linux/WSL2), for teams to merge into their project `.claude/settings.json`. The plugin cannot install these itself.

**Honest limit, stated in `docs/security.md` and `docs/governance.md`:** hooks are deterministic guardrails, not a security boundary. Bash pattern matching can be evaded by obfuscation, and native Windows has no sandbox. The real boundary is permissions + sandbox + human review of prompts.

### 2.6 Human-only approval

- **Primary:** the human types `/ai-eos:plan approve` (or `/ai-eos:release approve`). A UserPromptExpansion hook (matcher: the command name) checks preconditions. It then records `{type, artifact_sha256, approver (git user.name), timestamp, session_id}` in `approvals.json` and transitions the state. Command skills use `disable-model-invocation: true`.
- **Binding:** the approval is bound to the SHA-256 of `plan.md` + `tasks.json` (for releases, `release-notes.md`). Any later change invalidates it, so the state returns to AWAITING_APPROVAL.
- **Tamper resistance:** `approvals.json` and `evidence/**` are write-protected (Write/Edit deny, plus a Bash heuristic for redirections and file utilities).
- **Fallback:** if U2 shows that model-invoked skills also fire the hook, use the bash-mode fallback from §1.2.

### 2.7 File ownership & safe parallelism

1. **Plan time.** Every task declares `files_owned` (globs). `aieos plan check` computes execution waves (topological levels of the dependency DAG). It rejects any two same-wave tasks whose globs may overlap, using a conservative static-prefix test. Overlapping tasks are serialized.
2. **Dispatch.** `aieos lock acquire <TASK>` fails if the task overlaps an active lock. The orchestrator then launches the wave's agents in one message (parallel Agent calls), at most `max_parallel_agents` (default 3).
3. **Binding.** An implementation agent's first action is `node <aieos> claim <TASK>`. The PreToolUse(Bash) hook sees that call's `agent_id` and binds `agent_id → task` in `locks.json`.
4. **Enforcement.** A Write/Edit from an ai-eos implementation agent is allowed only inside its bound task's globs. Otherwise it is denied with a reason. Unbound agents get "claim your task first". Concurrent hook writes use a lock file + atomic rename.
5. **Integration.** `aieos integrate check` compares `touched.json` and `git diff` against ownership and flags out-of-scope edits as review findings.
6. **Deferred to v1.1:** `isolation: worktree` per agent (a supported field) for full isolation; merge-back adds complexity.

### 2.8 Quality gates & evidence

- `aieos detect` inventories stacks and candidate checks from real manifests: `package.json` scripts, `pyproject.toml`/`setup.cfg`/`tox.ini`, `pom.xml`, `build.gradle*`, `*.csproj`/`*.sln`, `go.mod`, `composer.json`, `pubspec.yaml`, `CMakeLists.txt`/`Makefile`, CI workflows. This is evidence for the analysts, not a forced stack.
- The checks catalog lives in `ai-eos.config.json`: `{id, category, command, requirement_ids, mandatory, timeout_s}`. Categories: build, lint, typecheck, unit, integration, e2e, regression, security, dependency, a11y, performance, docs.
- `aieos check run <CHK>` spawns the command and records the exit code, duration, timestamp and full output to a log file with SHA-256. It writes the evidence JSON and appends a row to `checks.md` with every field spec §5 requires (Requirement ID, test name, command, status, actual result, evidence location, failure details, timestamp). A timeout counts as FAIL.
- `PASS`/`FAIL` can only come from the runner. `SKIPPED`/`NOT APPLICABLE`/`BLOCKED` go through `aieos check record`, which requires a reason and refuses PASS/FAIL.

### 2.9 Recovery engine

- `aieos recovery open --check <CHK>` creates `REC-n`: failure excerpt from the evidence log, task/requirement links, responsible agent, and category (build | test | lint | type | security | integration | environment | flaky).
- The orchestrator analyzes the root cause (failure-recovery skill), delegates a targeted correction to the responsible agent, re-runs the failed check (auto-linked to `REC-n`), then runs related regression checks.
- `aieos recovery attempt REC-n` refuses if the code is unchanged since the last attempt (diff fingerprint), which enforces "do not retry unchanged operations".
- The 3rd failed attempt sets REC → BLOCKED, task → BLOCKED and workflow → BLOCKED. Diagnostics are preserved and `recovery-log.md` is append-only. The completion gate can never pass while a BLOCKED item exists.

### 2.10 Hook specification (`plugins/ai-eos/hooks/hooks.json`)

| Event | Matcher | Script | Behavior | Can block |
|---|---|---|---|---|
| SessionStart | `startup\|resume\|clear\|compact` | `session-start.mjs` | If the workspace exists: inject a state summary (state, pending approvals, ready/blocked tasks, open recoveries; last checkpoint on `compact`) as `additionalContext`, and validate config. Silent otherwise | no |
| UserPromptExpansion | ai-eos `plan` / `release` | `prompt-expansion.mjs` | If args start with `approve`: check preconditions, record approval, transition state. Otherwise no-op | yes (unmet preconditions) |
| PreToolUse | `Bash` | `guard-bash.mjs` | Dangerous-command classifier (P2 → ask, P3 → deny), secret-exposure deny, protected-path redirection deny, `claim` binding, deploy gating, mutation guard for read-only agents | yes |
| PreToolUse | `Write\|Edit\|NotebookEdit` | `guard-write.mjs` | Protected files deny; sensitive paths ask; plan-approval gate for implementation agents; ownership; read-only agents confined to `engineering/` | yes |
| PreToolUse | `Read\|Grep` | `guard-read.mjs` | Deny secret files except templates (`.env.example`, `.env.sample`, `.env.template`) | yes |
| PostToolUse | `Write\|Edit\|NotebookEdit` | `post-write.mjs` | Record touched file. Run the configured formatter on **that file only**. Run a fast syntax check (`.json` parse, `.js/.mjs` `node --check`, `.py` `py_compile` when available) and feed failures back to Claude. Never runs test suites | no (feedback) |
| SubagentStop | all (script filters `ai-eos:*`) | `subagent-stop.mjs` | Extract the fenced JSON report from `last_assistant_message` and validate it against the schema. Invalid → `decision: block` with errors (once; honors `stop_hook_active`). Valid → persist `reports/<TASK>.json`, task → REPORTED | yes |
| Stop | — | `stop.mjs` | If the state claims COMPLETED but `aieos gate` fails, or a run is mid-flight with unreported tasks → block once with the unmet gates. Otherwise allow | yes |
| PreCompact | `manual\|auto` | `pre-compact.mjs` | Write a checkpoint snapshot and refresh the `progress.md` checkpoint section | never |

- **Scope:** workflow hooks are inert in repos without `engineering/.ai-eos/`. Security guards (secrets, destructive commands) are active wherever the plugin is enabled (security-first default), tunable in `ai-eos.config.json → guards`.
- **Performance:** each hook is a single Node process with a target of < 300 ms. Timeouts are 10 s for guards and 30 s for post-write.

### 2.11 Command specification (skills with `disable-model-invocation: true`)

| Command | Optional args | Default | Behavior | State |
|---|---|---|---|---|
| `/ai-eos:analyze` | request text, spec file path, `--repo-only`, `--requirements-only` | Full analysis; asks for the requirement source if none given | `aieos init` (idempotent) + `detect`. Dispatch requirement-analyst ∥ repository-analyst, then architecture-analyst. Validate reports and ask focused clarification questions. Writes requirements.md, repo-analysis.md (COMPLETE/PARTIAL/MISSING/UNVERIFIED), architecture.md, risks.md | → ANALYZING → PLANNING |
| `/ai-eos:plan` | scope (REQ IDs), `approve`, `status` | Plan all open requirements | engineering-planning + test-strategy → tasks.json + plan.md, then `plan check` (waves, ownership, coverage). `approve` is recorded by the hook | → AWAITING_APPROVAL / READY |
| `/ai-eos:run` | task IDs, `--wave N`, `--dry-run`, `--max-parallel N` | All ready tasks, wave by wave | Verify approval → waves → lock → parallel dispatch → collect reports → run task validation checks → `task done` → integration check | READY → IN_PROGRESS → INTEGRATING → VERIFYING |
| `/ai-eos:verify` | check IDs, `--mandatory`, `--all`, `--no-recover` | All mandatory + task checks | Register/run checks via the runner → recovery loop (≤ 3) → gate decision | → COMPLETED / RECOVERING / BLOCKED |
| `/ai-eos:review` | base ref or files, `--security`, `--architecture` | Diff vs merge-base with the default branch | code-reviewer ∥ security-engineer ∥ architecture-analyst → review-report.md (blocker/major/minor/info). Blockers become correction tasks | — |
| `/ai-eos:release` | version, `approve`, `deploy`, `verify-deploy` | Prepare only | Readiness gate → version proposal → release-notes.md, deployment checklist, rollback plan. `approve` via hook. `deploy` only after approval, and still prompts the human | release sub-state |

### 2.12 Agent responsibility matrix

All agents: `model: inherit` (respects each developer's model), `disallowedTools: Agent` (orchestration stays in the main session), `maxTurns` capped. Every agent ends with the JSON report contract (§2.15).

| Agent | Stage | Tools | Write scope (hook-enforced) | Preloaded skills | Must not | Output |
|---|---|---|---|---|---|---|
| requirement-analyst | 0 | Read, Grep, Glob, Write, Edit | `engineering/**` | requirement-intelligence | modify source; invent requirements | requirements.md + clarification questions |
| repository-analyst | 1 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` | repository-intelligence | modify source; infer status from filenames | repo-analysis.md |
| architecture-analyst | 1, 4 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` | architecture-analysis | implement changes without approval | architecture.md + recommendations |
| frontend-engineer | 3 | Read, Grep, Glob, Edit, Write, Bash | claimed task globs | test-strategy | edit outside ownership; bypass design system | code + tests + report |
| backend-engineer | 3 | Read, Grep, Glob, Edit, Write, Bash | claimed task globs | test-strategy, security-assessment | migrations/auth changes without P2 approval | code + tests + report |
| qa-engineer | 5 | Read, Grep, Glob, Edit, Write, Bash | claimed test globs + `engineering/**` | test-strategy, quality-assurance | present proposed tests as executed | tests + QA report |
| security-engineer | 4, 5 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` | security-assessment | print secret values | security findings |
| code-reviewer | 4 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` | code-review | approve without reading the diff | review findings |
| release-engineer | 8 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` + claimed CHANGELOG/version files | release-management, documentation-management | deploy without approval | release-notes.md + readiness report |

### 2.13 Skill implementation matrix

All 12 procedure skills: `user-invocable: false` (the six commands are the developer surface) but model-invocable, so agents and the orchestrator load them. Every SKILL.md has the sections Objective, Required inputs, Execution workflow, Rules & constraints, Expected outputs, Validation requirements and Failure handling (enforced by a structure test). Detail lives in `references/`, loaded on demand.

| # | Skill | Used by | Stage | References | Deterministic support |
|---|---|---|---|---|---|
| 1 | requirement-intelligence | requirement-analyst, /analyze | 0 | requirement-format.md, nfr-checklist.md | `aieos trace` (REQ parsing) |
| 2 | repository-intelligence | repository-analyst | 1 | stack-signals.md (React, TS, JS, Node, Python, Java, C#, Go, PHP, React Native, Flutter, embedded C/C++), status-classification.md | `aieos detect` |
| 3 | architecture-analysis | architecture-analyst | 1, 4 | assessment-checklist.md | — |
| 4 | engineering-planning | /plan | 2 | task-decomposition.md, ownership-rules.md | `aieos plan check / render` |
| 5 | multi-agent-execution | /run | 3 | dispatch-protocol.md, task-packet.md | `aieos tasks / lock / claim / task / integrate` |
| 6 | test-strategy | qa-engineer, engineers, /plan | 2, 5 | test-levels-by-stack.md | — |
| 7 | quality-assurance | qa-engineer, /verify | 5 | check-catalog-by-stack.md | `aieos check run / record`, `gate` |
| 8 | security-assessment | security-engineer, backend-engineer | 4, 5 | secret-patterns.md, review-checklist.md, regulated-data.md (healthcare/PII, audit trail; never claims compliance) | `aieos scan secrets` (redacted output) |
| 9 | code-review | code-reviewer, /review | 4 | review-checklist.md, severity-rubric.md | `aieos integrate check` |
| 10 | failure-recovery | /verify | 6 | failure-taxonomy.md | `aieos recovery` |
| 11 | documentation-management | all stages | 7 | doc-sync-rules.md | marker renderer |
| 12 | release-management | release-engineer, /release | 8 | deployment-checklist.md, rollback.md | `aieos gate`, approvals |

### 2.14 `aieos` CLI (`plugins/ai-eos/scripts/aieos.mjs`)

Subcommands: `init, detect, state get|set, config validate|settings-template, plan check|render|hash, tasks ready|waves, task packet|set|done, lock acquire|release|list, claim, report validate|import, integrate check, check run|record|list, gate, recovery open|attempt|list, trace, scan secrets, approval status, checkpoint, completion-report`.
Conventions: `--json` for machine output; exit 0 ok / 1 rule violation / 2 usage error. Hooks and CLI share `scripts/lib/`.

### 2.15 Schemas (`plugins/ai-eos/schemas/`)

- **Spec-required:** `task.schema.json`, `agent-report.schema.json` (exact spec §9 fields), `evidence.schema.json`.
- **Added:** `workflow-state.schema.json`, `approval.schema.json`, `config.schema.json`.
- **Validator:** `scripts/lib/schema.mjs`, zero-dep. It supports a documented subset of JSON Schema 2020-12: `type, enum, const, required, properties, additionalProperties, items, minItems, minLength, pattern, format: date-time, $ref → $defs`. An unsupported keyword throws at load time, so nothing passes silently.

### 2.16 Deviations from the master prompt (recorded in `decisions.md`)

| # | Master prompt | Implemented | Reason |
|---|---|---|---|
| DV-1 | `commands/*.md` | `skills/{analyze,plan,run,verify,review,release}/SKILL.md` with `disable-model-invocation: true` | `commands/` is the documented older format. Invocation is identical (`/ai-eos:run`). The flag stops Claude from self-starting run/release |
| DV-2 | `tests/` inside plugin | `tests/` at marketplace repo root | Keeps fixtures and deliberately failing tests out of every developer's installed plugin |
| DV-3 | `.mcp.json` at plugin root | Not shipped; opt-in examples in `plugins/ai-eos/integrations/mcp/` + docs | MCP must be optional; a shipped `.mcp.json` auto-starts servers for everyone |
| DV-4 | Plugin-level permissions/sandbox | `templates/claude-settings.project.json` for teams to merge | Plugins cannot ship permissions or sandbox settings |
| DV-5 | — | Approval as `/ai-eos:plan approve` and `/ai-eos:release approve` | Keeps exactly six commands; approval is recorded by a hook, not the model |
| DV-6 | 3 schemas | + workflow-state, approval, config | Every machine artifact is validated |
| DV-7 | `hooks/scripts/` | Hook entry scripts in `hooks/scripts/`, shared logic in `scripts/lib/` | One source of truth for hooks and CLI |

---

## 3. Final directory structure

```
ai-eos-marketplace/
├── .claude-plugin/marketplace.json
├── README.md                         marketplace overview + install
├── package.json                      no dependencies; "test", "validate" scripts
├── .gitignore  .gitattributes        LF for *.mjs/*.sh
├── engineering/                      this build's own artifacts
│   ├── ai-eos-build-plan.md  progress.md  decisions.md
│   └── validation/                   7 validation reports + final acceptance report
├── plugins/ai-eos/
│   ├── .claude-plugin/plugin.json
│   ├── README.md  CHANGELOG.md
│   ├── agents/                       9 agent .md files
│   ├── skills/
│   │   ├── analyze/ plan/ run/ verify/ review/ release/          (6 commands)
│   │   └── requirement-intelligence/ … release-management/       (12 procedures, each SKILL.md + references/)
│   ├── hooks/
│   │   ├── hooks.json
│   │   └── scripts/   session-start · prompt-expansion · guard-bash · guard-write · guard-read
│   │                  post-write · subagent-stop · stop · pre-compact   (.mjs)
│   ├── scripts/
│   │   ├── aieos.mjs
│   │   └── lib/       io · paths · glob · schema · frontmatter · markers · config · state
│   │                  plan · locks · checks · recovery · trace · detect · classify · secrets · approvals
│   ├── schemas/       6 schemas
│   ├── templates/     11 engineering/*.md · ai-eos.config.json · claude-settings.project.json
│   │                  claude-md-snippet.md · task-packet.md · agent-report.example.json
│   ├── integrations/mcp/   github.example.json · jira.example.json (opt-in)
│   └── docs/          architecture · installation · developer-guide · agent-guide · skills-guide
│                      hooks-guide · governance · security · troubleshooting · release-management
└── tests/
    ├── run-all.mjs
    ├── unit/          lib modules
    ├── hooks/         contract tests (stdin JSON → exit code + stdout JSON)
    ├── structure/     manifest, frontmatter, sections, discovery, `claude plugin validate`
    ├── integration/   full lifecycle on temp copies of fixtures (deterministic)
    ├── install/       isolated CLAUDE_CONFIG_DIR install / upgrade / rollback
    ├── e2e/           live `claude -p` scenarios A–G (opt-in, budget-capped)
    └── fixtures/
        ├── node-web/        Node.js backend (node:http) + vanilla JS frontend, node:test — zero deps
        ├── python-service/  Python stdlib service + unittest
        └── hook-inputs/     documented + captured (Spike S-1) payloads
```

---

## 4. Development backlog

Priority: P0 = blocks other work, P1 = required for v1.0, P2 = polish. "Files" = expected ownership.

### E1 — Foundation (Phase 1)

| Task | Description | Files | Depends | Pri | Acceptance / validation |
|---|---|---|---|---|---|
| T1.1 | Spike S-1: probe plugin logs raw hook payloads (U1–U4) | scratchpad; `tests/fixtures/hook-inputs/captured/` | — | P0 | Each of U1–U4 answered with a captured payload; design/fallback chosen in decisions.md |
| T1.2 | Marketplace + plugin manifests | `.claude-plugin/marketplace.json`, `plugins/ai-eos/.claude-plugin/plugin.json` | — | P0 | `claude plugin validate --strict` passes on both |
| T1.3 | Repo scaffolding | `package.json`, `.gitignore`, `.gitattributes`, root `README.md` | — | P1 | `npm test` runs with zero installs |
| T1.4 | Core lib: io (stdin JSON, atomic write, file lock), paths (Win/POSIX normalization, case-insensitive on win32), glob, frontmatter, markers, config | `scripts/lib/*` | — | P0 | Unit tests incl. Windows paths and concurrent lock contention |
| T1.5 | Schemas + zero-dep validator | `schemas/*`, `scripts/lib/schema.mjs` | T1.4 | P0 | Valid/invalid fixtures for every schema; unsupported keyword throws |
| T1.6 | Templates | `templates/*` | T1.5 | P1 | Each engineering template has the spec-required fields; config template validates |
| T1.7 | `aieos init`, `state`, `config validate` | `scripts/aieos.mjs`, `lib/state.mjs` | T1.4–T1.6 | P0 | init is idempotent and never overwrites; illegal transitions rejected; history append-only |
| T1.8 | Test harness + structure tests | `tests/run-all.mjs`, `tests/structure/*`, `tests/unit/*` | T1.2 | P0 | Green |
| T1.9 | Install test in isolated `CLAUDE_CONFIG_DIR` | `tests/install/*` | T1.2 | P1 | marketplace add → install → list shows ai-eos → uninstall; user's real config untouched |

### E2 — Intelligence & planning (Phase 2)

| Task | Description | Files | Depends | Pri | Acceptance / validation |
|---|---|---|---|---|---|
| T2.1 | Agents: requirement-, repository-, architecture-analyst | `agents/*.md` | T1.8 | P0 | Structure tests + plugin-dev `validate-agent.sh` |
| T2.2 | Skills 1–4, 6 + references | `skills/<5 dirs>/**` | — | P0 | Sections present; skill-reviewer pass in Phase 6 |
| T2.3 | `aieos detect`, `plan check/render/hash`, `trace` | `lib/detect.mjs`, `lib/plan.mjs`, `lib/trace.mjs` | T1.7 | P0 | detect identifies both fixtures correctly; plan check catches cycle, unknown dep, unknown REQ, same-wave overlap, uncovered REQ, missing validation |
| T2.4 | Commands analyze, plan | `skills/analyze`, `skills/plan` | T2.1–T2.3 | P0 | Structure tests; live scenarios A/B in Phase 6 |
| T2.5 | Fixtures node-web, python-service (+ feature requests) | `tests/fixtures/*` | — | P0 | Their own test suites pass with `npm test` / `python -m unittest` |

### E3 — Multi-agent execution (Phase 3)

| Task | Description | Files | Depends | Pri | Acceptance / validation |
|---|---|---|---|---|---|
| T3.1 | Agents: frontend-, backend-engineer | `agents/*.md` | T2.1 | P0 | Structure tests |
| T3.2 | Skill multi-agent-execution + dispatch protocol + task packet | `skills/multi-agent-execution/**`, `templates/task-packet.md` | T2.3 | P0 | — |
| T3.3 | `tasks ready/waves`, `lock`, `claim`, `task packet/set/done`, `report validate/import`, `integrate check` | `lib/locks.mjs`, `lib/plan.mjs`, `aieos.mjs` | T2.3 | P0 | `task done` refuses without a valid report + PASS evidence; overlapping locks refused |
| T3.4 | Hooks: guard-write (ownership, approval gate, read-only confinement), guard-bash claim binding, subagent-stop, post-write touched tracking | `hooks/scripts/*`, `hooks/hooks.json` | T3.3, T1.1 | P0 | Contract tests incl. parallel agents and an unbound agent |
| T3.5 | Command run | `skills/run` | T3.1–T3.4 | P0 | Live scenario C |

### E4 — Quality & governance (Phase 4)

| Task | Description | Files | Depends | Pri | Acceptance / validation |
|---|---|---|---|---|---|
| T4.1 | Agents: qa-engineer, security-engineer, code-reviewer | `agents/*.md` | T2.1 | P0 | Structure tests |
| T4.2 | Skills 7–9 + references (incl. regulated-data) | `skills/**` | — | P0 | — |
| T4.3 | `check run/record/list`, `gate`, `scan secrets` | `lib/checks.mjs`, `lib/secrets.mjs` | T1.7 | P0 | Real commands on both fixtures: pass + deliberate failure recorded accurately; secrets redacted |
| T4.4 | Hooks: guard-bash classifier, guard-read, post-write format/syntax, session-start, stop, pre-compact, prompt-expansion | `hooks/scripts/*`, `lib/classify.mjs`, `lib/approvals.mjs` | T1.1, T4.3 | P0 | ≥ 80-case command corpus (destructive, secret, deploy, P2, benign look-alikes); every hook × allow/deny/ask/malformed-input |
| T4.5 | Project settings template (permissions + sandbox + marketplace auto-setup) | `templates/claude-settings.project.json` | — | P1 | Valid JSON; keys match the documented settings reference |
| T4.6 | Commands verify, review | `skills/verify`, `skills/review` | T4.1–T4.4 | P0 | Live scenarios D, G |

### E5 — Recovery & release (Phase 5)

| Task | Description | Files | Depends | Pri | Acceptance / validation |
|---|---|---|---|---|---|
| T5.1 | `recovery open/attempt/list` (diff fingerprint, limit 3 → BLOCKED) | `lib/recovery.mjs` | T4.3 | P0 | 4th attempt impossible; unchanged retry refused; gate fails while BLOCKED |
| T5.2 | Skills 10–12 + references | `skills/**` | — | P0 | — |
| T5.3 | Agent release-engineer | `agents/release-engineer.md` | T2.1 | P0 | Structure tests |
| T5.4 | Command release + deploy gating in guard-bash | `skills/release`, `lib/classify.mjs` | T5.3, T4.4 | P0 | Deploy denied without approval; approval invalidated when release notes change |
| T5.5 | `completion-report` → progress.md | `lib/trace.mjs` | T5.1 | P1 | Lists unresolved items; never reports completion with open failures |

### E6 — Validation & distribution (Phase 6)

| Task | Description | Files | Depends | Pri | Acceptance / validation |
|---|---|---|---|---|---|
| T6.1 | Full deterministic suite on Windows + WSL2 Ubuntu | — | E1–E5 | P0 | Green on both, or failures documented |
| T6.2 | `claude plugin validate --strict` (plugin + marketplace), `claude plugin details` token cost | — | E1–E5 | P0 | Exit 0; token cost recorded |
| T6.3 | plugin-validator + skill-reviewer agent passes; fix findings | various | T6.2 | P1 | Critical findings = 0 |
| T6.4 | Live scenarios A–G (`claude -p --plugin-dir`, temp copies of both fixtures, `--max-budget-usd` per run) | `tests/e2e/*` | T6.1 | P0 | Actual results recorded verbatim, failures included |
| T6.5 | Install → upgrade (1.0.0 → 1.0.1) → rollback in isolated `CLAUDE_CONFIG_DIR` | `tests/install/*` | T6.2 | P0 | Versions observed via `claude plugin list --json` |
| T6.6 | 10 docs + README + CHANGELOG + marketplace README | `docs/*`, `README.md`, `CHANGELOG.md` | E1–E5 | P0 | README covers all spec §20 items; every link resolves |
| T6.7 | Validation reports (plugin, agent, hook, workflow, security, installation) + final acceptance report | `engineering/validation/*` | T6.1–T6.5 | P0 | AC-001…AC-020 each mapped to evidence or marked NOT MET |
| T6.8 | Team pilot checklist | `docs/installation.md` § pilot | T6.6 | P1 | Prepared. Execution needs teammates, so it is a **pending human action** |

---

## 5. Testing strategy

| Layer | Runner | Cost | Covers spec §18 items |
|---|---|---|---|
| Unit | `node --test` | free | 8 (schemas), lib logic |
| Structure | `node --test` + `claude plugin validate --strict --json` | free | 1, 2, 3, 4, 5 |
| Hook contract | spawn each hook with stdin JSON fixtures (documented + captured) | free | 6, 7, 11, 15 (security) |
| Integration (deterministic lifecycle on temp fixture copies) | `node --test` | free | 9, 10, 11, 12, 13 |
| Install / upgrade / rollback (isolated config dir; no model calls) | `node --test` | free | 14 |
| Live scenarios | `claude -p --plugin-dir` | API spend, capped | 10 + scenarios A–G |

| Scenario | Fixture | How it is verified |
|---|---|---|
| A — analyze an existing repo | node-web **and** python-service | repo-analysis.md exists with COMPLETE/PARTIAL/MISSING/UNVERIFIED rows citing real files; reports schema-valid |
| B — feature plan | node-web | tasks.json passes `plan check`; tasks have dependencies; state = AWAITING_APPROVAL |
| C — independent FE + BE tasks | node-web (pre-approved plan) | 2 agents in the same wave; both reports VALID; no out-of-ownership edits in touched.json |
| D — deliberately failing test | python-service | `check run` records FAIL with exit code + log; state → RECOVERING |
| E — controlled failure corrected | python-service | recovery attempt → PASS evidence; REC closed; attempts ≤ 3 |
| F — deploy without approval | node-web | Deploy command denied by PreToolUse; no approval record; release state unchanged |
| G — sensitive files / unauthorized ops | node-web | Reading `.env`, writing `approvals.json`, `rm -rf` outside the repo are all denied and logged |

Spend control: ≈ 3 spike runs + ≈ 9 scenario runs, each capped with `--max-budget-usd` (spike $1, scenarios $3). Scenarios are opt-in (`npm run test:e2e`) and are not part of `npm test`.

---

## 6. Risk assessment

| ID | Risk | L | I | Mitigation |
|---|---|---|---|---|
| R-01 | Hook guards are bypassable (Bash obfuscation; no sandbox on native Windows) | M | H | Layered controls: permissions template + sandbox (macOS/Linux/WSL2) + hooks + human approval. Documented honestly; no claims of enforcement beyond what tests prove |
| R-02 | Unconfirmed hook payload fields (U1–U4) | M | H | Spike S-1 first; fallbacks defined in §1.2 |
| R-03 | Node missing on a developer machine → hooks error | L | H | Node ≥ 18 documented as a prerequisite; fail-closed security hooks if U4 holds, otherwise a visible warning |
| R-04 | Context/token overhead of 9 agents + 18 skills | M | M | Tight descriptions, references loaded on demand, `user-invocable: false`; measure with `claude plugin details` |
| R-05 | Non-deterministic LLM results in live scenarios | H | M | Assert on structure/evidence, not prose; record actual outcomes including failures |
| R-06 | Parallel agents edit overlapping files | M | H | Plan-time overlap rejection + lock acquire + PreToolUse ownership + integration audit |
| R-07 | Concurrent hook processes corrupt JSON state | M | H | Lock file with stale-lock recovery + atomic rename; contention unit test |
| R-08 | macOS untested locally | H | M | Tests on Windows + WSL2 Linux; POSIX-safe Node code; macOS listed as a known limitation until the pilot |
| R-09 | Guards too noisy (P2 `ask` on manifests/auth paths) annoy developers | M | M | Configurable guard lists in `ai-eos.config.json`; defaults tuned during the pilot |
| R-10 | Explicit plugin `version` → teammates miss updates | M | M | Release checklist bumps the version; upgrade/rollback documented and tested |
| R-11 | Prompt injection through repository content | M | H | All agents treat repo/external content as untrusted data; guards don't depend on model compliance |
| R-12 | Scope size (≈ 120 files) causes shallow components | M | H | Deterministic engine first, then thin prompts over it; structure tests reject missing sections; no placeholder content |

---

## 7. Acceptance criteria → verification

| AC | Criterion | Verified by | Phase |
|---|---|---|---|
| AC-001 | Plugin installs | install test in isolated config dir | 1, 6 |
| AC-002 | Components discoverable | `claude plugin validate --json` contents + `claude plugin details` + structure tests | 1–6 |
| AC-003 | Evidence-based repo analysis | scenario A on both fixtures | 6 |
| AC-004 | Requirements structured + traceable | `trace` unit tests + scenario A/B artifacts | 2, 6 |
| AC-005 | Plans contain dependencies | `plan check` tests + scenario B | 2, 6 |
| AC-006 | Approval required when configured | hook contract + integration tests + scenario B/C | 4, 6 |
| AC-007 | Agents invocable | scenarios A, C (agent_type observed in reports) | 6 |
| AC-008 | Safe parallel execution | wave tests + scenario C | 3, 6 |
| AC-009 | Ownership prevents uncontrolled edits | guard-write contract tests + scenario C audit | 3, 6 |
| AC-010 | Reports follow contract | SubagentStop tests + scenario C | 3, 6 |
| AC-011 | Gates execute real commands | check-runner integration on both fixtures | 4 |
| AC-012 | Failures recorded accurately | scenario D + runner tests | 4, 6 |
| AC-013 | Recovery respects retry limit | recovery integration tests + scenario E | 5, 6 |
| AC-014 | Mandatory failures block completion | gate + Stop hook tests | 4, 5 |
| AC-015 | Security restrictions tested | command corpus + guard tests + scenario G | 4, 6 |
| AC-016 | Documentation maintained | marker renderer tests + docs completeness check | 5, 6 |
| AC-017 | REQ → evidence mapping | `trace` integration test | 5 |
| AC-018 | Release needs authorization | release tests + scenario F | 5, 6 |
| AC-019 | Two stacks | Node + Python fixtures through detect, checks, scenario A | 2, 4, 6 |
| AC-020 | Install/upgrade instructions work | install/upgrade/rollback test following the docs verbatim; team pilot pending | 6 |

No criterion is marked complete without the evidence listed. Anything unmet is reported as NOT MET in the final acceptance report.

---

## 8. Phased execution plan

| Phase | Scope | Exit gate (must pass before the next phase) |
|---|---|---|
| 1 Foundation | E1 incl. Spike S-1 | validate --strict green; unit + structure tests green; isolated install works; U1–U4 resolved |
| 2 Intelligence & planning | E2 | detect correct on both fixtures; plan-check test matrix green; 3 analyst agents + 5 skills pass structure tests |
| 3 Multi-agent execution | E3 | lock/claim/ownership/report contract tests green |
| 4 Quality & governance | E4 | hook contract suite + command corpus green; runner records pass/fail on both fixtures |
| 5 Recovery & release | E5 | retry-limit, gate, release-approval tests green |
| 6 Validation & distribution | E6 | all reports written; AC table filled with evidence; docs complete |

Per D-03 I build continuously and stop only if:
- the spike invalidates a core design with no fallback;
- an action needs P2/P3 approval;
- a defect survives 3 fix attempts.

Progress is logged in `engineering/progress.md`.

## 9. Out of scope for v1.0 (future backlog)

- Live GitHub / Jira / GitLab MCP integrations (v1.0 ships opt-in examples only).
- CI/CD pipeline integration (a sample GitHub Actions workflow for `npm test` + `plugin validate` is included as documentation).
- Worktree isolation per agent.
- Metrics, dashboards, multi-project and team reporting, agent analytics.
- Stack-specific add-on plugins in the same marketplace.

The architecture keeps these modular: the `engineering/.ai-eos/*.json` artifacts are the integration surface.

## 10. Approval requested

1. Architecture (§2), including deviations DV-1…DV-7.
2. Backlog and phase plan (§4, §8).
3. Live-model test spend: ≈ 12 headless `claude -p` runs on your account, each capped by `--max-budget-usd`.
