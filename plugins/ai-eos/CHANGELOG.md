# Changelog

All notable changes to the AI-EOS plugin. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/). Bump `version` in **both**
`plugins/ai-eos/.claude-plugin/plugin.json` and the marketplace entry. Installed copies update only when it changes.

## [2.2.1] - 2026-12-07

Internal cleanup. Nothing an installed plugin does changes.

### Changed

- **Dead code removed.** Exports nothing imported, unused helpers and parameters, branches that could not run (a
  fallback for Node versions below the supported 20, a check for a guard helper that always exists, a defensive
  import of a module that always ships with the plugin) and local copies of shared helpers (`sha256File`,
  `pluginVersion`). eslint reports no problems; the test suite is unchanged.

## [2.2.0] - 2026-12-05

A fail-safe Bash guard, fail-closed guard hooks, fixes for the defects the invariant and property checks found
(`docs/invariants.md`), and changes from two live unattended runs. One migration note: in a workspace **without
git**, evidence recorded by an older version is stale once (see the fingerprint entry); re-run the checks.

### Fixed

- **A wrapper word no longer hides `xargs` from the guard.** `xargs rm < list` asks in the main session and is denied
  for an agent, but `command xargs rm < list` was allowed under `auto_allow: "all"` and got no opinion otherwise; so
  did `FOO=1`, `env FOO=1`, `time`, `nohup`, `exec` and `builtin` in front. The guard now finds `xargs` behind any
  of these, nested or not (`nohup command time xargs rm`), and `time -o/-f` and `exec -a` take their value. A wrapper
  never makes a decision weaker than the bare command (INV-51).
- **The Bash guard decides on a path with an unbalanced `{`.** `rm a{`, `cat ~{`, `echo x > a{b` and `cat "a{"`
  made the glob compiler throw "Invalid regular expression", so the `guard-bash` hook exited with an error instead
  of deciding (the call was blocked, not allowed). An unbalanced brace, and a `[...]` class the regex engine rejects,
  are now literal text (INV-50).
- **No lock is left on a task that is not running.** `aieos task set <T> READY` (or `PENDING`) on an `IN_PROGRESS`
  task kept its lock, and a later `lock acquire <T>` took the "acquisition completed" path, which checked nothing:
  the task could start while the workflow was `AWAITING_APPROVAL`, or before its dependencies were `VERIFIED`. `task
  set` to `READY` or `PENDING` now releases the lock as `aieos lock release <T>` does (`BLOCKED` keeps its lock until
  `lock sweep`, as before), an inbox answer that frees a `BLOCKED` task drops its leftover lock, and a re-run `lock
  acquire` checks the same workflow, approval, task and dependency conditions as a first one (INV-12, INV-15').
- **No-git fingerprint collision.** Without git, a file whose content held `\0<name>\0` could give the same tree
  fingerprint as a tree that has that file (`{a: "x\0b\0y"}` and `{a: "x", b: "y"}`), so a change could leave evidence
  fresh. Each file is now hashed with the lengths of its name and content. This changes every no-git fingerprint
  once: evidence recorded by an older version in a workspace without git is stale and its checks need one re-run.
  Fingerprints in a git checkout are unchanged (INV-42).
- **`review_required` is accepted in the plan.** `review_required: true` on a plan task (or its state entry) makes the
  task need a code review before the gate, as the configuration describes, but `task.schema.json` and
  `workflow-state.schema.json` rejected the field, so `plan check` refused such a plan. Both schemas now accept it
  as a boolean (INV-71).

### Changed

- **The completion gate fails while an open inbox item holds a planned task.** Before, `aieos gate --complete`
  passed with an open item (even a security question) about a task that was already `VERIFIED`. Each open item whose
  `blocks` names a task in the plan, and each open `waiver` question (it holds the whole plan), is now an unmet
  condition naming the item and its `/ai-eos:decide` line. Open items that block no task are listed as a note
  (INV-34).
- **An answer given while the workflow is paused frees its task when work resumes.** `/ai-eos:decide D-NNN ok` while
  the workflow was not runnable (for example `AWAITING_APPROVAL`) freed nothing, and the task stayed `BLOCKED` with
  nothing open until `aieos lock release <T>` or `task set <T> READY`. The item now remembers those tasks, and the
  workflow's next move into a runnable state (approval, `state set`, any path back to work) sets them `READY`,
  unless the task moved since the answer, another open item still holds it, or an answer refused the work (a `deny`
  keeps it blocked, as before) (INV-20).
- **Mandatory categories with no check are named before an unattended run.** `autopilot status` and `propose`
  report `uncovered_mandatory` (a mandatory category with no registered check and no developer waiver) with the
  exact `/ai-eos:decide … waive` line, `setup` names them next to the approval line and `go` names them before
  anything runs. A run no longer finds out at the gate after all the work. Autopilot still never waives.
- **The plan step writes `plan.md` with Edit/Write, not a script.** A temporary script was parked by the guard and
  stalled a live run; `plan` now carries the same no-scripts rule as `go` and `setup`.
- **The Write tool asks the main session for secret files**, as the shell already did. Agents are still denied.

### Security

- **The Bash guard is fail-safe.** Anything it cannot fully understand is unknown: it asks the main session
  and denies agents. Every `$(…)`, backtick and `<(…)` body is judged as a command wherever it stands (arguments,
  arrays, declarations, redirect targets, unquoted heredocs, `[[ ]]`, arithmetic). Only literal assignments and
  `${X:-literal}` are followed; arrays, `read`, `mapfile`, `+=`, substitutions and non-literal loops make a
  variable unknown. In git, npm, pnpm, yarn, npx, kubectl, terraform, docker, podman, helm, gh, curl and wget an
  unresolved word asks (`git $(echo push) --force`), and a literal variable is judged as its value
  (`x=clean; git $x -fdx` decides like `git clean -fdx`). Keywords (`then`, `do`, `coproc`, `time`) no longer hide
  the command after them; `>& file`, `<>`, `exec` redirections, brace commands (`{rm,-rf,src}`, `cat {.env,}`),
  `trap`, command-carrying variables (`GIT_SSH_COMMAND`, `PS4`, `BASH_ENV`…), `${A@P}`, subscript evaluation and
  `hash -p` are judged or unknown. A command with a NUL byte is unknown. Hostile 100 KB inputs that took seconds
  (or hung the hook, as `a[99999999]=x` did) now take well under a second.
  Commands you may notice: a listing piped into a loop that runs a file tool (`find … | while read f; do node
  --check "$f"; done`), `docker build -t x:$(git rev-parse --short HEAD) .`, `npm $X` and `git -C $D status` now
  ask the main session and are denied for agents. The gaps still open are listed in `docs/invariants.md`
  ("Guard: known limits").
- **All three guard hooks fail closed.** Malformed input, a wrong type or an internal error in `guard-bash`,
  `guard-write` or `guard-read` now ends with a decision (deny, or ask the main session and deny agents); before,
  `guard-write` and `guard-read` exited with an error and no decision.
- **Redaction runs in linear time and misses nothing it caught before.** Hostile 1 MB inputs (long `sk-`, `eyJ`,
  `password=` or `<` runs) took seconds at 100 KB; they now take under 0.11 s. Prefixed tokens (`ghp_`, `xoxb-`,
  `sk-ant-` and the like) are redacted whole, including bodies ending in `-` or `_`, and an inserted
  `[REDACTED:…]` marker is never treated as a placeholder.
- **A report without an agent id no longer takes over a task another agent holds.** The report is kept in history
  only, and `subagent-stop` says so.
- **Session ownership is no longer cut to the last 20 ids.** The display list stays at 20; up to 5000 ids are kept.
- **Prompt timing no longer drops unrelated prompts.** Duplicate prompts are removed using the notification hook's
  pairing claims, so an unmarked prompt is never dropped.
- **`normalizeAbs` collapses doubled slashes** left by a backslash-to-slash step.

### Tests

- Property tests for every past fix (`tests/helpers/prop.mjs`, seeded and shrinking, `PROP_SEED` to replay), and
  invariant tests with a small state-space explorer (`tests/helpers/explore.mjs`). Statuses are in
  `docs/invariants.md`.

## [2.1.1] - 2026-11-30

Fixes only. No migration is needed.

### Fixed

- **Live view on Claude Code 2.1.332.** `claude plugin validate --strict` reported 60 type warnings in the live view
  (the band's new `isCollapsed` prop and unchecked index access), and one live-view test failed because the newer host
  draws its own row beside the band. The types and the test are fixed, and the band now does no work while the host
  has it collapsed. The repository's CI validates with 2.1.332, and `npm run typecheck` applies the same index-access
  rule.
- **`aieos doctor` on Windows.** Doctor compared the files it found, written with backslashes, against workspace paths
  written with forward slashes, so on Windows it never recognised `state.json`, `tasks.json`, the config, approvals
  or evidence files. A corrupt `state.json` was reported only as invalid JSON: no restore from `state.json.bak` was
  offered, `--repair` did not restore it, a schema-version mismatch was not reported, and none of those files was
  checked against its schema. Doctor now handles them on Windows as it does on macOS and Linux.
- **Archive on Windows with Node 20.** `aieos archive` copied the `snapshots/`, `speculative/` and `settle/`
  directories and `snapshots.json` / `speculative.json` into `engineering/archive/<id>/.ai-eos/`, although the archive
  must never hold them: rollback snapshots are raw copies of user files, possibly `.env` files. Node 20 on Windows
  hands the copy filter namespaced paths (`\\?\C:\...`), which the filter did not recognise, so it skipped nothing.
  Node 22 and later, macOS and Linux were not affected. The workspace `.gitignore` is copied along and, when it is
  current, keeps those names out of git. If you archived on Windows with Node 20, check
  `engineering/archive/*/.ai-eos/` for those directories, above all when the workspace was created by an older plugin
  version or the folder is shared some other way.

## [2.1.0] - 2026-11-13

Ports the features of the abandoned 1.11/1.12 branch onto 2.0.0. Each one was re-implemented against the 2.0.0 code and
rules (content-based fingerprint, whole-tree final gate, snapshots, integration gate, `withLock`), not merged. No
migration is needed beyond `aieos migrate` if it reports a pending schema change.

### Added

- **Waiting time report.** `aieos report --waits` shows where the run waited (verification clock, settle, inbox).
  A verification-clock park opens an inbox item.
- **Inbox.** Items link to requirements (`--req`), carry a default answer (`--default`), and tasks they block are
  freed when answered. `/ai-eos:decide approve-all [CODE]` answers the stuck, safe items in one step. It never covers
  waivers, `integrate accept`, `task revert`, plan, budget or unblock items, or per-task plan items (`plan-task:<id>`).
- **Per-task recovery and known-failure baselines.** A failure is attributed to its task; a workflow settles after a
  block. `aieos check baseline` records the known failures of a check (failure signatures); `aieos scan secrets
  --baseline` writes `secrets-baseline.json` (commit it). A baseline never turns a FAIL into a PASS: the check still
  fails and the gate says "known failures only".
- **Failure attribution.** A FAIL is labelled `real`, `concurrent`, `environment` or `flaky`. A flaky check is retried
  once; an environment failure parks an inbox item under autopilot. After `settle.concurrent_fail_limit` (3) concurrent
  FAILs, dispatch is held until the running tasks report (the hold releases itself).
- **Asynchronous settle.** `aieos tasks settle` returns at once with a batch id (`--wait [--timeout-s N]` blocks,
  `--sync` verifies inline). The completion gate refuses while a batch runs. Config: `settle.async`,
  `settle.debounce_s`, `settle.max_complexity` (L), `settle.agent_tests_from` (L). L tasks, and M tasks on a
  spilled-down model, settle only when the report's `tests_executed` is non-empty and all passed.
  Concurrent FAILs are skipped, not sent to review, and checks that declare `test_glob` run only the mapped tests.
- **Review tier.** `review.required_for` (default `["P2","critical"]`) or `review_required: true` makes the gate need a
  code-review record for the task. `aieos review pending` lists them as `review_required`.
- **Write-time freshness and test map.** `task done` accepts a check scoped to the task's files (`aieos check run
  --for-task <T>`); checks may declare `test_glob` and `coverage_map`. The final gate and release gate still need
  whole-tree freshness.
- **Stop hook on unfinished work**, run state (`aieos state run`, `run.json`), a second-session guard for resume
  (`--force` to override), partial reports (READY with `previous_report`), expiring ad-hoc reservations, and a sweep of
  stale locks and zombie locks at dispatch. `stale_lock_minutes` is now 15.
- **Re-plan allowance.** `aieos autopilot replan` keeps the workflow RECOVERING and grants a scoped allowance that
  `plan check --submit` clears; see Deviations for the limits.

### Deviations from the old branch

- A baseline never lets a FAIL pass (the old branch allowed the check to settle).
- Environment signals are narrower (a short list of patterns) so a real failure is not hidden.
- The dispatch hold releases itself instead of waiting for a manual release.
- A second invalid report still FAILs the task (2.0.0 behaviour); the "third report blocks" rule is not ported.
- Write-time freshness applies to `task done` / settle only; the gates keep whole-tree freshness.
- An automatic re-plan keeps the workflow RECOVERING (the old branch went to AWAITING_APPROVAL, which made the allowance
  inert) within limits: the re-submitted plan may change only the replanned task and tasks split out of it (same file
  ownership, no higher permission level), at most 3 automatic re-plans per workflow, and the autopilot envelope still
  applies at `plan check --submit`. Anything outside parks the plan for the developer.

### Not ported

- The widening of the script-run envelope.
- The third-invalid-report block.
- The unblock item for a blocked report without a D-NNN.

## [2.0.0] - 2026-11-12

A stricter gate, a safer engine and a smaller prompt surface. The workflow commands are unchanged. Breaking changes are
listed under "Upgrading from 1.x".

### Upgrading from 1.x

1. **Re-run the checks once.** The tree fingerprint changed format (`git2:` / `fs2:`, content-based), so every 1.x
   evidence record is stale. `aieos check run-many <CHK>...` once, then work as before.
2. **`aieos migrate`.** Run `aieos migrate --dry-run`, then `aieos migrate` in each workspace. Backups go to
   `engineering/.ai-eos/migrations/<stamp>/`. Migrating `tasks.json` changes the plan hash, so an approved plan must be
   approved again. A workspace written by a newer plugin is refused. `aieos doctor [--repair]` diagnoses a workspace
   that will not load.
3. **`auto_allow` default changed.** It is now `"listed"`: the hooks pre-decide only engine commands, registered checks,
   read-only git and listing commands and in-plan edits; every other call gets no opinion and Claude Code's own
   permissions decide. For the 1.x behaviour set `"auto_allow": "all"` in `engineering/ai-eos.config.json`. `"off"`
   (or `false`) allows engine commands only. Guard asks apply in every workspace whatever the value.
4. **Waivers are the developer's.** `aieos check record … NOT APPLICABLE` is refused for a category in
   `mandatory_categories`. Type `/ai-eos:decide waive <category> <reason>` to waive one (evidence
   `CHK-WAIVER-<CATEGORY>`).
5. **The final gate needs whole-tree freshness.** A check's `paths` freshness still counts for `task done`,
   `--if-stale` reuse and `check affected`, but `gate --complete` and the release gate need every mandatory check fresh
   for the whole tree.
6. **Integration is a gate condition.** Every file changed since the workflow began must be in an agent report or a hook
   or check record, or accepted with `aieos integrate accept <file>… --reason <text>`. Agents list deleted files in
   `files_modified`.
7. **Unknown CLI flags are rejected** (exit 2, with a suggestion), and a value flag followed by another flag is a usage
   error. Scripts and CI that pass flags the CLI never read must drop them.
8. **Node.js 20 or newer.** `engines.node` is `>=20`; CI covers Node 20 and 22.
9. **Envelope approval is two-phase.** `aieos autopilot propose` prints the envelope and stores its hash and never
   approves. Only your typed `/ai-eos:go` or `/ai-eos:decide approve autopilot` approves exactly that envelope (30
   minutes, same session). The unused `human-cli` approval source is gone.
10. **MCP tools prompt.** A tool whose name looks mutating asks (parked under autopilot); a call referencing
    `engineering/.ai-eos` or a secret path is denied. List trusted tools in `guards.mcp_allow_tools`.
11. **`aieos archive` refuses a COMPLETED workflow whose gate fails** unless you pass `--force --reason`.
12. **Locks.** A waiter times out after 8 seconds; a live holder on the same machine is no longer evicted at 15 seconds.
13. **Release transitions are checked.** For example `release prepare` is refused while the release is `DEPLOYED` and
    not yet validated.

### Added

- `aieos doctor [--repair] [--json]` (works without a valid workspace), `aieos migrate [--dry-run] [--json]`,
  `aieos --version` / `aieos version`. `state.json.bak` is written before every state write.
- `/ai-eos:decide waive <category> <reason>`: developer-only waiver of a mandatory check category.
- `aieos integrate accept <file>… --reason <text>`; config `integration.generated_globs` and
  `integration.orchestrator_edits` (`"note"` | `"fail"`); runtime file `integration.json`.
- `aieos task revert <TASK> [--dry-run] [--undo]`: a snapshot is taken at every `lock acquire` (200 files, 20 MB cap);
  the revert is explicit, never automatic. New events `partial_work` and `revert`; `tasks dispatch` returns `relaunch[]`
  and `zombies[]`; `lock sweep` drops locks of finished tasks; `lock acquire` is safe to repeat after an interrupted
  acquisition.
- A PreToolUse matcher `mcp__.*` (`guard-mcp.mjs`) and `guards.mcp_allow_tools`; `session.json` records `host_version`
  and SessionStart warns when Claude Code is older than 2.1.314.
- New guard asks: package runners with a package that is not a dependency (`runner_exec`), container runs reaching
  outside the project (`container_run`), tree-wide formatters while task locks are held (`tree_wide_write`, denied for
  implementation agents), git history edits (`git_history`), script execution the guard cannot inspect (`script_exec`).
- Evidence field `tree_mutated` (files a check run changed) and `cwd: "."`.
- Quality tooling: `npm run lint`, `npm run typecheck`, `npm run test:live` (`claude plugin test plugins/ai-eos`);
  dev dependencies at the repository root only. Tests run in parallel (`AIEOS_TEST_CONCURRENCY=1` forces serial).
  CI runs a fast job (lint, type check, unit) and then Linux, Windows and macOS on Node 20 and 22; macOS is required.
- Documentation: config keys that were undocumented (`guards.extra_*`, `allow_commands`, `protected_branches`,
  `notify.max_per_hour`, `notify.code_ttl_minutes`, `timeout_s`, top-level `budget_usd`), the `/ai-eos:go` flags
  `--stop-after`, `--no-recover` and `--mandatory`, a Trust model section in the governance guide.

### Changed

- **Gate and evidence.** A PASS counts only with `recorded_by: "aieos check run"`, a tree fingerprint and, while the log
  file exists, a matching `log_sha256`. The fingerprint is content-based: a commit with identical content does not
  stale evidence. In git mode only the root `engineering/` directory is excluded and git-ignore decides the rest, so
  `src/build/...` counts as source and untracked files that are not ignored count too. `check run-many` renders
  `checks.md` once.
- **Policy.** `auto_allow` defaults to `"listed"` (see above). An invalid `ai-eos.config.json` no longer falls back
  silently to defaults for the guards: shell, write and MCP calls ask with the error, and reads keep the default secret
  rules plus the readable `extra_secret_paths`.
- **Skills and agents.** Stage skills are about 35 % smaller, with long material moved to on-demand `references/`;
  `status` and `decide` run on haiku; one "Untrusted input" rule in `go` (MCP tool output is untrusted); `ship` stages
  explicit paths and never `git add -A`.
- **Secrets and crash safety.** Wider redaction; reports, findings and notifications are redacted. `aieos archive` keeps
  the archived `.gitignore`, skips snapshot directories and can be re-run. A second invalid report FAILs the task,
  releases its lock and saves the message under `reports/rejected/`. On the pass-through Stop a COMPLETED workflow with
  a failing gate returns to `VERIFYING`. `aieos worktree list` warns when a branch changes `engineering/.ai-eos`. A
  tree-wide write no agent owns becomes a major finding (source `tree-wide-writer`).
- **Documentation.** Fixed the stale statements about stage-skill content and which stages load which procedure skills,
  the verify budget split (35 / 30 / 35), the `--permission-prompts none` flag that Claude Code does not have, and the
  macOS CI job (required, no longer advisory). Known limitations are stated plainly: hooks are guardrails, not a
  security boundary; evidence and approvals are validated but not signed; a script file run by an allowed command can
  still write anywhere; MCP tools whose operation hides in their arguments are not classified.

### Fixed

- A stale lock held by a live process was evicted by age alone; locks now record pid, host and token and are broken by
  rename, so two waiters cannot both take it.
- `aieos` accepted any flag silently, so a misspelled `--reason` or `--force` did nothing; unknown flags are rejected.
- Evidence taken before a content-identical commit was marked stale; the fingerprint no longer depends on HEAD or on
  directory names such as `build`.
- A workflow could stay COMPLETED, or be archived, after its code or evidence changed; both now re-run the gate.

### Security

- Only `aieos check run` can record a PASS that counts; a hand-written record or an edited log is refused at the gate.
- Mandatory check categories cannot be marked `NOT APPLICABLE` by the model; waivers are typed by the developer.
- The envelope is approved by a typed command for exactly the envelope shown, not by a flag alone.
- MCP tool calls are guarded (engine records and secret paths denied, mutating tools ask).
- Threat model, stated: an error-prone model, not an adversarial process. Evidence and approvals are not
  cryptographically signed and signing is not planned.

## [1.10.1] - 2026-11-04

### Changed (final review and verification: a 20 minute window)

Measured on one real run of 1.9.1: the review and verify tail ran past 45 minutes, about 14 of them dead wait
(a background reviewer abandoned when the non-interactive session ended its turn) plus a repeated review.

- New `verify_budget_minutes` (default 20, `0` = no deadline) and `aieos review clock [--start | --park --reason <text>]`:
  one window from the end of implementation to a passing gate, split 35 % review / 30 % fix / 35 % verify, stored in
  `verify-clock.json` so a resume or a compacted conversation reads the same start. At expiry nothing new starts; a
  blocker still open or a failing mandatory check parks the run for the developer (a resume opens a fresh window),
  otherwise the gate runs. The gate itself is unchanged and never passes with an open blocker.
- The final stage runs in the foreground: reviewers (`run_in_background: false`) and the check run go out in **one**
  message, so the turn returns when all are done. A turn that ends with background agents running abandons them after
  about ten minutes in `claude -p` and CI.
- Reviewers are time-boxed (the review phase minutes, `coverage: partial` when they run out) and capped at 40 turns.
  Inside the window blockers are always corrected, majors while the fix phase lasts, minor and info findings stay open
  as notes. After corrections the stale checks and the delta review (blocker/major fixes only) run together.
- `report timing` prints the tail (first INTEGRATING/VERIFYING to COMPLETED) against the budget; new `clock` event.

## [1.10.0] - 2026-11-04

Faster plans: wider agent fan-out in every phase, capped per model, with cheaper models taking the overflow, and less
serial work for the orchestrator. Nothing here was timed on a real long run: `aieos report timing` now shows where
the time goes (queue wait by cause, model use, spill-down, batch verification) so the effect can be measured.

### Changed (parallelism and model caps)

- Per-model caps now cover every agent: task agents, analysts, planners and reviewers. `models.max_concurrent` defaults
  to fable, opus and sonnet 5 each, haiku no cap. `max_parallel_agents` is an overall safety ceiling (default 50,
  maximum 100) that also counts ad-hoc reservations.
- **Spill-down** (`models.spill`): when a family is at its cap, eligible work runs on the next cheaper family instead of
  waiting. Floors: XS, S and M → haiku, L → sonnet, XL waits; repository-analyst → haiku, task-planner and (small,
  non-sensitive scope) code-reviewer → sonnet. P2, critical, recovery work, regulated review, pinned agents and the
  other analysts never spill. Critical-path tasks are placed first, so they get the scarce slots. `enabled: false`
  restores plain waiting.
- `aieos lock reserve --ids A,B,C --agent <type> [--model <m>] [--scope small]` admits ad-hoc agents through the same
  ledger and returns `admitted` (with the model to launch on) and `queued`. `lock list` shows `capacity`.
  `tasks ready|dispatch` report `held_by_model` and `spilled`, and the chosen model is recorded on the lock and the
  `dispatch` event. `tasks dispatch` resolves the model before locking, so `ready` and `dispatch` agree for FAILED tasks.
- Critical-path ranking uses history-calibrated minutes plus ownership-serialization edges instead of fixed weights.
  `plan check` and `autopilot` estimates honour the caps and spill.
- Glob overlap is segment- and extension-aware (`src/**/*.ts` vs `*.tsx`, `docs/**/*.md` vs `*.png`, `*.json` vs `src/**`
  are disjoint), conservatively: only provably disjoint pairs stop serializing tasks. A `FAIL (concurrent)` now needs a
  running task whose files overlap the check's `paths`.

### Added (orchestrator throughput)

- `aieos tasks settle [--dry-run] [--json]`: risk-tiered batch verification. REPORTED tasks of complexity ≤ M that are
  not P2 or critical, have no open recovery item or blocker finding and changed only owned files get one shared
  `check run-many --if-stale` (plus scoped runs) and `task done`; everything else is returned as `needs_attention` for
  the existing diff review and recovery. It never recovers or marks a failing task, and never runs a check the guard
  would ask about.
- `packet_delivery: "pointer"` (default): `tasks dispatch` returns a short `prompt` (claim, then `aieos task packet`)
  instead of the 3 KB packet; `"inline"` keeps the old behaviour. `packet` stays in the JSON.

### Changed (review, verify, planning and analysis)

- Reviews are sized on the pending scope (`config models --review --scope pending`): small, non-sensitive scopes run on
  sonnet. The security review is needed only for sensitive paths, P2 tasks or regulated projects (`review mark --reason
  skipped-low-risk` records a skip; the final security review always runs). Cadence is `review.min_pending` (8) or idle
  slots instead of every ~3 tasks. `review pending --slices N` splits the pending scope into balanced slices, one
  reviewer each; the QA coverage review is per requirement group. Reviewers no longer re-run the tests.
- Planner guidance targets S–M tasks, merges trivial requirements and requires `paths`/`scoped_command` on every
  check. `plan check` warns (advisory) about unscoped checks, more than 40% XS tasks, an XL task on the critical path
  and an estimate over `time_budget_minutes` (default 480), and prints the speculative estimate. Plans of more than 3
  requirements fan out to task planners in groups of 2–4.
- Analysis shards are about 150 files each (up to 16). `aieos analyze needs --kind architecture` skips the architecture
  analyst when `architecture.md` is current (setup records `Analysed commit: <sha>`). Plan-stage baselines use `--if-stale`.
- Autopilot proposals allow 20/30/45 tasks and 240/360/480 minutes (small/medium/large repositories); envelopes approved
  earlier keep their own limits.

### Changed (measurement)

- `report timing` adds model use, spill-down, queue wait by cause (model cap, file ownership) and settle batches.
  New events: `held_by_model`, `blocked_by_overlap`, `spilled`, `settle`. Rotated event logs are kept as
  `events.<n>.jsonl` (up to 10) instead of overwriting `events.1.jsonl`, and timing reads them all.

### Changed (guard: fewer parked steps under autopilot)

- Dependency installs of plain registry names in allowed ecosystems are allowed with an empty allowlist (git/url/file,
  global and sudo installs still park); each is noted in `autopilot-notes.jsonl`.
- `autopilot propose` also allows `docs/**`, root `*.md` and detected root config; `CLAUDE.md` is forbidden.
- Implementers may write logs, build output and gitignored paths; unowned in-envelope paths are an `off_plan` allow.
- Planned manifest, auth and security edits owned by a task are placed by the envelope; `package.json` edits that
  leave the dependency sections alone are no P2 change. A source edit before any plan is a plain deny (no inbox item).
- Owned, clean scripts run without a prompt; `--check`, `-c` and `bun test` are no longer treated as script runs;
  inline writes to literal in-project paths go through the write gate; `git merge|pull --ff-only`, `git stash pop`,
  scoped `tar`/`unzip`, `pkill node`, loopback `curl` are allowed.
- Scoped `rm`, `rimraf` and `git restore` on owned paths, `git branch -d` of a merged branch, `grep -r` of a named
  subdirectory, `.env.example`, `rsync` to local paths and `docker compose config` no longer prompt or park.
- `git_config`, `git_remote` and `replan` join the never list. Short-flag parsing fixed.

## [1.9.1] - 2026-11-03

The plugin can be fetched before any command runs (release tags are created by CI), first contact is guided, and
several 1.9.0 rough edges are fixed.

### Added
- `.github/workflows/release-tags.yml`: creates the annotated tag `v<version>` on the commit where a version lands on
  main (plugin and marketplace versions must match). `workflow_dispatch` with `backfill` = true tags every CHANGELOG
  version that has no tag, on the last commit that carried that version (the parent of the commit that replaced it). Idempotent: never moves or deletes a
  tag. Needs workflow write permission (Settings → Actions → General → Workflow permissions), an assumption that could
  not be verified from the environment that builds the plugin.
- `/ai-eos:decide recommended [permission] [question] [recovery]`: answers every open item with its recommended
  option; never plan, budget or unblock items; items without a recommendation are listed as skipped.
- `/ai-eos:setup --approve-envelope` (typed by the developer, recorded by the prompt hook as a protected intent,
  hash-bound, never available to the model): approves the autopilot envelope in the same turn when it is not wider
  than anything previously approved (the first setup requires an empty dependency allowlist); otherwise setup stops
  with `/ai-eos:decide approve autopilot` as before. The default flow is unchanged.
- First contact: with no workspace the session-start hook tells you to run `/ai-eos:setup`. Setup installs the
  permission allow list once (`aieos config install-settings --check` is read-only) and configures notification
  channels with `aieos notify detect --write` (desktop notifier, or an `AIEOS_NOTIFY_WEBHOOK` environment variable via
  `url_env`); `aieos notify test` sends a test notification; `/ai-eos:status` warns when autopilot is approved but no
  channel is configured.
- CI `validate` asserts the settings template pin equals `v<plugin version>` and that the marketplace and plugin
  versions match; `tests/structure/release-tags.test.mjs` checks the same plus the workflow structure.

### Changed
- macOS self-test jobs are advisory (`continue-on-error`): hosted macOS runners were unavailable for 15+ minutes and
  the job was cancelled. Linux and Windows gate. The self-tests and validate jobs time out after 25 minutes.
- Docs: how the marketplace `ref` pin works, what to do on "ref not found", the release procedure with the
  `release-tags` workflow.

### Fixed
- The settings template pinned `v1.9.0`, a tag that did not exist (only `v1.0.0` was pushed), so new repositories could
  not fetch the plugin. The tag is now created by CI; backfill the older ones once with the workflow.
- `/ai-eos:go` applies `aieos resume --apply` whenever any recovery action is listed, including IN_PROGRESS tasks
  without a lock.
- The run and ship skills no longer tell the orchestrator to hold back agent slots for background reviewers
  (reviewers use reservations, which take no slot).
- Retired approval commands removed from the session-start context, seeded templates, the config schema text and the
  CLAUDE.md snippet; a test keeps them out.

## [1.9.0] - 2026-11-02

Unattended runs need no one at the keyboard: decisions reach you outside the terminal and can be answered from any
session, spending stops at a cap, one inbox covers every worktree, and a nightly live run in CI finds the next prompt.
Plan: `engineering/v1.9-plan.md`.

### Added
- **Notifications** (`ai-eos.config.json → notify`): `channels` of type `command` (payload as JSON on stdin; pipe to
  `ntfy`, `mail`, a chat CLI), `webhook` (POSTs JSON; the URL is read from the environment variable `url_env` names,
  never from the file) or `desktop`; `on` selects `decision`, `blocked`, `completed`, `overdue`, `budget`. Sent by the
  engine when an inbox item opens and when the workflow reaches BLOCKED or COMPLETED; rate-limited, de-duplicated per
  item, and a failing channel is logged, never blocking.
- **Remote answers:** a notification carries a one-time reply code (`D-003 · reply code 7F2K`). Typing
  `/ai-eos:decide D-003 allow 7F2K` in any session attached to the repository (a remote or mobile Claude Code session
  too) records it like a typed answer. The code binds the answer to that notification and expires with it; a wrong or
  expired code is refused. No web endpoint accepts answers.
- **Spending cap:** `budget_usd` (new top-level key; `live.budget_usd` is read as a fallback) is enforced under autopilot from the live view's `usage.json`. At 80 % a `budget`
  notification and `$ 8.1 / 10` in the band; at 100 % `tasks dispatch` returns nothing (`budget reached`), running
  agents finish, and an inbox item of kind `budget` offers `raise <usd>` or `stop`. `plan check` warns when the cost
  estimate (token history per complexity) exceeds the budget. Without usage data the cap only warns.
- `aieos inbox --all-features`: the open items of every registered worktree, marked `[auth] D-002 …`.
  `/ai-eos:status` in the main checkout shows them; the band counts them (`🛎 3 (2 in auth)`). Each item says which
  session answers it.
- `aieos guard explain` shows the autopilot step after the base decision: inside the envelope (allow), never-list
  (ask), one-shot or feature grant (`G-NNN`), or would park (the item it would open). `--json` adds
  `autopilot: { valid, step, category, grant, would_park }`.
- `scheduling: "speculative"` (opt-in): a task whose dependencies are all REPORTED may start before they are
  VERIFIED. If one then fails verification, the dependent is stopped, its owned files are restored and it is
  re-queued (`lock release --reason speculative`). The live view marks such tasks `⚡`; `report timing` shows the time
  saved and lost. New fixture `tests/fixtures/node-chain` (8 tasks, 4-deep chain).
- `.github/workflows/live-proof.yml`: scenario Q nightly and on `workflow_dispatch`, capped with `--max-budget-usd`
  (default $3). Needs the `ANTHROPIC_API_KEY` repository secret (skipped with a notice without it). Uploads
  `results.md` and `Q-report.json`; opens an issue labelled `live-proof` on a failed assertion. It does not gate pull
  requests.
- `.claude-plugin/icon.png` (512 × 512); the validator no longer warns `ICON_MISSING`.

### Changed
- One ask produces one prompt row: the Notification hook skips a prompt a guard line already logged for the same
  tool and command within 10 s (guard lines are `source: 'guard'`), and `report prompts` de-duplicates old logs.
- `lib/policy.mjs` is split into `lib/policy/paths.mjs`, `commands.mjs`, `git.mjs`, `aieos.mjs` (the aieos subcommand
  tables) and `args.mjs`; `policy.mjs` re-exports the same names. A pure move: `tests/unit/policy-split.test.mjs`
  replays 11,160 decisions against a snapshot taken before the split.

### Removed
- The 1.7 typed verbs (`/ai-eos:plan approve`, `/ai-eos:release approve`, `/ai-eos:review accept …`,
  `/ai-eos:verify reopen …`, `/ai-eos:verify unblock …`): the prompt hook records nothing and prints the replacement
  `/ai-eos:decide …` line.

## [1.8.1] - 2026-11-02

Fixes and follow-ups from the first live autopilot proof run (`engineering/validation/evidence/live/run-7-1.8.0-Q-autopilot.md`).

### Added
- `/ai-eos:decide D-NNN allow-similar`: a feature-scoped grant for the same kind of action — the same package
  ecosystem, the same directory, or the same command head — until the workflow is archived. Every use is logged
  (`grant_used` events). It is never offered for never-list categories or forbidden paths.
- `aieos resume [--apply]`: crash recovery. SessionStart records the session in `session.json`. Locks and
  reservations held by agents of a dead session are released and their tasks return to READY. Sessions joined by
  `/clear` or compaction count as one process, so their agents are never released. `/ai-eos:go` runs it before it
  starts.
- `aieos autopilot status` shows `changed_since_approval` with a field-level diff against the approved snapshot.
  `autopilot propose --dry-run` previews a change. A propose that voids the approval says so, and lists the
  changes.
- `/ai-eos:go --stop-after analyze|plan`, `--no-recover`, `--mandatory`; `ship` passes the last two to verification.

### Fixed
- `aieos claim` listed only the fragment for analysts. The architecture analyst therefore never wrote
  `architecture.md`, and the orchestrator promoted it with a shell script, which caused a prompt. `claim` now also
  lists the analyst's own document.
- The stage skills, `go` and `setup` now require Edit/Write for engineering files, never shell scripts. The guard
  cannot see what a script writes: it asks, and under autopilot it parks the call.

### Changed
- The live scenarios A–P use the 1.8 commands: `go --stop-after`, `decide approve plan`, and a bare `go` to resume.
  The preflight uses `/ai-eos:status`. Scenario Q is the autopilot proof.

## [1.8.0] - 2026-11-02

Fewer commands, fewer approvals. `/ai-eos:setup` learns the repository once and proposes an **autopilot envelope**
the developer approves once; from then on every feature is `/ai-eos:go <request>`, a plan inside the envelope is
approved automatically, and what genuinely needs the developer waits in one inbox, answered with `/ai-eos:decide`,
while unrelated work keeps running.

### Added
- **`/ai-eos:setup`**: deep repository analysis (sharded repository analysts and the architecture analyst in one
  message, each on a reserved ID, then `analyze merge`), checks registered with `paths` and `scoped_command`, one
  baseline run (pre-existing failures recorded, not hidden), then `aieos autopilot propose`. It shows the envelope
  summary and stops with `/ai-eos:decide approve autopilot`. Idempotent: re-running refreshes the survey,
  re-proposes the envelope and shows the diff.
- **`/ai-eos:go [request] [--worktree <name>]`**: setup if needed, analysis (`--no-questions`; questions in the
  policy's `questions.ask` categories are parked), plan, `plan check --submit` (automatic approval inside the
  envelope), then run, incremental review, verify, gate and commit (`autopilot.commit`; never push). It continues past
  parked items and ends with one report naming the exact `/ai-eos:decide …` line for each. A bare `/ai-eos:go`
  resumes; `--worktree <name>` starts the feature in its own git worktree.
- **`/ai-eos:decide`**: every human decision in one command: `D-NNN <option>` (inbox), `approve autopilot|plan|release`,
  `accept F-NNN <reason>`, `reopen REC-NNN <reason>`, `unblock <STATE> <reason>`. The prompt hook records it from the
  typed text; the command only reports.
- **Autopilot policy** (`ai-eos.config.json → autopilot`): `enabled`, `allowed_paths`, `forbidden_paths`,
  `p2: { allow, ecosystems, dependency_allowlist }`, `max_tasks`, `max_estimate_minutes`, `recovery: { auto_reopen, auto_replan }`, `commit`,
  `questions.ask`, `summary`, `proposed_from`. Its approval is hash-bound to the block (without `proposed_from` and
  `summary`); any edit voids it. `aieos autopilot propose [--json]` and `aieos autopilot status`.
- **Inbox** (`engineering/.ai-eos/inbox.json`, `aieos inbox [--json]`): parked plans, commands, paths, questions,
  reopens and unblocks, each with options and a recommended one. The scheduler skips only the tasks an open item
  blocks; an answer releases the work.
- Guard asks carry a category tag. Under a valid policy, asks inside the envelope are allowed, never-list asks are
  unchanged, and every other ask is denied with "parked as D-NNN: <reason>".
- Recovery under the policy: `auto_reopen` new budgets on the strongest model, then `auto_replan` of only the failing
  task through the envelope, then `BLOCKED` and parked.
- `aieos report prompts` groups the prompts that still happen by tool, command and tag and suggests allow rules for
  the read-only ones; `aieos config install-settings --auto --apply-suggested` writes them.
- Live view: the band shows `🛎 N decisions` while inbox items are open, the pane lists them with their recommended
  option, and the status line shows `autopilot ✓` or `autopilot ✗`.

### Changed
- **The slash menu is five commands:** `setup`, `go`, `decide`, `status`, `release`. `analyze`, `plan`, `run`,
  `review`, `verify` and `ship` are internal procedures (`user-invocable: false`, no `disable-model-invocation`) that
  `go` loads with the Skill tool; their content is kept. Under a valid policy they ask no questions except through the
  inbox, and `plan` continues when the plan was approved automatically instead of stopping.
- `/ai-eos:status` adds the inbox, `autopilot status` and the envelope summary, and names an open item's
  `/ai-eos:decide …` line as the next command.
- `/ai-eos:release`: approval moves to `/ai-eos:decide approve release` (autopilot never approves a release).
- Agents: a call denied with "parked as D-NNN" is reported as `blocked` with that ID in `blockers`, never worked
  around.
- The `UserPromptExpansion` hook matches `ai-eos:decide` plus the deprecated typed verbs.

### Deprecated
- `/ai-eos:plan approve`, `/ai-eos:release approve`, `/ai-eos:review accept F-NNN <reason>`,
  `/ai-eos:verify reopen REC-NNN <reason>` and `/ai-eos:verify unblock <STATE> <reason>` still work for this release
  and are recorded the same way; use `/ai-eos:decide …`. They are no longer advertised.

### Compatibility
- Without an approved autopilot policy, behaviour is exactly 1.7.0: guard asks stay prompts and the developer
  approves each plan (`/ai-eos:decide approve plan`).

## [1.7.0] - 2026-11-02

Checks were the long pole once agents ran in parallel: each task and every integration round re-ran whole suites
even when a change touched one module. 1.7.0 re-runs only what a change can affect. It also lets several features
run at once, each in its own git worktree, and binds every analyst, planner and reviewer to the ID it writes under.

### Added
- **Impact-based checks:** catalog entries (config `checks[]`, task `validation[]`) may declare `paths` (globs of the
  code the check covers) and `scoped_command` (a command with a `{files}` placeholder). A check with `paths` records
  `paths_fingerprint`; its PASS stays valid for `--if-stale` reuse, `task done` and `gate --complete` while either
  the full or the path fingerprint matches. Checks without `paths` keep the strict full-tree rule.
- `aieos check affected [--task T | --files a,b | --since-pass] [--json]`: the checks whose `paths` meet the changed
  files, plus those with no `paths`; JSON `{ affected, unaffected: [{ check_id, reusable_evidence }], changed_files }`.
- `aieos check run <CHK> --files a,b`: runs `scoped_command` on the given files (shell-quoted; refused without a
  `scoped_command`), evidence `scope: { files }`. `task done` accepts it when the files cover the task's changed
  files under the check's `paths`; `--if-stale` and `gate --complete` never accept scoped evidence.
- Config `impact: { enabled: true }`; `false` restores strict full-tree freshness everywhere.
- **Worktrees:** `aieos worktree new <name> [--base <ref>]` creates a git worktree on branch `ai-eos/<name>`,
  initializes its workspace, copies the shared engineering inputs and registers it in the main checkout's
  `engineering/.ai-eos/worktrees.json`; `aieos worktree list` shows each one's branch, state, progress, ETA and path;
  `aieos worktree remove <name> [--force]` refuses an unfinished, unmerged workflow and never deletes the branch.
  The live view band lists the other features in progress.
- **Ad-hoc reservations:** `aieos lock reserve <ID> --agent <type>` (`REPO-`, `REQAN-`, `ARCHAN-`, `PLANDR-`,
  `REVIEW-`, `SEC-`, `ARCHREV-`, `QAREV-`) records a reservation in `engineering/.ai-eos/adhoc.json`; the agent's
  `aieos claim <ID>` binds its `agent_id`. An analyst or planner may write only the fragment or draft of its own
  bound ID; an unbound one is denied ("run `aieos claim <ID>` first"). Released on SubagentStop, cleared on archive.
  New `reservation` event.

### Changed
- `engineering-planning`, `test-strategy` and `/ai-eos:plan`: declare `paths` for every check and `scoped_command`
  where the runner takes test files (a table of scoped commands per runner in `test-levels-by-stack`).
- `run`, `ship`, `review`, `multi-agent-execution` and its dispatch protocol: a task is verified with
  `check run <CHK> --files <its test files>` when the check has a scoped command, otherwise
  `check run-many … --if-stale`. Integration, `/ai-eos:verify` and `quality-assurance` use
  `check affected --since-pass` to see what must re-run; `run-many --if-stale` reuses path-fresh PASSes, and the
  gate accepts path-fresh PASSes but never scoped runs.
- `/ai-eos:analyze`, `/ai-eos:plan`, `/ai-eos:review`, `/ai-eos:verify`, `/ai-eos:run` and `/ai-eos:ship` reserve
  every ad-hoc agent's ID before the dispatch message, and each prompt starts with the `claim`.
- Agents: `repository-analyst`, `requirement-analyst`, `architecture-analyst` and `task-planner` claim their ID
  first (`requirement-analyst` and `task-planner` gain Bash for that command only); `code-reviewer`,
  `security-engineer` and the `qa-engineer` coverage review claim theirs too.
- `/ai-eos:analyze` offers a worktree when a different feature is requested while one runs; `/ai-eos:status` lists
  the features in other worktrees; `/ai-eos:ship` names `worktree remove` after the merge.
- Docs: developer guide sections Impact-based checks, Worktrees (with what merges cleanly and what is merged by hand)
  and Ad-hoc reservations; new troubleshooting rows.

## [1.6.0] - 2026-11-02

Parallel development everywhere. A 1.5.0 run waited at four barriers: dispatch took whole waves, verification
waited until no agent was editing, review started only after everything was verified, and recovery fixed one
failure at a time. 1.6.0 removes all four, so agent slots stay busy and the critical path sets the wall time,
and keeps the run time in check: estimated before approval, bounded per agent, with security reviewed as it goes.
Every stage fans out, analysis and planning included, and the run reports how parallel each stage really was.

### Added
- **Rolling scheduler** (`scripts/lib/schedule.mjs`): `tasks ready` and `tasks dispatch` take ready tasks from any
  wave, highest critical-path rank first (complexity weight plus the heaviest chain of dependents), skipping a task
  whose `files_owned` overlap a running or already-picked task. JSON gains `scheduling`, `critical_path` and
  `blocked_by_overlap`; each dispatch gains `rank` and `critical`, and so does the `dispatch` event.
- **Rolling verification:** a check run records `concurrent_tasks` (tasks holding a lock when it starts) and a
  `scoped_fingerprint` that leaves their owned files out. `task done` accepts such a PASS (named `concurrent`) while
  nothing outside their ownership has changed.
- **Concurrent FAIL:** a FAIL taken while other tasks ran is marked `concurrent`, printed `FAIL (concurrent)` by
  `check run-many`, opens no recovery item and counts no attempt: re-run it after the listed tasks report.
- **Incremental review:** `aieos review pending|mark|status` and `engineering/.ai-eos/review.json`. During `/ai-eos:run`
  and `/ai-eos:ship` a background `code-reviewer` (`REVIEW-NNN`, one slot) reviews verified tasks every few
  completions; the final review covers only what is still pending. New `review` event.
- **Plan parallelism:** `plan check` prints the critical path, max width and speedup (total weight / critical
  length; `parallelism` in `--json`) and warns about each pair of tasks serialized by an ownership overlap.
- Config keys `scheduling` (`rolling` | `waves`) and `verification` (`rolling` | `wave`), both `rolling` by default.
- **Duration estimate** (`scripts/lib/estimate.mjs`): `plan check` simulates the scheduler and prints
  `estimate: ~1h10m with 7 slots (waves ~2h05m, one agent ~4h30m)` (`estimate` in `--json`). Minutes per complexity
  are the median of past workflows once there are 3 samples, else config `estimates` (`{XS:5,S:10,M:20,L:35,XL:60}`,
  `verify_minutes` 2). New `time_budget_minutes` (default `null`): over it, `plan check` warns and names the
  critical-path tasks to split. Dispatches and the `dispatch` event carry `estimate_ms`.
- **Overdue agents:** a lock running past `overdue_factor` (default 2) × its estimate is `OVERDUE` in `lock list`
  and `overdue[]` in `tasks ready --json`, even while it still writes files. `progress.eta_ms` (state and the
  `progress` event) holds the estimated time left.
- **Incremental security review:** `review pending|mark|status --kind code|security` (default `code`); `review.json`
  keeps one record per kind (an old flat record reads as `code`); the `review` event gains `kind`.
- `parallel_checks: "auto"` (new default) = max(2, min(8, cpus − 1)); a number still wins.
- **Analysis fan-out:** `aieos analyze shards [--max N] [--json]` splits the tracked source tree into shards of similar
  size (default min(`max_parallel_agents` − 2, ceil(files / 300))); `aieos analyze merge [--kind requirements]` merges
  analyst fragments (`engineering/.ai-eos/analysis/<TASK_ID>.md`) between the survey or requirements markers, in
  order, idempotently.
- **Planning fan-out:** new read-only agent `task-planner` (`PLANDR-NNN`, routed like architecture-analyst) drafts one
  requirement group into `engineering/.ai-eos/drafts/<TASK_ID>.json`; `aieos plan merge [--json]` merges the drafts
  into `tasks.json`, refuses duplicate IDs and unresolved dependencies, then runs `plan check`. Policy lets an analyst
  write only its own fragment and a planner only its own draft.
- **Concurrency report:** a `SubagentStart` hook and `subagent-stop` append `agent` start/stop events;
  `aieos report timing` adds a Concurrency per stage table (wall, agent-busy, average and peak agents,
  orchestrator-only time; `concurrency` in `--json`) and flags a stage `serial` when agents averaged below 1.5 or the
  orchestrator worked alone for more than half of it.

### Changed
- `run`, `ship`, `multi-agent-execution` and its dispatch protocol: a rolling loop with no wave barrier. On each
  completion: review the report and diff, `check run-many <its CHKs> --if-stale`, `task done`, `tasks dispatch` again
  to refill the free slots. Integration still runs every mandatory check on a quiet tree.
- `failure-recovery`: failures owned by different tasks with disjoint ownership are corrected in parallel (one
  dispatch message, re-run together with `check run-many`); several failures of one task share one correction.
- `engineering-planning` and `/ai-eos:plan`: plan for width (narrow ownership, split XL tasks on the critical path,
  real dependencies only) and fix the pairs `plan check` reports as serialized; present the estimate, and over
  `time_budget_minutes` split the named tasks before submitting.
- `run`, `ship`, `multi-agent-execution`, `review`: `security-engineer` (`SEC-NNN`) runs in the background beside
  `code-reviewer` on verified batches (`--kind security`, one slot each); the final review gives each reviewer only
  its own pending scope and skips one with nothing pending. An `OVERDUE` agent is inspected (its output, recent
  `tool` events): stuck or looping → stopped, lock released, re-dispatched once with a narrower packet; a second
  overrun blocks it or splits it by re-plan.
- `/ai-eos:status` shows the ETA and overdue tasks.
- `/ai-eos:analyze`: one `repository-analyst` per shard and one `requirement-analyst` per source document (reserved REQ
  ID ranges), all in one message with the architecture analyst, then `analyze merge`; a refresh for a small change
  stays one analyst. The repository and requirement analysts gained a shard/fragment mode.
- `/ai-eos:plan` and `engineering-planning`: a plan of more than about 6 requirements, or several modules, fans out to
  one task planner per requirement group (disjoint task-ID ranges), then `plan merge`, seam fixes and
  `plan check --submit`; small plans are written directly as before.
- Overlapping stages: `/ai-eos:ship` runs the final reviewers in the background while the mandatory checks run;
  `/ai-eos:verify` starts the QA coverage review alongside the checks; `/ai-eos:release` runs the documentation check
  while the release engineer writes the notes.
- `/ai-eos:ship` and `/ai-eos:status --timing` show the concurrency table and explain each `serial` stage and how to
  widen it.
- Live view: the band shows slots in use (`▶ 5/7 slots`) and the time left (`~38m left`); the pane marks
  critical-path tasks `◆`, a concurrent FAIL `✖~` and overdue tasks `⌛` (band too).
- Settings template pins `v1.6.0`.

### Notes
- `scheduling: "waves"` with `verification: "wave"` reproduces 1.5.0 exactly.
- `--if-stale` reuse and `gate --complete` still need a full-tree fingerprint match, so a regression between tasks
  cannot slip through. Evidence recorded by 1.5.0 stays valid: with nothing excluded the fingerprint is unchanged.

## [1.5.0] - 2026-11-02

A live view inside Claude Code: while a workflow runs, a pane beside the transcript and a band above the prompt
show which agent is doing what, how far the run has come and what it has cost. No browser, no extra process.

### Added
- **Live view pane** (`AI-EOS` tab): workflow state, wave n of m, elapsed time, completion bar; one row per task with
  glyph, agent, routed model, elapsed, title, last file written, tool-call count and last tool; footer with waiting
  permission prompts, recovery attempts and the next command. With an agent transcript in view the pane shows that
  agent's card alone. Opens automatically when a workspace is detected (`live.auto_open`).
- **Band above the prompt** on every surface, pane open or closed: spinner, state, bar, one glyph per task of the
  current wave, elapsed, tokens and cost, context-window fill (amber at 70 %, red at 85 %).
- **Step cards** in the transcript on dispatch, verified, failed, blocked and completed (`live.cards`).
- **Token and cost tracking** per workflow, agent, task and phase, written to `engineering/.ai-eos/usage.json` and
  shown by `aieos report timing --tokens`; an optional `live.budget_usd` colours the bar at 80 % of budget.
- `engineering/.ai-eos/events.jsonl`: append-only event log written by the engine and the hooks (state, task, dispatch,
  report, lock, check, recovery, prompt, tool, progress, archive, usage); `aieos events [tail|list]` reads it;
  rotated at 5 MB; ignored by git.
- Progress model: `state.json.progress` (`percent`, weighted by task complexity and state, 100 only at COMPLETED),
  shown by `aieos state get`, `/ai-eos:status` and `progress.md`.
- `/ai-eos-live open|close|toggle`: the pane's slash command.
- `live.*` config keys: `enabled`, `auto_open`, `motion` (`full`, `reduced`, `off`), `cards` (`all`, `milestones`,
  `off`), `notify`, `tick_ms`, `budget_usd`.
- Status line under the prompt (`AI-EOS IN_PROGRESS · 2 running · 62 % · 1 prompt waiting`) and OS notifications
  for a prompt waiting over 10 s, BLOCKED, COMPLETED and DEPLOYED (`live.notify`).

### Changed
- `hooks/hooks.json` now also names a hooks module (`"modules": ["./register.tsx"]`) next to the command hooks.
  The module reads and draws; the command hooks still make every allow/deny decision.
- `aieos state get` shows the progress percent and phase.
- `report timing` reads `events.jsonl` and, with `--tokens`, `usage.json`.
- Settings template pins `v1.5.0`.

### Notes
- The pane docks beside the transcript in fullscreen from 110 columns; narrower, or outside fullscreen, it is drawn
  inline above the prompt. The band is always there.
- A mod written by Claude during a session is loaded only after the person turns mods on for the workspace.
- Nothing in the module can allow or deny a tool call: it never hooks `tool.call`, `tool.check` or `agent.spawn`.
  Under `claude -p` the module loads, draws nothing, and the event log still feeds `report timing`.

## [1.4.0] - 2026-11-01

Built for unattended use in Claude Code's auto mode. An adversarial review of 1.1–1.4 (seven reviewer lenses,
findings verified) closed the guard bypasses listed under Security.

### Security
- A write target the guard cannot resolve (`$VAR`, `$(…)`, after `cd -` or `cd $DIR`) is never auto-allowed: denied
  for agents, asked for the orchestrator. Previously such writes reached outside ownership, `.env` and `.claude/`.
- Writes through a symlink are checked against the real path; `cp -t`, `sort -o`, `curl -o`, `wget -O`, `sponge`
  targets are checked; `… | xargs rm`, `rimraf`, `mv` out of the project ask; inline/heredoc scripts that write
  (`node -e`, `python -c`, `python -` …) are denied for agents and ask for the orchestrator; bulk writers the guard
  cannot enumerate (`git apply|am|cherry-pick|merge|pull|stash pop`, `patch`, `tar x`, `unzip`) likewise.
- The engine auto-allow applies only to a bare `node` from PATH; a wrapped or non-standard invocation of a
  state-changing subcommand asks. `sort -o` after a pipe is not a read-only filter.
- Modified-script rule covers stdin (`node < x.js`), preload flags (`-r`, `--import`), directory entry points, scripts
  in temp directories and case-insensitive paths; test files and validation commands are exempt.

### Added
- `aieos archive`: closes a finished workflow (records copied to `engineering/archive/<workflow_id>/`, verified
  requirements marked `implemented`, workspace reset; repository-level artifacts and the config kept).
  `/ai-eos:analyze` runs it from `COMPLETED`. `implemented`/`verified` requirements are closed for planning.
- `/ai-eos:status`: read-only status command.
- `aieos guard explain <command> | --write <path> [--agent <a>] [--task <T>]`: the guards' decision and reason.
- Modified-script rule: running a file written during the workflow (`node x.js`, `bash x.sh`, `./x.sh` …) asks,
  unless it is a validation command or a test run.
- Plan-definition rule: orchestrator edits to `tasks.json`/`plan.md` while the plan runs ask in every mode.
- Before a plan exists (`ANALYZING`, `PLANNING`), orchestrator source edits ask.
- `guards.concerns = "classifier"`: in auto mode, removal/unplanned-P2/off-plan concerns go to Claude Code's
  classifier (reason passed as context) instead of prompting; governance, plan changes and modified scripts still ask.
- Stale locks: `aieos lock list` reports idle time and `STALE` (`stale_lock_minutes`, default 45);
  `aieos lock release --stale`; status shows it; skills re-dispatch once.
- Task packets include the dependencies' reports (summary, files, handoff, risks).
- `serial: true` on a check (config or task validation; `check add --serial`): runs alone after the parallel batch.
- `plan check` warns when an ownership glob's directory does not exist (typo that would block every edit).
- `commit_on_ship` (default false): `/ai-eos:ship` commits after a passing gate.
- `config install-settings --auto` sets `permissions.defaultMode: "auto"` in user settings.
- `aieos tasks dispatch`: locks every dispatchable task and returns packets and routed models in one call.
- `aieos plan amend <TASK> --add-files …`: widen a task's ownership without a full re-plan (re-approval applies).
- `/ai-eos:analyze --no-questions`; only plan-changing questions are asked otherwise.
- `check run-many` skips checks whose open recovery item waits for an unreported fix task (no burned attempts).
- `/ai-eos:verify reopen|unblock` return the tasks they blocked to READY; a shared check's failure blocks only tasks that ran.
- A late report from a replaced (stale) agent no longer takes over the task.
- Shell writes into build/scratch directories (`dist/`, `coverage/`, `tmp/` …) need no ownership.
- Orchestrator dependency/migration exemptions follow tasks being worked, not every task of the plan.
- Settings template drops bare `Write`/`Edit` and broad `cp`/`mv`/`mkdir`/`touch` allow rules (the guards decide those).
- SessionStart context also on `fork`; recovery-log appends serialized; e2e runner removes its temp projects
  (`AIEOS_E2E_KEEP=1` keeps them).
- `init` ignores runtime churn (`locks.json`, `touched.json`, `prompts.jsonl`, `checkpoints/`, `evidence/logs/`)
  via `engineering/.ai-eos/.gitignore`; evidence JSON and reports stay committed.

### Changed
- Agent files declare `model: inherit`; the orchestrator passes the routed model on every dispatch, so
  `models.enabled: false` really uses the session model.
- Plan coverage (P2 files, planned installs/migrations/deletions) also applies when `require_plan_approval` is false.
- A dispatch after an invalid report or a `failed` report steps the model up one level.
- `checks.md` rendering is serialized (parallel runs could lose a row).
- Settings template: no `ask` rules (they prompt even in auto mode and even when the guard allows) and no wildcard
  interpreter allow rules (auto mode drops them). Pin `v1.4.0`.
- Guard hooks share one evaluation library (`scripts/lib/guardctx.mjs`) with `guard explain`.

### Fixed
- Agent guide listed Write/Edit tools for security-engineer; it has none.

## [1.3.0] - 2026-11-01

### Added
- `/ai-eos:ship`: run → review → corrections → verify in one command after plan approval; resumable; stops only for
  developer decisions; never releases.
- `aieos check run-many <CHK>...` runs checks in parallel (`parallel_checks`, default 4; `--serial`), one evidence
  record per check, in one tool call.
- `--if-stale` on `check run`/`run-many`: reuses the latest PASS when the code fingerprint and command are unchanged,
  no recovery item is open and it ran after the reports of the tasks using it. Skills use it everywhere.
- `files_deleted` per task: deletions the approved plan lists run without a prompt and are shown in `plan.md`;
  other deletions still ask.
- Reviewer models sized by the diff (`aieos config models --review [--base <ref>]`): small diffs without sensitive
  files use `review_small_model` (sonnet); large or sensitive diffs use opus.
- `aieos report timing`: time per workflow stage, per task (agent time, verification wait, routed model), per check,
  and the permission prompts answered (new `Notification` hook logs them).

### Changed
- `/ai-eos:analyze` starts all three analysts in parallel; the repository analyst classifies the request's features
  and the orchestrator maps them to REQ IDs.
- Task packets and engineer agents: run only your own tests while other agents edit; full validation once at the end;
  failures in other agents' files are reported, not debugged.
- The settings template pins the marketplace to the current release tag (`v1.3.0`); a structure test keeps the pin
  equal to the plugin version. Tag the release when it is merged.
- Docs: signed approvals are no longer described as "planned for 1.1".

## [1.2.0] - 2026-11-01

### Added
- Model routing (`scripts/lib/models.mjs`, `models` config): every agent dispatch runs on the model suited to the work.
  code-reviewer, security-engineer and architecture-analyst use opus; requirement/repository analysts and the release
  engineer use sonnet; implementation tasks are routed by complexity (XS haiku, S/M sonnet, L/XL opus); P2 and
  critical tasks get at least opus; each failed correction escalates one step; `regulated` keeps reviews on opus.
- `aieos tasks ready --json` returns `models` per dispatchable task; `aieos task packet --json` returns `model`;
  `aieos config models` prints the routing table.

### Changed
- Agent frontmatter `model` is the per-agent default instead of `inherit`. Set `models.enabled: false` for the old
  behavior (every agent on the session model).
- Planning guidance: complexity now selects the implementing model, so tasks must be sized honestly.

## [1.1.0] - 2026-11-01

### Added
- `auto_allow` config option (default `true`): in a project with a workspace, the guards approve every call they have no
  objection to, so in-plan work runs without permission prompts. Deletions (`rm`, `unlink`, `git rm`, `git branch -d`,
  `find -delete`, dependency removal, destructive migrations) and changes outside the approved plan still ask.
- `aieos config install-settings [--local]`: merges the settings template into `.claude/settings.json` (adds rules only).
- Settings template `permissions.allow` list for read-only, build and test commands of common stacks.
- `plan.md` lists the P2 files each task owns ("Sensitive (P2) changes approved with this plan").
- Live scenario P: runs `/ai-eos:run` and `/ai-eos:verify` with no pre-approved tools and fails on any permission prompt.

### Changed
- Default `max_parallel_agents` is 7 (was 3).
- P2 files a task owns are covered by the plan approval: no second prompt when its agent edits them, or installs
  dependencies / runs migrations its task owns.
- `aieos check run` and `recovery attempt` are auto-allowed when the check comes from the config or approved plan and
  its command passes the guard.
- Engine commands keep their auto-allow when followed by a read-only pipe filter (`| head`, `| jq …`).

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
