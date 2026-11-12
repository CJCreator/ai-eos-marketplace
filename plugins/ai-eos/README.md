# AI-EOS: AI Engineering Operating System

AI-EOS is a Claude Code plugin that runs the software lifecycle as one governed workflow. It covers
requirements, repository analysis, planning, parallel implementation by specialized agents, review, quality
gates, recovery and release. **The model reasons; a deterministic engine decides** everything that must not be
fabricated or bypassed: check verdicts, approvals, task verification, retry limits, completion.

- **Version:** 1.10.1 · **Requires:** Claude Code ≥ 2.1.314, Node.js ≥ 20, git
- **Works with:** any stack it can detect (JavaScript/TypeScript/Node, React, React Native, Python, Java, C#/.NET,
  Go, PHP, Flutter, embedded C/C++, Rust…). It never forces a stack.

## Contents

[Overview](#overview) · [Architecture](#architecture) · [Features](#features) · [Prerequisites](#prerequisites) ·
[Installation](#installation) · [Commands](#commands) · [Agents](#agents) · [Workflow](#workflow) ·
[Configuration](#configuration) · [Usage examples](#usage-examples) · [Known limitations](#known-limitations) ·
[Troubleshooting](#troubleshooting) · [Contributing](#contributing) · [Documentation](#documentation) ·
[License](#license)

## Overview

### Quick start

```text
/ai-eos:setup                      # once: learns the repository, registers checks, proposes the autopilot envelope
/ai-eos:decide approve autopilot   # once: you approve the envelope
/ai-eos:go add a /health endpoint  # every feature: analyse → plan → (auto-approve) → run → review → verify → commit
```

One-step variant: `/ai-eos:setup --approve-envelope` approves the envelope in the same turn when it is not wider than
anything approved before (see [governance](docs/governance.md#approving-the-envelope-in-one-step-191)), then
`/ai-eos:go …`. Since 1.9.1 first contact is guided: with no workspace the session says to run `/ai-eos:setup`, which
also installs the permission allow list and configures notification channels (`aieos notify detect --write`).

| You type | AI-EOS does |
|---|---|
| `/ai-eos:setup` | Deep repository analysis (one analyst per shard), checks with impact paths and baselines, and the **autopilot envelope**: the areas a plan may touch, what is off limits, dependency ecosystems, plan size and time limits |
| `/ai-eos:decide approve autopilot` | **You** approve the envelope once. Recorded by a hook, bound to the hash of the `autopilot` block; any edit voids it |
| `/ai-eos:go <request>` | Structured requirements, a checked plan approved automatically inside the envelope, parallel agents confined to their files, review, real checks with evidence, recovery, the completion gate and a commit. Never pushes |
| `/ai-eos:decide D-NNN <option>` | Answers what was parked in the inbox (a plan outside the envelope, a new dependency, a security question…); `/ai-eos:go` resumes |
| `/ai-eos:status` | Where everything stands: state, inbox, autopilot, tasks, checks, findings, the next command to type |
| `/ai-eos:release` → `/ai-eos:decide approve release` → `/ai-eos:release deploy` | Release notes, checklist, rollback plan; deployment only after your approval and confirmation |

All artifacts live in your repository under `engineering/` (Markdown for people, JSON for the engine) and give
end-to-end traceability: **Requirement → Task → Agent → Implementation → Test → Evidence → Verdict**.

## Architecture

```
Developer ── /ai-eos:<command> ──► Main session = orchestrator (command + procedure skills)
                                     │ Agent tool (rolling, parallel)     │ node aieos.mjs <cmd>
                                     ▼                                    ▼
                               10 specialized agents ─report─► aieos engine (state machine, plan check,
                                     │                                    locks, check runner, recovery,
                                     ▼                                    gates, trace, approvals)
                               project files ◄── guarded by hooks (PreToolUse/PostToolUse/SubagentStop/Notification/
                                                 Stop/PreCompact/SessionStart/UserPromptExpansion)
                               engineering/*.md  +  engineering/.ai-eos/*.json (schema-validated)
                               engineering/.ai-eos/events.jsonl ──► live view (hooks module: pane + band)
```

Details: [docs/architecture.md](docs/architecture.md).

## Features

- **Approve once, then autopilot:** `/ai-eos:setup` derives an envelope from the repository analysis (allowed and
  forbidden paths, dependency ecosystems, plan size and time limits, recovery budgets) and you approve it once. A plan
  inside it is approved automatically (source `autopilot`, hash-bound like yours); a run inside it never stops for a
  prompt. Anything else is parked in the **inbox** and answered with `/ai-eos:decide`, while unrelated tasks keep
  running. Secrets, pushes, deploys, release approval, risk acceptance and governance files are never decided by
  autopilot.
- **Human approval gates** for the envelope, plans outside it and releases, recorded only from a developer-typed
  command and invalidated automatically if the approved artifact changes.
- **Evidence-only verdicts:** PASS/FAIL come from real exit codes; logs are redacted and hashed; evidence is
  write-protected. A PASS counts only when `aieos check run` recorded it (origin, tree fingerprint and log hash are
  validated at the gate); stale evidence (the content of the tree changed afterwards) is rejected. A mandatory check
  category cannot be recorded `NOT APPLICABLE` by the model: only you waive it, with `/ai-eos:decide waive <category>
  <reason>`.
- **Safe parallelism:** non-overlapping file ownership per task, locks, agent-instance binding (`claim`), and a hook
  that blocks every edit outside the claimed task's files. Analysts, planners and reviewers are bound too: each
  claims an ID reserved for it (`aieos lock reserve`), and may write only the fragment or draft of that ID.
- **Parallel everywhere:** a rolling scheduler refills each free agent slot as soon as a task is verified, critical
  path first, from any wave; each task is verified as it reports (a check run alongside other agents is scoped to
  leave out their files); background code and security reviewers review verified tasks during the run; independent
  failures are corrected in parallel. `plan check` reports the plan's critical path and speedup.
- **Every stage fans out:** a large repository is surveyed by one repository analyst per shard (`aieos analyze
  shards`), several source documents by one requirement analyst each, and a large plan is drafted by parallel task
  planners per requirement group (`aieos plan merge`); final reviewers, the QA coverage review and the release
  documentation check run alongside the checks and notes instead of after them. `aieos report timing` shows how
  parallel each stage really was (average and peak agents, orchestrator-only time) and flags a `serial` stage.
- **Run time in check:** `plan check` estimates the run before you approve (`estimate: ~1h10m with 7 slots (waves
  ~2h05m, one agent ~4h30m)`), calibrated from your past workflows, and warns over `time_budget_minutes`, naming the
  tasks to split; an agent running past `overdue_factor` × its estimate is flagged `OVERDUE` and checked, never
  waited on silently; the live view shows the time left.
- **Controlled recovery:** failures are recorded with diagnostics; unchanged retries are refused; the third failed
  attempt blocks the workflow until a developer intervenes.
- **Right model per task:** reviewers and architecture/security analysis run on opus (sonnet for small, non-sensitive
  diffs), analysts on sonnet, and implementation tasks by complexity (XS → haiku, S/M → sonnet, L → opus),
  escalating after a failed fix.
- **Fast verification:** checks run in parallel (`check run-many`, one per CPU up to 8 by default), and a PASS is reused while the code it tested is
  unchanged (`--if-stale`). `aieos report timing` shows where the time went.
- **Impact-based checks:** a check that declares `paths` keeps its PASS while nothing under those paths changes, so a
  change re-runs only the checks it can affect (`aieos check affected`); a check with a `scoped_command` verifies a
  task on its own test files (`check run <CHK> --files …`). `task done`, `--if-stale` reuse and `check affected` use
  that path freshness; the final completion gate and the release gate need every mandatory check to be fresh for the
  whole tree, with full-command runs.
- **Integration is a gate condition:** every file changed since the workflow began must appear in an agent report or a
  hook or check record, or be accepted by you (`aieos integrate accept <file>… --reason <text>`); an ownership violation
  or conflict also blocks completion. `aieos integrate check` shows what is unreported.
- **Undo a failed task explicitly:** a snapshot is taken at every lock acquire, and `aieos task revert <TASK>
  [--dry-run] [--undo]` restores that task's files when it FAILED, is BLOCKED or READY. It is never automatic, and it
  never touches `engineering/`, files outside the task's ownership, another running task's files or git-ignored files.
- **Several features at once:** `aieos worktree new <name>` opens a git worktree on branch `ai-eos/<name>` with its
  own workflow (`/ai-eos:go --worktree <name> <request>`); run `/ai-eos:go` in a session there. `aieos worktree list` shows every feature's state and
  progress; `worktree remove` after the merge. See [docs/developer-guide.md](docs/developer-guide.md#worktrees-17).
- **Fewer prompts, on a short list:** with `auto_allow` at its default (`"listed"`) the guards pre-decide only the
  engine's own commands, registered checks, read-only git and listing commands, and in-plan edits; every other call gets
  no opinion from them and Claude Code's own permissions decide (`"all"` restores the 1.x behaviour of approving every
  call without a concern). The guards always ask for deletions the plan does not list (`files_deleted`), changes outside
  the approved plan, unplanned P2 changes, scripts modified during the run, package runners with unknown packages,
  container runs that reach outside the project, tree-wide formatters while task locks are held, git history edits and
  write targets the guard cannot resolve. Built for Claude Code's **auto mode**: see
  [docs/security.md](docs/security.md#auto-mode).
- **One feature after another:** `aieos archive` closes a finished workflow (records kept under `engineering/archive/`,
  verified requirements become `implemented`) and `/ai-eos:go <next request>` starts the next one from a clean
  workspace.
- **Guardrails:** secrets never read or printed; catastrophic commands denied; P2 changes (dependencies, migrations,
  auth, CI) require confirmation; deployments denied until release approval. MCP tools are covered too: a call that
  references `engineering/.ai-eos` or a secret path is denied, and a tool whose name looks mutating asks first (parked
  under autopilot; `guards.mcp_allow_tools` silences the ask). Guards fail closed.
- **Safer storage:** state writes keep `state.json.bak`; `aieos doctor [--repair]` diagnoses a workspace that will not
  load; `aieos migrate` upgrades older file formats with a backup. Locks record pid, host and token, so a live holder
  is never evicted by age alone.
- **Report contract:** every agent ends with a schema-validated JSON report. Invalid reports are sent back automatically.
- **Unattended runs (1.9):** decisions, blocks, completion and the budget reach you outside the terminal (`notify`:
  a shell command, a webhook or the desktop), each with a one-time reply code you type from any session
  (`/ai-eos:decide D-003 allow 7F2K`); `budget_usd` stops dispatching at the cap and parks a `raise`/`stop`
  decision; `aieos inbox --all-features` shows every worktree's decisions in one list. See
  [docs/developer-guide.md](docs/developer-guide.md#unattended-operation-19).
- **Live view:** while a run is on, a pane beside the transcript and a band above the prompt show each agent's task,
  progress, tokens and cost; `/ai-eos-live` opens and closes the pane (see [Live view](#live-view)).
- **Zero dependencies:** Node.js standard library only; nothing to `npm install`.

## Prerequisites

| Requirement | Why |
|---|---|
| Claude Code **2.1.314+** | Uses `UserPromptExpansion`, `SubagentStop` agent fields and `onFailure` hook options. SessionStart warns when the session runs an older version |
| Node.js **20+** on `PATH` | Hooks and the `aieos` engine. Without Node the guards fail closed and block tool calls |
| git | Diffs, fingerprints (stale-evidence detection), marketplace installation |
| Git Bash (Windows) | Claude Code runs hook commands with Git Bash on Windows |
| Optional: macOS/Linux/WSL2 sandbox | OS-level sandboxing (not available on native Windows) |

## Installation

```bash
# 1. Add the team marketplace (private: you need read access)
claude plugin marketplace add CJCreator/ai-eos-marketplace
# 2. Install
claude plugin install ai-eos@ai-eos-marketplace --scope user
```

Inside Claude Code the equivalent is `/plugin marketplace add CJCreator/ai-eos-marketplace` and
`/plugin install ai-eos@ai-eos-marketplace`. For local development: `claude --plugin-dir ./plugins/ai-eos`.
Team auto-setup, upgrades, pinning and rollback: [docs/installation.md](docs/installation.md).

## Commands

| Command | Arguments (all optional) | Purpose |
|---|---|---|
| `/ai-eos:setup` | `--refresh`, `--checks-only`, `--approve-envelope` | Learn the repository once: survey, architecture, checks and baselines, the proposed autopilot envelope. Re-run after big changes |
| `/ai-eos:go` | request text or spec path, `--worktree <name>`, `--stop-after analyze\|plan`, `--no-review`, `--no-recover`, `--mandatory`, `--max-parallel N` | One feature end to end: analyse, plan, submit (auto-approved inside the envelope), run, review, verify, commit. Bare: resumes |
| `/ai-eos:decide` | `D-NNN <option>` · `recommended [permission] [question] [recovery]` · `approve autopilot\|plan\|release` · `accept F-NNN <reason>` · `reopen REC-NNN <reason>` · `unblock <STATE> <reason>` · `waive <category> <reason>` | Every human decision; recorded by a hook from your typed text |
| `/ai-eos:status` | `--timing`, `--trace` | Read-only status: state, inbox, autopilot, tasks, locks, checks, recovery, findings |
| `/ai-eos:release` | version · `deploy` · `verify-deploy` | Stage 8: release preparation and gated deployment |

All five are developer-initiated (`disable-model-invocation`), so Claude cannot start a run, a release or a decision
on its own. The stage procedures `analyze`, `plan`, `run`, `review`, `verify` and `ship` are internal since 1.8:
`/ai-eos:go` loads them. `/ai-eos-live open|close|toggle` is the live view pane's own command (display only).

The engine has maintenance commands of its own, run from a terminal (the path is printed in each session's AI-EOS
context): `aieos --version`, `aieos doctor [--repair] [--json]` (works without a valid workspace; `--repair` restores
`state.json` from `state.json.bak` and removes stale lock and temporary files) and `aieos migrate [--dry-run] [--json]`
(upgrades older workspace files, backups in `engineering/.ai-eos/migrations/<stamp>/`). `aieos --help` lists every
command; an unknown flag exits with code 2.

### Upgrading from 1.x to 2.0

Short version; the full list is in the [changelog](CHANGELOG.md#200---2026-11-12).

1. Run `aieos migrate --dry-run`, then `aieos migrate`, in each workspace. Migrating `tasks.json` changes the plan
   hash, so a plan that was approved must be approved again.
2. Re-run the checks once. The tree fingerprint is content-based now (`git2:` / `fs2:`), so all 1.x evidence is stale.
3. `auto_allow` now defaults to `"listed"`: set `"auto_allow": "all"` in `engineering/ai-eos.config.json` for the 1.x
   behaviour.
4. A mandatory category can no longer be recorded `NOT APPLICABLE`; waive it with `/ai-eos:decide waive <category>
   <reason>`.
5. Node.js 20 or newer is required.

### Migrating from 1.7

| 1.7 | 1.8 |
|---|---|
| `/ai-eos:analyze`, `/ai-eos:plan`, `/ai-eos:run`, `/ai-eos:review`, `/ai-eos:verify`, `/ai-eos:ship` | `/ai-eos:go <request>` (bare `/ai-eos:go` resumes) |
| first `/ai-eos:analyze` surveyed the repository | `/ai-eos:setup` (re-run to refresh) |
| `/ai-eos:plan approve` | `/ai-eos:decide approve plan`, or automatic inside the approved envelope |
| `/ai-eos:release approve` | `/ai-eos:decide approve release` |
| `/ai-eos:review accept F-NNN <reason>` | `/ai-eos:decide accept F-NNN <reason>` |
| `/ai-eos:verify reopen REC-NNN <reason>` | `/ai-eos:decide reopen REC-NNN <reason>` |
| `/ai-eos:verify unblock <STATE> <reason>` | `/ai-eos:decide unblock <STATE> <reason>` |
| permission prompts during a run | allowed inside the envelope, otherwise parked: `/ai-eos:decide D-NNN <option>` |

Since 1.9 the old typed verbs are retired: the hook records nothing and prints the `/ai-eos:decide …` line to type.
Without an approved envelope, behaviour is 1.7's: prompts stay and you approve each plan.

## Live view

While a workflow runs, AI-EOS draws inside Claude Code, on every surface: a pane (`AI-EOS` tab, docked beside the
transcript from 110 columns in fullscreen, inline above the prompt otherwise) with one row per task, and a band
above the prompt that stays even when the pane is closed:

```
 ◐ AI-EOS  IN_PROGRESS  ▰▰▰▰▰▰▱▱▱▱ 62 %  ●BE-002 ●FE-002 ○BE-003 ✔3   ⏱ 04:12   ⬡ 41.2k tok · $0.38   ctx 31 %
```

State, completion bar, agent slots in use (`▶ 5/7 slots`; `wave a–b` when running tasks span several waves), one
glyph per task (○ ready, ● running, ◐ reported, ✔ verified, ✖ failed, `✖~` a concurrent FAIL to re-run, `⌛` running
past its estimate; the pane marks critical-path tasks `◆` and overdue ones `⌛`), elapsed, the estimated time left
(`~38m left`), tokens and cost of the workflow, and the context-window fill of your conversation. Milestones
(dispatch, verified, failed, blocked, completed) leave a one-row card in the transcript. Tokens and cost are written
to `engineering/.ai-eos/usage.json` and shown by `aieos report timing --tokens`. The view reads and draws only; it
cannot allow or deny a tool call. While inbox items are open the band shows `🛎 2 decisions` and the pane lists
them with their recommended option; the status line shows `autopilot ✓` (policy valid) or `autopilot ✗` (approval
needed). `/ai-eos-live open|close|toggle`; settings under `live` in the config.

## Agents

| Agent | Role | Writes |
|---|---|---|
| `requirement-analyst` | Structured, testable requirements and questions; one per source document | `engineering/requirements.md` (or its fragment) |
| `repository-analyst` | Evidence-based codebase analysis, COMPLETE/PARTIAL/MISSING/UNVERIFIED; one per shard on a large repo | `engineering/repo-analysis.md` (or its shard fragment) |
| `architecture-analyst` | Boundaries, contracts, data, risks; architectural review | `engineering/architecture.md` |
| `frontend-engineer` | UI tasks within claimed ownership | claimed files only |
| `backend-engineer` | API/logic/data tasks within claimed ownership | claimed files only |
| `qa-engineer` | Tests and coverage, actual results only | claimed test files |
| `security-engineer` | Security/privacy review, never exposes secrets | findings only |
| `task-planner` | Drafts the tasks of one requirement group when a large plan fans out | its draft `engineering/.ai-eos/drafts/<TASK>.json` |
| `code-reviewer` | Diff review with severity-rated findings | nothing (read-only tools) |
| `release-engineer` | Release notes, checklist, rollback plan; never deploys | `engineering/release-notes.md`, claimed version files |

Details: [docs/agent-guide.md](docs/agent-guide.md). Skills: [docs/skills-guide.md](docs/skills-guide.md).

## Workflow

```
/ai-eos:setup ─(you: /ai-eos:decide approve autopilot)→ envelope approved, once

/ai-eos:go: DRAFT → ANALYZING → PLANNING → plan check --submit ─(inside the envelope: autopilot)→ READY
                                                └─(outside: parked D-NNN → you: /ai-eos:decide …)┘
      → IN_PROGRESS → INTEGRATING → VERIFYING ⇄ RECOVERING → COMPLETED (commit)
      → /ai-eos:release ─(you: /ai-eos:decide approve release)→ deploy
        BLOCKED (attempt limit, then autopilot reopen/replan budgets; parked) · FAILED (manual)
```

Every transition is validated by the engine and appended to `engineering/.ai-eos/state.json`. What autopilot may and
may never decide: [docs/governance.md](docs/governance.md#autopilot).

## Configuration

`engineering/ai-eos.config.json` is committed and shared by the team (schema: `schemas/config.schema.json`):

| Key | Default | Meaning |
|---|---|---|
| `schema_version` | `1` | Format version of the config file; `aieos migrate` upgrades older files, and a newer one is refused with a clear error |
| `autopilot` | absent | The envelope `/ai-eos:setup` proposes (`aieos autopilot propose`): `enabled`, `allowed_paths`, `forbidden_paths`, `p2` (`allow`, `ecosystems`, `dependency_allowlist`), `max_tasks`, `max_estimate_minutes`, `recovery`, `commit`, `questions.ask`, `summary`. Active only after `/ai-eos:decide approve autopilot`; any edit voids the approval. See the [developer guide](docs/developer-guide.md#autopilot-18) |
| `require_plan_approval` | `true` | Plans need an approval before implementation: automatic inside an approved envelope, otherwise `/ai-eos:decide approve plan` |
| `max_recovery_attempts` | `3` | Correction attempts per failure (maximum 3) |
| `max_parallel_agents` | `50` | Overall safety ceiling on agents running at once (max 100): task agents, analysts, planners and reviewers together. What normally bounds the pool is `models.max_concurrent` (default fable, opus and sonnet 5 each, haiku no cap). When a family is full, eligible work runs on the next cheaper model (`models.spill`) instead of waiting; P2, critical, recovery and XL work waits for its own model |
| `scheduling` | `rolling` | `rolling`: dispatch ready tasks from any wave, critical path first. `waves`: one wave at a time (1.5 behaviour). `speculative` (opt-in, 1.9): also start a task whose dependencies are REPORTED but not yet VERIFIED (`⚡`); it is restored and re-queued if one fails |
| `verification` | `rolling` | `rolling`: verify each task as it reports, while others run. `wave`: verify only when no agent runs (1.5 behaviour) |
| `parallel_checks` | `auto` | Checks `check run-many` runs at once: `auto` = cpus − 1 within 2–8, or a number (1 = serial); a check with `"serial": true` always runs alone |
| `stale_lock_minutes` | `45` | A task lock with no agent activity for this long is flagged stale (`aieos lock release --stale`) |
| `estimates` | `{XS:5,S:10,M:20,L:35,XL:60}` | Minutes per task complexity for `plan check`'s estimate until 3 past samples exist; `verify_minutes` (2) per task |
| `time_budget_minutes` | `480` | `plan check` warns when the estimate exceeds it and names the critical-path tasks to split (`null` means the default; set a large number to relax it) |
| `packet_delivery` | `pointer` | `pointer`: `tasks dispatch` hands each agent a short prompt (claim, then `aieos task packet`) instead of re-emitting the whole packet; `inline` keeps the full packet as the prompt |
| `review.min_pending` | `8` | An incremental review is due once this many verified tasks are pending review, or when slots would otherwise sit idle |
| `verify_budget_minutes` | `20` | Window for the whole final review and verification (reviews, checks, corrections, re-verification, delta review, gate), split 35 % review / 30 % fix / 35 % verify. After it, no new review or correction starts, and a run with a blocker still open parks for you; the gate never passes with an open blocker. `0` = no deadline. `aieos review clock` shows it |
| `overdue_factor` | `2` | A task running longer than this × its estimate is flagged `OVERDUE` |
| `commit_on_ship` | `false` | Without an approved envelope, `/ai-eos:go` commits the result after a passing gate (with one, `autopilot.commit` decides) |
| `guards.concerns` | `ask` | `classifier`: in auto mode, deletions, unplanned P2 and off-plan edits go to Claude Code's classifier instead of you |
| `models` | see [agent guide](docs/agent-guide.md#model-routing) | Model per agent and per task complexity; `"enabled": false` uses your session model everywhere |
| `auto_allow` | `"listed"` | What the hooks allow themselves. `"listed"` (also `true`): engine commands, registered checks, read-only git and listing commands, in-plan edits; all else gets no opinion and your Claude Code permissions apply. `"all"`: the 1.x behaviour (every call without a concern). `"off"` (or `false`): engine commands only. Guard asks (deletions, off-plan changes, modified scripts, …) apply in every workspace whatever the value. An invalid config file makes shell, write and MCP calls ask with the error |
| `syntax_checks` | `true` | Fast JSON/JavaScript/Python syntax check after every edit |
| `regulated` | `false` | Adds privacy/audit review (e.g. healthcare). Never implies compliance |
| `mandatory_categories` | build, lint, typecheck, unit | Each needs a fresh PASS recorded by `aieos check run`, or a waiver you type (`/ai-eos:decide waive <category> <reason>`); the model cannot record `NOT APPLICABLE` for them |
| `checks` | `[]` | Project-wide checks (`aieos check add …`); each may declare `paths` (globs it covers) and `scoped_command` (`{files}` placeholder) |
| `impact.enabled` | `true` | A check with `paths` reuses a PASS while nothing under its paths changed; `false` makes every reuse strict (whole tree) |
| `guards.*` | — | `extra_protected_paths`, `extra_secret_paths`, `extra_sensitive_paths`, `exempt_paths`, `extra_blocked_commands`, `extra_sensitive_commands`, `extra_deploy_commands`, `allow_commands`, `protected_branches`, `mcp_allow_tools` (globs of MCP tool names that no longer ask; reading engine records stays denied) and `concerns` |
| `integration` | `{generated_globs: [], orchestrator_edits: "note"}` | The integration gate: `generated_globs` are generated files that need no task owner; `orchestrator_edits` is `note` (list files only the orchestrator edited) or `fail` (leave the gate unmet) |
| `format` | disabled | Per-glob formatter run on edited files: `enabled`, `commands` (glob to command, `{file}` placeholder), `timeout_s` |
| `deploy` | — | Deploy commands and post-deploy checks |
| `live` | enabled | Live view: `auto_open`, `motion` (`full`/`reduced`/`off`), `cards` (`all`/`milestones`/`off`), `notify`, `tick_ms`, `budget_usd` (the 1.8 location of the cap; see the top-level `budget_usd`) |
| `budget_usd` | absent | Spending cap in USD for one workflow (enforced under autopilot: dispatch stops at the cap and a `raise`/`stop` decision parks). `live.budget_usd` is the 1.8 location, still read as a fallback |
| `notify` | absent | 1.9: `channels` (`command` with the payload on stdin, `webhook` with `url_env`, `desktop`), `on` (`decision`, `blocked`, `completed`, `overdue`, `budget`), `max_per_hour` and `code_ttl_minutes` (how long a reply code stays valid). Never blocks the run |

Permissions and sandbox settings cannot be shipped by a plugin. Run `node <plugin>/scripts/aieos.mjs config install-settings`
to merge [templates/claude-settings.project.json](templates/claude-settings.project.json) (allow list for read-only,
build and test commands, plus deny rules) into your project's `.claude/settings.json`; it only adds rules. Add `--auto`
to switch your user settings to auto mode, and `--apply-suggested` to add the allow rules `aieos report prompts`
suggests for the read-only prompts that still happen. See [docs/security.md](docs/security.md#auto-mode).

## Usage examples

```text
/ai-eos:setup                              # once per repository (re-run after big changes)
/ai-eos:decide approve autopilot           # once, after reviewing the envelope
/ai-eos:go docs/specs/health-endpoint.md   # analyse → plan → run → review → verify → commit
/ai-eos:status                             # any time: state, inbox, autopilot
/ai-eos:decide D-004 allow                 # answer a parked item
/ai-eos:go                                 # resume the current feature
/ai-eos:go --worktree billing add invoices # a second feature in its own worktree
/ai-eos-live toggle                        # the live view pane
/ai-eos:release 1.8.0
/ai-eos:decide approve release
/ai-eos:release deploy
```

The engine is also usable directly (for example in CI). The path is printed in each session's AI-EOS context:

```bash
node <plugin>/scripts/aieos.mjs state get
node <plugin>/scripts/aieos.mjs check run CHK-NODE-UNIT
node <plugin>/scripts/aieos.mjs gate --for release
```

## Known limitations

- **Hooks are guardrails, not a security boundary.** Command analysis can be evaded by deliberate obfuscation, and
  native Windows has no OS sandbox. Use the permissions template and, on macOS/Linux/WSL2, the sandbox.
- Evidence and approval records are validated (origin, tree fingerprint, log hash, hash-bound approvals) and protected
  by hooks, but they are not cryptographically signed. The threat model is an error-prone model, not an adversarial
  process with write access to your files; signing is not planned.
- A script file run by an allowed command (`node tools/x.js`, `bash setup.sh`) can still write anywhere the script
  chooses. The guard asks for scripts modified during the run, but it cannot read what a script does.
- MCP tools are classified by the verbs in their name and in a `method`, `action`, `operation`, `command` or `verb`
  argument. A dispatcher-style tool whose operation hides elsewhere in its arguments is not classified, so it does not
  ask. Reading `engineering/.ai-eos` or a secret path through an MCP tool is denied, and `guards.mcp_allow_tools` only
  silences the ask for tools that look mutating.
- Live agent behavior is non-deterministic. The engine's guarantees are deterministic; agent output quality varies.
- Self-tests pass on Windows, Linux and macOS (CI). Live agent sessions were exercised on Windows only.
- Syntax checks after edits cover JSON, JavaScript and Python. TypeScript/JSX are checked by your configured checks.

Full list: [docs/security.md](docs/security.md#known-limitations).

## Troubleshooting

| Symptom | Fix |
|---|---|
| Every tool call blocked with "AI-EOS … hook error" or `node: command not found` | Install Node.js 20+ and restart Claude Code (guards fail closed) |
| A command says a workspace file is invalid, or from a newer or older `schema_version` | `aieos doctor` names the problem; `aieos doctor --repair` restores `state.json` from `state.json.bak`; `aieos migrate --dry-run` then `aieos migrate` upgrades older files |
| `Unknown flag --x` (exit 2) | Since 2.0 the CLI rejects flags it does not know (suggesting a close one when there is one), and a value flag followed by another flag is a usage error. `aieos --help` lists the flags; put `--` before a command that has flags of its own (for example `guard explain -- <command>`) |
| "plan is not approved" | Review `engineering/plan.md`, then type `/ai-eos:decide approve plan` (or the parked plan's `/ai-eos:decide D-NNN <option>`) yourself |
| Plan parked outside the envelope | `aieos inbox` lists the reasons (too many tasks, a forbidden path, a P2 kind): approve it with `/ai-eos:decide D-NNN <option>`, or widen the envelope and approve it again |
| "parked as D-NNN" | A call outside the envelope waits in the inbox; other tasks keep running. `/ai-eos:decide D-NNN <option>`, then `/ai-eos:go` |
| Status line shows `autopilot ✗` | The `autopilot` block changed after its approval (or was never approved): review it, then `/ai-eos:decide approve autopilot` |
| "outside … file ownership" | The plan's ownership is wrong for the change. Re-plan rather than editing around it |
| Gate says evidence is "stale" | The content of the tree changed after the check ran (a commit with identical content does not count). Re-run the check. After upgrading from 1.x every old record is stale once |
| Gate refuses a PASS: "not recorded by `aieos check run`" or a log hash mismatch | Only `aieos check run` records a PASS, and its log must be unchanged. Re-run the check |
| `check record … NOT APPLICABLE` refused | The category is in `mandatory_categories`. Only you waive it: `/ai-eos:decide waive <category> <reason>` |
| Gate lists files "not reported" (integration) | A file changed that no agent report or hook record names: `aieos integrate check`; correct the plan or accept the file with `aieos integrate accept <file> --reason <text>` |
| A failed task left half-done files | `aieos task revert <TASK> --dry-run` shows what would be restored, `aieos task revert <TASK>` does it, `--undo` brings the partial work back |
| A check was reused although your change should have re-run it | Its `paths` miss a file its tests depend on: widen them, then re-run it (`aieos check affected --files <file>` confirms) |
| "run `aieos claim <ID>` first" | An analyst or planner wrote before claiming its reserved ID: the orchestrator reserves the ID (`aieos lock reserve`) and re-dispatches with the claim first |
| `aieos worktree remove` refused | That feature's workflow is not finished and archived, and its branch is not merged: finish or merge it (`--force` overrides) |
| `FAIL (concurrent)` | The check ran while other agents were editing. Not a failure yet: re-run it after they report |
| Agent slots idle | Ready tasks overlap a running task's files (`aieos tasks ready --json` → `blocked_by_overlap`); narrow ownership at the next plan |
| Workflow `BLOCKED` | Investigate `engineering/recovery-log.md`, then type `/ai-eos:decide reopen REC-NNN <reason>` |
| `report timing` flags a stage `serial` | It ran mostly one agent or the orchestrator alone; [troubleshooting](docs/troubleshooting.md) names the cause per stage and how to widen it |
| A prompt you did not expect | `node <plugin>/scripts/aieos.mjs guard explain <command>` (or `--write <path>`) prints the guard's decision, why, and the autopilot step (envelope, never-list, grant or park) |
| `budget reached` | The workflow hit `budget_usd`: `/ai-eos:decide D-NNN raise <usd>` or `/ai-eos:decide D-NNN stop` |
| A reply code is refused | Wrong or expired: use the latest notification's code, in a session of the worktree it names |
| An agent never reported | `/ai-eos:status` flags its lock `STALE`; `aieos lock release --stale`, then re-dispatch |

More: [docs/troubleshooting.md](docs/troubleshooting.md).

## Contributing

1. Develop with `claude --plugin-dir ./plugins/ai-eos` in a scratch project.
2. Keep zero runtime dependencies; scripts are Node ESM using the standard library.
3. Run `npm test` (unit, hooks, structure, integration, install) and `npm run validate` from the repository root.
   Live scenarios: `npm run test:e2e` (spends model tokens; budget-capped).
4. Run `npm run lint` and `npm run typecheck` as well (dev dependencies live at the repository root only; the plugin stays dependency-free). Update `CHANGELOG.md`, bump `version` in `plugin.json` **and** `.claude-plugin/marketplace.json`.
5. Follow [docs/release-management.md](docs/release-management.md) to publish.

## Documentation

[Architecture](docs/architecture.md) · [Installation](docs/installation.md) · [Developer guide](docs/developer-guide.md) ·
[Agents](docs/agent-guide.md) · [Skills](docs/skills-guide.md) · [Hooks](docs/hooks-guide.md) ·
[Governance](docs/governance.md) · [Security](docs/security.md) · [Troubleshooting](docs/troubleshooting.md) ·
[Release management](docs/release-management.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE) © 2026 Techgramam Engineering.
