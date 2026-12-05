# Developer guide

## A complete run

| Step | You | AI-EOS |
|---|---|---|
| 1 | `/ai-eos:setup` (once per repository) | Initializes `engineering/`, detects the stack, surveys the repository (one repository analyst per shard, plus the architecture analyst, in one message), registers the checks with their `paths` and `scoped_command`, runs their baselines and proposes the autopilot envelope (`aieos autopilot propose`) |
| 2 | Read the envelope summary, then type `/ai-eos:decide approve autopilot` (once) | Hook records the policy approval bound to the hash of the `autopilot` block |
| 3 | `/ai-eos:go FEATURE_REQUEST.md` | Analyses the request (`--no-questions`: defaults recorded, blocking questions parked), plans it (a larger plan through parallel task planners and `aieos plan merge`), `plan check --submit` approves it automatically inside the envelope, then runs the tasks in parallel (critical path first, each verified as it reports), reviews in the background, verifies every mandatory check, recovers failures, passes the gate → `COMPLETED`, and commits (never pushes) |
| 4 | Read the final report; answer anything parked with `/ai-eos:decide D-NNN <option>`, then `/ai-eos:go` | The answer releases the parked work; a bare `/ai-eos:go` resumes where the workflow is |
| 5 | `/ai-eos:release 1.9.1` | Release notes, checklist, rollback plan; release → `AWAITING_APPROVAL` |
| 6 | Read `release-notes.md`, then type `/ai-eos:decide approve release` | Hook records the release approval (autopilot never does) |
| 7 | `/ai-eos:release deploy` | Runs the configured deploy command, which still asks you to confirm |

Without an approved envelope, step 3 stops at the plan (`AWAITING_APPROVAL`): read `engineering/plan.md`, type
`/ai-eos:decide approve plan`, then `/ai-eos:go`; guard asks stay prompts, as in 1.7. You can stop between any steps.
The SessionStart hook restores context in new sessions, and PreCompact checkpoints preserve it across compaction.

## What you approve, and when

- **The autopilot envelope** (`/ai-eos:decide approve autopilot`) once, after `/ai-eos:setup`; again after any edit
  to the `autopilot` block (the edit voids the approval). See [Autopilot](#autopilot-18).
- **Plans** before any implementation, if `require_plan_approval` is true (default): automatic for a plan inside the
  approved envelope (source `autopilot`); otherwise parked as `D-NNN` (`/ai-eos:decide D-NNN <option>`), or, with
  no valid policy, `/ai-eos:decide approve plan`.
- **Releases** (`/ai-eos:decide approve release`) before any deployment. This is always required.
- **P2 changes** are approved with the plan when a task owns them (`plan.md` lists them). During execution, asks
  inside the envelope are allowed; others are parked in the inbox (without a valid policy you are asked for deletions
  and changes outside the approved plan; see [security](security.md)).
- **Waivers and integration** are always yours. `/ai-eos:decide waive <category> <reason>` waives a mandatory check
  category (the model cannot record `NOT APPLICABLE` for one), and `aieos integrate accept <file>… --reason <text>`
  accepts a changed file that no agent report names. Autopilot never decides either.
- **Recovery decisions** (typed by you; the model cannot trigger them):
  `/ai-eos:decide reopen REC-NNN <reason>` (new attempt budget for a BLOCKED failure),
  `/ai-eos:decide unblock RECOVERING|PLANNING|ANALYZING <reason>` (leave BLOCKED),
  `/ai-eos:decide accept F-NNN <reason>` (accept a finding as a known risk).

The 1.7 typed verbs (`/ai-eos:plan approve`, `/ai-eos:release approve`, `/ai-eos:review accept …`,
`/ai-eos:verify reopen …`, `/ai-eos:verify unblock …`) are retired in 1.9: the hook records nothing and prints the
`/ai-eos:decide …` line to type instead.

Away from the terminal, decisions reach you through `notify` and can be answered from any session with the reply
code, see [Unattended operation](#unattended-operation-19).

## The next feature

A workflow ends `COMPLETED`. Type `/ai-eos:go <next request>`: its analysis runs `aieos archive` first, which copies
every record of the finished workflow (plan, evidence, logs, reports, approvals, state) to
`engineering/archive/<workflow_id>/`, marks the requirements it verified `implemented` (closed: new work needs new
`REQ-` IDs), resets the workflow-specific artifacts, and keeps `requirements.md`, `repo-analysis.md`,
`architecture.md`, `risks.md`, `decisions.md` and the config with its checks and envelope. The autopilot approval is
not workflow-specific: it stays valid while the block is unchanged. `aieos archive --force --reason "<why>"` closes
an unfinished one. `aieos archive` refuses a COMPLETED workflow whose completion gate fails now (code or evidence changed
after completion): fix it, or use `--force --reason`. The archive keeps the archived `.gitignore` (runtime files stay
ignored), skips snapshot directories and can be run again after an interrupted attempt. Re-run `/ai-eos:setup` after big structural changes (new modules, a new ecosystem): it refreshes
the survey and re-proposes the envelope, showing the diff.

To build a second feature **while** the first is still running, do not re-analyze: `/ai-eos:go --worktree <name>
<request>` opens it in its own git worktree (`aieos worktree new <name>`, see [Worktrees](#worktrees-17)). Each
worktree runs its own workflow.

`/ai-eos:status` shows where everything stands at any time; `aieos report timing` shows where the time went
(`--tokens` adds tokens and cost); `aieos guard explain <command>` explains a permission decision (since 1.9 with the
autopilot step: inside the envelope, never-list, a grant `G-NNN`, or the item it would park). While a run is on,
the live view (pane and band, `/ai-eos-live`) shows the same without a command.

## The `aieos` CLI

Path: printed in each session's AI-EOS context (`node "<plugin>/scripts/aieos.mjs"`). Add `--json` for machine output.
Exit codes: `0` ok · `1` rule violation / gate unmet · `2` usage or internal error. Since 2.0 an unknown flag exits `2`
(with a suggestion when a close flag exists), and a value flag followed by another flag (`--reason --force`) is a usage
error. A command that has flags of its own, such as `guard explain`, takes them before `--`. `aieos --version` (or
`aieos version`) prints the engine version. New flags must be registered in `BOOLEAN_FLAGS` or `VALUE_FLAGS` at the top
of `scripts/lib/cli.mjs`.

| Area | Commands |
|---|---|
| Added in 2.0 | `doctor [--repair] [--json]` (diagnose a workspace that will not load; works without a valid workspace) · `migrate [--dry-run] [--json]` (upgrade older `schema_version` files) · `--version` · `task revert <TASK> [--dry-run] [--undo]` · `integrate accept <file>… --reason <text>` · `integrate check` (exit 1 on unreported files) · `lock sweep` (drop locks of finished tasks) · `tasks dispatch` also returns `relaunch[]` and `zombies[]` · `archive` refuses a failing COMPLETED workflow without `--force --reason` · `/ai-eos:decide waive <category> <reason>` (below) |
| Added in 1.9.1 | `notify detect [--write] [--json]` (find a desktop notifier or an `AIEOS_NOTIFY_WEBHOOK` environment variable and, with `--write`, record it in `notify.channels`) · `notify test` (send a test notification through every channel) · `config install-settings --check` (read-only: is the permission allow list installed?) · `/ai-eos:setup --approve-envelope` and `/ai-eos:decide recommended …` (below) |
| Added in 1.9 | `inbox --all-features [--json]` (open items of every worktree, `[auth] D-002 …`) · `guard explain` shows the autopilot step (`--json`: `autopilot: { valid, step, category, grant, would_park }`) · `tasks dispatch` refuses at `budget_usd` (`budget reached`) · `lock release <T> --reason speculative` · `report timing` shows speculative time saved and lost |
| Added in 1.8 | `autopilot evaluate [--json]` (is the current plan inside the envelope, and why not) · `autopilot replan <TASK> --reason <text>` (spend one `auto_replan` of that task, or park it) · `autopilot propose [--json]` (derive the envelope from the analysis into `ai-eos.config.json → autopilot`; shows the diff) · `autopilot status [--json]` (valid, invalid with the reason, or absent) · `inbox [--json]` (open and answered decisions) · `plan check --submit` approves automatically inside a valid envelope or parks `D-NNN` · `report prompts [--json]` (prompts by tool, command and tag, with suggested allow rules) · `config install-settings --auto --apply-suggested` |
| Added in 1.7 | `check affected [--task T \| --files a,b \| --since-pass] [--json]` · `check run <CHK> --files a,b` (scoped run) · `worktree new <name> [--base <ref>] [--json]` · `worktree list [--json]` · `worktree remove <name> [--force]` · `lock reserve <ID> --agent <type>` (ad-hoc reservation; `claim <ID>` binds it) |
| Added in 1.6 | `analyze shards [--max N] [--json]` · `analyze merge [--kind survey\|requirements] [--json]` · `plan merge [--json]`; `report timing` adds Concurrency per stage; `review [pending] [--kind code\|security] [--json]` · `review mark <TASK...> [--kind code\|security] [--reviewer REVIEW-NNN]` (orchestrator only) · `review status [--kind …]`; `tasks ready\|dispatch` report `critical_path`, `blocked_by_overlap`, `rank`, `overdue`, `estimate_ms`; `plan check` reports parallelism and the estimate; `lock list` marks `OVERDUE` |
| Added in 1.1–1.5 | `tasks dispatch`, `check run-many … --if-stale`, `config models [--review]`, `config install-settings [--local] [--auto]`, `report timing [--tokens]`, `archive`, `guard explain`, `lock release --stale`, `plan amend`, `events [tail\|list]` |
| Workspace | `init` · `doctor` · `migrate` · `version` · `state get` · `state set <STATE> --reason` · `config validate` · `config settings-template` |
| Analysis | `detect` · `trace` · `scan secrets [--fail-on-findings]` |
| Planning | `plan check [--submit]` · `plan render` · `plan hash` · `tasks ready` · `tasks waves` |
| Execution | `lock acquire\|release <T>` · `lock list` · `lock sweep` · `claim <T>` · `task packet\|show\|done\|revert <T>` · `task set <T> READY\|BLOCKED\|PENDING --reason` · `report validate <file>` · `integrate check\|accept` |
| Quality | `check list` · `check run <CHK>` · `check record <CHK> --verdict "NOT APPLICABLE"\|SKIPPED\|BLOCKED --reason [--category]` (`NOT APPLICABLE` is refused for a category in `mandatory_categories`; the developer waives it with `/ai-eos:decide waive`) · `check add <CHK> --name --command --category [--mandatory] [--req]` · `gate [--for release] [--complete]` |
| Recovery | `recovery open --check <CHK> --category <c>` · `recovery note <REC> --root-cause --correction` · `recovery attempt <REC>` · `recovery list` · `finding add\|resolve\|list` |
| Release | `release prepare --version <v>` · `release status` · `release mark-deployed` · `release mark-validated` · `approval status [plan\|release]` |
| Context | `checkpoint` · `completion-report` |

Built-in checks can be written as `aieos <args>` in shared config (for example `aieos scan secrets --fail-on-findings`).
They resolve to each developer's installed copy at run time.

## Autopilot (1.8)

Autopilot replaces per-plan approvals and in-run prompts with one envelope the developer approves once. Without an
approved envelope, nothing changes from 1.7.

### The envelope

`/ai-eos:setup` runs `aieos autopilot propose`, which derives the envelope from the survey and the shards and writes
it to `engineering/ai-eos.config.json → autopilot`, under `proposed_from: <analysis sha>`:

| Field | Meaning | Proposed from |
|---|---|---|
| `allowed_paths` | Globs a plan's `files_owned` must stay inside (`src/**`, `tests/**`) | the source and test modules the survey and shards found |
| `forbidden_paths` | Globs no plan may touch: CI and infra (`.github/**`, `infra/**`, `deploy/**`, `terraform/**`, `k8s/**`, `Dockerfile*`), migrations, lockfiles edited only through the package manager, vendored and generated code | the survey's CI, deployment, data and generated-code sections |
| `enabled` | `false` switches autopilot off without removing the envelope (1.7 behaviour) | `true` |
| `p2.allow`, `p2.ecosystems` | P2 kinds allowed inside the envelope (`dependency_add`) and the ecosystems it applies to (`npm`, `pypi`, …) | `aieos detect` and the survey |
| `p2.dependency_allowlist` | Package name patterns (globs) that may be added without parking; starts empty | (empty) |
| `max_tasks`, `max_estimate_minutes` | Plan size and the rolling estimate a plan may reach (20 tasks / 240 minutes for a small repository, 45 / 480 for a large one; an envelope approved earlier keeps its own limits) | shard file counts |
| `recovery` | `{ auto_reopen: 1, auto_replan: 1 }`: budgets autopilot may use after the attempt limit | default |
| `commit` | Commit after a passing gate (`true`); never push | default |
| `questions.ask` | Question categories that still reach the developer, through the inbox: `security`, `data_loss`, `scope_conflict` | default |
| `summary` | One line per rule: why it is there and the evidence (file or survey section) | the analysis |

Re-running `/ai-eos:setup` re-proposes the envelope and shows the diff. Review it in the config; you may narrow or
widen it by hand.

### Approval

The approval has two phases. `aieos autopilot propose` writes the envelope and prints it; it never approves. With
`/ai-eos:setup --approve-envelope` it also stores the hash of the envelope it printed. Only your typed `/ai-eos:go` or
`/ai-eos:decide approve autopilot` then approves exactly that envelope (within 30 minutes, in the same session, and only
while the block is unchanged and not wider than the derived defaults). `/ai-eos:go` is a typed trigger of the prompt
hook for this reason. The unused `human-cli` approval source is gone.

`/ai-eos:decide approve autopilot`, typed by you, is recorded by the prompt hook and bound to the canonical JSON of
the `autopilot` block (without `proposed_from` and `summary`). Any change to the block voids it. There is no CLI path
to the approval and the hook acts only on typed input, so the model cannot record one. `aieos autopilot status`
reports `valid`, `invalid` with the reason (for example "the block changed since the approval"), or `absent`; the
live view status line shows `autopilot ✓` or `autopilot ✗`.

### What a valid policy changes

- **Plans.** `plan check --submit` evaluates the plan against the envelope: its task count and rolling estimate are
  within the limits; every `files_owned` glob is inside `allowed_paths` and overlaps no `forbidden_paths`; its P2
  kinds are allowed; it deletes only owned files; it touches no governance file; it has no open question in a
  `questions.ask` category. Inside → a plan approval with source `autopilot`, hash-bound to the plan like yours, and
  `READY`. Outside → inbox item `D-NNN` (kind `plan`) with the reasons.
- **Guard asks.** Every ask carries a tag. Inside the envelope (`off_plan` inside `allowed_paths`, `removal` of owned
  files, `p2:dependency_add` matching the allowlist in an allowed ecosystem) → allowed. Never-list → unchanged.
  Anything else → **parked**: the call is denied with "parked as D-NNN: <reason>", the item goes to the inbox, and the
  subagent reports `blocked` with that ID.
- **Questions.** `/ai-eos:go` analyses with `--no-questions`: every question gets a recorded default, except those in
  `questions.ask`, which park the plan.
- **Recovery budgets.** At the attempt limit the engine grants `auto_reopen` new budgets (strongest model, recorded as
  `autopilot`); then `auto_replan` lets the orchestrator re-plan only that task (split or narrow it) and re-submit it
  through the envelope. After that the item is `BLOCKED` and parked.

### The never-list

Hard-coded, not configurable: secrets, engine records and policy files, governance files, `git push`, history
rewrites, deploy, release approval, risk acceptance, unblock, writes outside the project or into sibling worktrees,
and unresolvable targets. Autopilot never allows or decides any of them; they behave exactly as in 1.7. See
[governance](governance.md#autopilot).

### The inbox

`engineering/.ai-eos/inbox.json`, read with `aieos inbox [--json]`, `/ai-eos:status` or the live view (`🛎 2
decisions`). Each item is `{ id, kind, summary, detail, options[], recommended, blocks[], created_at, status, answer }`.
The scheduler skips only the tasks an open item blocks; the rest keep running. An answer releases its work: a plan
approval, a one-shot allow for the exact command or path, a question answer written to `requirements.md`, a reopen or
an unblock. An answer given while the workflow is not running (for example AWAITING_APPROVAL) frees its BLOCKED tasks
when the workflow is runnable again, unless one of them moved in between, another open item still holds it, or an
answer refused the work. The completion gate fails while an open item holds back a planned task (or is a `waiver`
question, which holds the whole plan); open items that block nothing are a note. `/ai-eos:go` ends every turn with
one report listing the open items and the exact line to type.

### `/ai-eos:decide` grammar

| Typed | Effect |
|---|---|
| `/ai-eos:decide D-NNN <option> [D-NNN <option> …]` | answers inbox items with one of their `options[]`: `allow`/`deny` (a parked call), `approve`/`reject` (a plan), `reopen`/`leave` (recovery), `unblock`/`leave`, `raise <usd>`/`stop` (a budget item, 1.9), or free text (a question) |
| `/ai-eos:decide D-NNN <option> <CODE>` | the same answer with the reply code from a notification (1.9), typed in any session attached to the repository |
| `/ai-eos:decide approve autopilot` | approves the current `autopilot` block |
| `/ai-eos:decide recommended [permission] [question] [recovery]` | (1.9.1) answers every open item with its recommended option, optionally only the named kinds; never plan, budget or unblock items; items without a recommendation are listed as skipped |
| `/ai-eos:setup --approve-envelope` | (1.9.1) approves the autopilot envelope in the same turn when it is not wider than anything previously approved (the first setup needs an empty dependency allowlist); otherwise setup stops with `/ai-eos:decide approve autopilot` as before. See [governance](governance.md#approving-the-envelope-in-one-step-191) |
| `/ai-eos:decide approve plan` | approves the current plan (needed only without a valid policy, or instead of a parked plan item) |
| `/ai-eos:decide approve release` | approves the prepared release |
| `/ai-eos:decide accept F-NNN <reason>` | accepts a finding as a known risk |
| `/ai-eos:decide reopen REC-NNN <reason>` | new attempt budget for a blocked recovery item |
| `/ai-eos:decide unblock RECOVERING\|PLANNING\|ANALYZING <reason>` | leaves `BLOCKED` |
| `/ai-eos:decide waive <category> <reason>` | (2.0) waives a mandatory check category: records evidence `CHK-WAIVER-<CATEGORY>` (`recorded_by: "aieos human waiver"`, `waived_by`) with a reason of at least 5 characters. Autopilot never waives |

### Prompts that still happen

`aieos report prompts [--json]` groups `engineering/.ai-eos/prompts.jsonl` by tool, command and tag and suggests
Claude Code allow rules for the read-only ones. `aieos config install-settings --auto --apply-suggested` writes those
rules into your settings, only when you run it.

## Unattended operation (1.9)

### Notifications

```json
"notify": {
  "channels": [
    { "type": "command", "run": "ntfy publish my-topic" },
    { "type": "webhook", "url_env": "AIEOS_WEBHOOK_URL" },
    { "type": "desktop" }
  ],
  "on": ["decision", "blocked", "completed", "overdue", "budget"]
}
```

- `command` (the portable default) gets the payload as JSON on stdin: pipe it to `ntfy`, `mail`, a chat CLI or a
  phone app. `webhook` POSTs the JSON to the URL in the environment variable `url_env` names; the URL is a secret and
  never goes in the config file.
- The engine sends when an inbox item opens and when the workflow reaches BLOCKED or COMPLETED. Sends are
  rate-limited and de-duplicated per item; a failing channel is logged and never blocks the run.

### First contact and notification channels (1.9.1)

With no workspace the session-start hook tells you to run `/ai-eos:setup`. Setup installs the permission allow list
once (one governance prompt; `aieos config install-settings --check` is read-only) and configures notification
channels with `aieos notify detect --write`: a desktop notifier, or an `AIEOS_NOTIFY_WEBHOOK` environment variable
through `url_env`. `aieos notify test` sends a test notification, and `/ai-eos:status` warns when autopilot is
approved but no channel is configured.

### Answering remotely

A decision notification carries a one-time reply code: `D-003 · reply code 7F2K`. Type
`/ai-eos:decide D-003 allow 7F2K` in any Claude Code session attached to the repository, including a remote or mobile
session. The code binds the answer to that notification and expires with it; a wrong or expired code is refused. It
adds proof of intent, not authority: the answer is still typed input recorded by the prompt hook. Nothing hosts a web
endpoint that accepts answers.

### Spending cap

`budget_usd` (top-level, USD per workflow; `budget_usd` from 1.5–1.8 is read as a fallback) is enforced under autopilot. The engine reads the live
view's `usage.json`:

- at 80 %: a `budget` notification, and the band shows `$ 8.1 / 10`;
- at 100 %: `tasks dispatch` returns nothing with the reason `budget reached`, running agents finish, and an inbox
  item of kind `budget` waits: `/ai-eos:decide D-NNN raise 20` (new cap in USD) or `/ai-eos:decide D-NNN stop`.

`plan check` warns when the cost estimate (token history per complexity, like the time estimate) exceeds the budget.
`usage.json` exists only while Claude Code runs the live view module, so without usage data the cap only warns.

### One inbox across worktrees

`aieos inbox --all-features` reads the worktree registry and lists every feature's open items, marked
`[auth] D-002 …`. `/ai-eos:status` in the main checkout shows them, and the band counts them (`🛎 3 (2 in auth)`).
Answers stay per worktree: each item says which session answers it, and its reply code names the worktree.

## Parallel execution (1.6)

These config keys in `engineering/ai-eos.config.json` decide how much runs at once and how long it may take:

| Key | Default | Effect |
|---|---|---|
| `max_parallel_agents` | `50` | Overall ceiling on agents running at once (max 100): task agents, analysts, planners and reviewers, counting ad-hoc reservations. The per-model caps `models.max_concurrent` (fable, opus, sonnet 5 each; haiku none) normally bind first. A task whose family is full spills down to the next cheaper family (`models.spill`: floors XS/S/M → haiku, L → sonnet, XL waits; never P2, critical or recovery work), so cheap models fill the slots |
| `scheduling` | `"rolling"` | `rolling`: `tasks ready`/`dispatch` take ready tasks from **any** wave, highest critical-path rank first, skipping one whose `files_owned` overlap a running or already-picked task (listed in `blocked_by_overlap`). `waves`: only the first wave with a ready task, as in 1.5. `speculative` (1.9, opt-in): like `rolling`, and a task whose dependencies are all REPORTED (not yet VERIFIED) may start; if a dependency then fails verification, the dependent is stopped, its owned files restored and it is re-queued. Marked `⚡` in the live view; `report timing` shows time saved and lost |
| `verification` | `"rolling"` | `rolling`: each task is verified as it reports, while others still run. `wave`: verify only when no lock is held, as in 1.5 |
| `parallel_checks` | `"auto"` | Checks `check run-many` runs at once: `auto` = max(2, min(8, cpus − 1)); a number wins |
| `estimates` | `{XS:5,S:10,M:20,L:35,XL:60}` | Minutes per complexity until 3 past samples exist; `verify_minutes` (default 2) is added per task |
| `time_budget_minutes` | `480` | When the estimate exceeds it, `plan check` warns and names the critical-path tasks to split (`null` = the default) |
| `packet_delivery` | `"pointer"` | `tasks dispatch` returns a short `prompt` (claim, then `aieos task packet <ID>`); `"inline"` makes the full packet the prompt. `packet` stays in the JSON either way |
| `review.min_pending` | `8` | Incremental review cadence: due once this many VERIFIED tasks await review |
| `verify_budget_minutes` | `20` | The final review and verification window (below). `0` = no deadline |
| `overdue_factor` | `2` | A lock running longer than this × its task's estimate is `OVERDUE` |

**Critical path.** A task's rank is its complexity weight (XS 1, S 2, M 3, L 5, XL 8) plus the heaviest chain of
tasks that depend on it. `tasks dispatch --json` returns `rank` and `critical` per dispatch; the `dispatch` event
carries both and `scheduling`. `plan check` prints one parallelism line (tasks, waves, max width, critical path
length, speedup = total weight / critical length; `parallelism` in `--json`) and warns about each pair of tasks
serialized by an ownership overlap, naming the globs.

**Estimate.** `plan check` simulates the scheduler (critical path first, ownership overlap, slots; a barrier per
wave in waves mode) and prints `estimate: ~1h10m with 7 slots (waves ~2h05m, one agent ~4h30m)`; `--json` has
`estimate: { rolling_ms, waves_ms, serial_ms, minutes_per_complexity, source: "history" | "defaults", samples }`.
Minutes per complexity are the median `started_at → REPORTED` of earlier workflows (the archive plus the current one)
once there are 3 samples, so estimates calibrate as you use AI-EOS. `tasks dispatch --json` and the `dispatch` event
carry `estimate_ms` per task. While a run is on, `progress.eta_ms` in `state.json` (and the `progress` event) is the
simulated time left from the current states and running locks.

**Overdue agents.** A lock past `overdue_factor` × its estimate is `overdue` even while the agent still writes files
(`STALE` is unchanged: no file activity for `stale_lock_minutes`). `lock list` prints `OVERDUE`, `tasks ready --json`
lists `overdue: [task_id]`. The orchestrator then reads the agent's output and recent `tool` events; a stuck or looping
agent is stopped, its lock released and the task re-dispatched once with a narrower packet; a second overrun blocks
it or splits it by re-plan.

**Rolling verification.** A check run records `concurrent_tasks`, the tasks holding a lock when it started. When
there are any, the evidence also stores `scoped_fingerprint`, the tree fingerprint with their `files_owned` left
out (`excluded_owned`); `tree_fingerprint` stays the full one. `task done` accepts a PASS when the full fingerprint
matches, or when the scoped one matches the current tree with the same files excluded; the output then names the
evidence `concurrent`. The "predates the agent's report" rule is unchanged. A FAIL with concurrent tasks may be
caused by their half-finished work: it is marked `concurrent: true`, prints `FAIL (concurrent)` in `check run-many`,
opens no recovery item and counts no attempt ("FAIL while T1, T2 were running: re-run after they report"). It still
counts as not ok. `--if-stale` reuse and `gate --complete` never accept the scoped fingerprint (`--if-stale` needs the full one or a
path-fresh PASS for a check with `paths`; the final gate needs the full one), and integration runs every
mandatory check with no lock held, so a regression between tasks cannot slip through.

**Incremental review.** Two kinds, `--kind code` (default) and `--kind security`, tracked separately.
`aieos review pending` (the default subcommand) lists VERIFIED tasks whose touched files
(the merge-base diff plus untracked files, matched against ownership and the report's `files_created`/
`files_modified`) were never reviewed for that kind or changed since their last review, and changed files no task owns:
`{ pending: [{ task_id, agent, files, reason: "never reviewed" | "changed since review" }], unowned: [path] }`.
`review status` prints `{ verified, reviewed, pending, unowned, pending_tasks, skipped, min_pending, due }`. During a run (`/ai-eos:go`), once `review pending`
reports `due` (8 or more VERIFIED tasks pending, `review.min_pending`) or slots would sit idle, the orchestrator dispatches `code-reviewer` (`REVIEW-NNN`, `--kind code`) and `security-engineer` (`SEC-NNN`,
`--kind security`) in the background on their lists, reserved through the capacity ledger (`lock reserve --ids …`, model returned), then
`aieos review mark <TASK...> --kind code|security --reviewer …` records `engineering/.ai-eos/review.json`
(`{ tasks: { T: { code: { fingerprint, reviewed_at, reviewer }, security: { … } } } }`, committed; an old flat record
reads as `code`) and emits a `review` event. `mark` accepts
only VERIFIED tasks and is all-or-nothing: one ineligible task refuses the whole call. The final review stage covers only what is still
pending, each reviewer on its own kind, and a reviewer with nothing pending is skipped. `review pending` and `review status` are read-only and open to
subagents; `review mark` is denied to them. `archive` keeps `review.json` in the archive and resets it.

**Analysis fan-out.** `aieos analyze shards [--max N] --json` splits the tracked source tree (`git ls-files`, else a
walk; `engineering/` and build-artifact directories excluded) into at most N shards of similar file counts by top-level
directory, splitting a dominant directory one level deeper: `{ files, shards: [{ id: "S1", globs, files }] }`.
Default N = min(16, ceil(files / 150)), at least 1 (`AIEOS_MAX_SHARDS` changes the 16). `/ai-eos:setup` and the analysis of `/ai-eos:go` dispatch one
`repository-analyst` per shard (`REPO-NNN`, consecutive) in the same message as the requirement and architecture
analysts; each writes only its fragment `engineering/.ai-eos/analysis/<TASK_ID>.md` (policy-enforced). `aieos analyze
merge` replaces the region between `<!-- ai-eos:survey:start -->` and `<!-- ai-eos:survey:end -->` in
`repo-analysis.md` with the fragments in shard order (markers appended when missing); it is idempotent. Several
requirement sources get one `requirement-analyst` each, with a reserved REQ ID range (`REQ-100…199`, `REQ-200…299`);
`aieos analyze merge --kind requirements` merges their fragments into `requirements.md` between
`<!-- ai-eos:requirements:start -->` and `<!-- ai-eos:requirements:end -->`. A refresh of an earlier survey for a
small change stays one analyst. Fragments are ordered by task ID, so `REPO-` numbers follow shard order. `archive`
keeps `analysis/` and `drafts/` in the archive and resets them.

**Planning fan-out.** A plan of more than 3 requirements (groups of 2–4), or one spanning several modules, is drafted by
`task-planner` agents (read-only; `PLANDR-NNN`), one per requirement group, dispatched in one message with the
group's REQ IDs, the survey, a task-ID range (`BE-100…199`) and the other groups' names for cross-group
dependencies. Each writes only `engineering/.ai-eos/drafts/<TASK_ID>.json` = `{ "tasks": [ … ] }` (task schema;
`depends_on` may name other groups' tasks). `aieos plan merge` merges every draft into `tasks.json`, keeps tasks
already there, refuses duplicate task IDs (listed) and `depends_on` that resolve nowhere, then runs `plan check` and
prints its result (errors, overlaps, parallelism, estimate). The orchestrator fixes cross-group seams and overlaps,
then `plan check --submit`. Small plans are written by the orchestrator directly.

**Overlapping stages.** `/ai-eos:go` (its ship stage) starts the final reviewers in the background and runs the mandatory
`check run-many` at the same time (reviewers write no code); corrections after their findings are re-checked with
`--if-stale`. The verify stage starts the `qa-engineer` coverage review in the background before the checks.
`/ai-eos:release` runs the documentation check while `release-engineer` writes the notes.

**Concurrency report.** The SubagentStart and SubagentStop hooks append `agent` events for AI-EOS agents (never
blocking). `aieos report timing` adds a **Concurrency per stage** table: wall time, agent-busy time, average and peak
agents running, and orchestrator-only time (stage time with no agent running). A stage that dispatched agents but
averaged below 1.5 running, or spent more than 50 % orchestrator-only, is flagged `serial`. JSON: `concurrency: {
STAGE: { wall_ms, agent_ms, avg, peak, solo_ms, flag } }`. `/ai-eos:go` and `/ai-eos:status --timing` explain
each `serial` stage and how to widen it.

**Recovery in parallel.** Failures owned by different tasks with disjoint ownership are corrected at once (one
recovery item each, one dispatch message); several failures of one task share one correction dispatch.

### Speed levers (1.10)

What decides how long a plan takes, and where to turn it:

| Lever | Where | Effect |
|---|---|---|
| Per-model caps | `models.max_concurrent` (fable, opus, sonnet 5; haiku none) | Bounds spend per family across every phase; the ceiling is `max_parallel_agents` (50) |
| Spill-down | `models.spill` (`enabled`, `floor_by_complexity`, `floor_by_agent`) | A full family hands eligible work to the next cheaper one instead of queueing; `report timing` counts it. Turn it off to wait for the stronger model |
| Batch verification | `aieos tasks settle` | One shared check run and `task done` for low-risk REPORTED tasks, in a background batch by default (`settle.*`); checks with `test_glob` run only the mapped tests; the orchestrator reads diffs only for `needs_attention` |
| Pointer prompts | `packet_delivery` | The orchestrator emits a few lines per dispatch instead of the whole packet |
| Scoped checks | `paths` and `scoped_command` on every check | Integration, gate and recovery reuse path-fresh PASSes instead of rerunning the whole command |
| Task shape | planner guidance, `plan check` warnings | Fewer, S–M, independent tasks; narrow `files_owned`; no XL on the critical path |
| Review tiering | `review.min_pending`, `review pending --scope/--slices` | Sonnet for small non-sensitive scopes, security review only where it matters, parallel slices |
| Verify clock | `verify_budget_minutes`, `aieos review clock` | The final review, checks, corrections and gate run in one 20 minute window; reviewers and checks go out in one foreground message and are time-boxed |
| Speculative scheduling | `scheduling: "speculative"` (opt-in) | Starts dependents on REPORTED dependencies; `plan check` prints its estimate |
| Autopilot envelope | `autopilot.max_tasks`, `max_estimate_minutes` | Plans inside it are approved without waiting for you |

**The verify clock (1.10.1).** From the end of implementation to a passing gate the run has `verify_budget_minutes`
(default 20) split into three phases: **review** (35 %: reviewers report, a partial report is fine, the mandatory checks
run in the same message), **fix** (30 %: confirmed blockers always, confirmed majors while this phase lasts; minor and info
findings stay open as notes) and **verify** (35 %: stale checks and the delta review together, then the gate).
`aieos review clock --start` begins it (stored in `engineering/.ai-eos/verify-clock.json`, so a compacted conversation or
a resume reads the same start), `aieos review clock` shows the phase, `aieos review clock --park --reason "<what is
open>"` parks it. At expiry nothing new starts; a run with a blocker still open or a mandatory check still failing parks
for the developer and `/ai-eos:go` opens a fresh window; otherwise the gate runs and the report lists unfixed majors,
minor findings and partial reviews. The gate keeps its rule: it never passes with an open blocker. Reviewers and checks
run in the **foreground** in one message: in non-interactive runs (`claude -p`, CI) a turn that ends with background
agents running abandons them after about ten minutes (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`), which cost one measured
run about 14 minutes plus a repeated review. `aieos report timing` prints the tail against the budget.

Measure before and after with `aieos report timing`: the capacity block lists model use, spill-down and how long ready
tasks waited (model cap vs file ownership); the concurrency table shows which stage ran serially.

## Evidence and the final gate (2.0)

- **Who may record what.** A PASS counts at the gate only when its record has `recorded_by: "aieos check run"`, a tree
  fingerprint and, while the log file exists, a `log_sha256` that still matches the log. A hand-written PASS, or one
  whose log was edited, is refused with the reason. `aieos check record … NOT APPLICABLE` is refused for a category in
  `mandatory_categories`; only the developer waives one, with `/ai-eos:decide waive <category> <reason>` (evidence
  `CHK-WAIVER-<CATEGORY>`, `recorded_by: "aieos human waiver"`, `waived_by`).
- **Fingerprint.** The tree fingerprint is computed from content: a commit with identical content does not make
  evidence stale. Prefixes are `git2:` (git checkout) and `fs2:` (no git). In git mode only the root `engineering/`
  directory is excluded and git-ignore decides the rest, so `src/build/...` counts as source and untracked files that
  are not ignored count too. All 1.x evidence is stale once: re-run the checks after upgrading.
- **Freshness at the gate.** Path freshness (`paths`) counts for `task done`, `--if-stale` reuse and `check affected`.
  The final completion gate and the release gate need every mandatory check to be fresh for the whole tree.
- **Evidence fields.** Evidence stores `cwd: "."`, and `tree_mutated` (up to 200 files) when running the check changed
  files in the tree. `check run-many` renders `checks.md` once at the end of the run.

## Integration gate (2.0)

`aieos gate --complete` includes an integration check. Every file changed since the workflow began must be named in an
agent report (`files_created`, `files_modified`; an agent lists a deleted file in `files_modified` too) or in a hook or
check record, or be accepted by the developer, and no ownership violation or conflict may remain. `aieos integrate check`
prints the result and exits 1 on unreported files; `aieos integrate accept <file>… --reason <text>` accepts files and is
a developer decision (the guards never auto-allow it). Config (`integration` in `ai-eos.config.json`):
`generated_globs` lists generated files that need no task owner, and `orchestrator_edits` is `"note"` (files only the
orchestrator edited are listed in the gate notes) or `"fail"` (they leave the gate unmet). The audit lives in
`engineering/.ai-eos/integration.json` (git-ignored, archived with the workflow).

## Storage, `doctor` and `migrate` (2.0)

- `state.json`, `tasks.json` and `ai-eos.config.json` carry `schema_version`. A file at an older version is upgraded
  only by `aieos migrate [--dry-run] [--json]` (originals go to `engineering/.ai-eos/migrations/<stamp>/`; migrating
  `tasks.json` changes the plan hash, so an approved plan needs approving again). A file at a newer version is refused
  with a clear error: the plugin is older than the workspace.
- `state.json.bak` is written before every state write. `aieos doctor [--repair] [--json]` works without a valid
  workspace: it reports corrupt or invalid files, stale locks and temporary files; `--repair` restores `state.json` from
  the backup and removes stale lock and temporary files. It never edits evidence, reports or approvals.
- Lock files record pid, host and a token. A waiter gives up after 8 seconds. A lock whose holder is gone is broken (by
  renaming it, so only one waiter wins); a lock older than 15 seconds held by another host is broken too; a live holder
  on this machine is not evicted at 15 seconds (only after eight times that, so a hung process cannot block everyone).
- The release status moves only along a transition table: for example `release prepare` is refused while the release is
  `DEPLOYED` and not yet validated.

## Per-task snapshots and `task revert` (2.0)

Every `lock acquire` records a snapshot of the task's owned files (capped at 200 files and 20 MB; past the cap a file
is only hashed and a revert refuses it). `aieos task revert <TASK> [--dry-run] [--undo]` restores them. It is explicit,
never automatic (a cancelled speculative start is still rolled back automatically). Preconditions: no lock is held and the
task is FAILED, BLOCKED or READY. It never reverts `engineering/`, paths outside the task's ownership, another running
task's files, git-ignored files, or a file changed since the task ended; before changing anything it saves the current
content so `--undo` can bring the partial work back. A task that ends unfinished with changed files emits a
`partial_work` event naming them, and a revert emits a `revert` event. `lock acquire` is safe to repeat after an
interrupted acquisition; `tasks dispatch` returns `relaunch[]` (locks acquired but never claimed, with a prompt to dispatch them again) and `zombies[]` (locks of tasks that already finished);
`lock sweep` drops locks of finished tasks (lock action `zombie`).

A second invalid report from an agent FAILs its task, releases the lock and writes the message to
`engineering/.ai-eos/reports/rejected/<TASK>-<time>.md`. On the pass-through Stop a COMPLETED workflow whose gate fails
goes back to `VERIFYING`. `aieos worktree list` warns when a branch changes `engineering/.ai-eos`. A tree-wide write that
no agent owns becomes a major finding (source `tree-wide-writer`). Reports, findings and notifications are redacted.

## Impact-based checks (1.7)

A change to one module should not re-run every suite. Two optional fields on a catalog entry (config `checks[]` and
task `validation[]`) say what a check covers and how to run part of it:

```json
{ "check_id": "CHK-SERVER-UNIT", "command": "npx vitest run tests/server", "category": "unit",
  "paths": ["src/server/**", "tests/server/**"], "scoped_command": "npx vitest run {files}" }
```

- **`paths`**: ownership-style globs of the code and tests the check covers. Its evidence then also records
  `paths_fingerprint`, the tree fingerprint restricted to those globs. A PASS stays valid for `--if-stale` reuse,
  `task done` and `check affected` when either the full fingerprint or the `paths_fingerprint` still matches
  (**path-fresh**). The final completion gate and the release gate ignore `paths` freshness: every mandatory check
  needs a PASS that is fresh for the whole tree. A check without `paths` keeps the strict full-tree rule everywhere.
- **`scoped_command`**: a command with a `{files}` placeholder that runs only the given test files.
  `aieos check run <CHK> --files a,b` substitutes the files (shell-quoted) and records `scope: { files }` in the
  evidence; it is refused when the check has no `scoped_command`. `task done` accepts a scoped PASS when the files
  cover every changed file of the task that matches the check's `paths`. **Scoped evidence is never reused** by
  `--if-stale` and never satisfies `gate --complete`: integration and verification run the full commands.
- **`aieos check affected [--task T | --files a,b | --since-pass] [--json]`** lists the catalog checks whose `paths`
  meet the changed files, plus every check without `paths` (always affected). `--task` takes a task's changed files,
  `--since-pass` each check's changes since its last PASS. JSON:
  `{ affected: [id], unaffected: [{ check_id, reusable_evidence }], changed_files }`.
- Rolling verification (`concurrent_tasks`, `scoped_fingerprint`) works on top of this unchanged.

| Key | Default | Effect |
|---|---|---|
| `impact.enabled` | `true` | `false` restores strict full-tree freshness everywhere (`paths` are then ignored for reuse and for `task done`) |

**How the workflow uses it.** Planning declares `paths` for every check, and `scoped_command` where the runner takes
file arguments (engineering-planning, test-strategy). During a run each task is verified with
`check run <CHK> --files <its test files>` when a scoped command exists, otherwise with `check run-many … --if-stale`.
Integration and the verify stage run `check affected --since-pass` to see what must re-run, then
`check run-many … --if-stale`, which re-runs the affected checks with their full command and reuses path-fresh PASSes.

**Getting `paths` right.** Too narrow, and a PASS is reused after a change it should have caught; include every source
file the tests import, shared helpers and fixtures. Too broad only costs time. A build or whole-repo lint has no
`paths`. When in doubt, `check affected --files <file>` shows which checks a change to that file re-runs.

## Worktrees (1.7)

One workflow runs per checkout. To build several features at once (a team, or one developer with two features),
give each its own git worktree with its own `engineering/` workflow:

1. From the main checkout: `aieos worktree new <name> [--base <ref>]`. It runs
   `git worktree add <parent>/<repo>-aieos-<name> -b ai-eos/<name> <base>` (default base: the current `HEAD`), runs
   `aieos init` there, copies the shared committed inputs (config with its checks, requirements, repository analysis,
   architecture, risks) when the base does not carry them, registers the worktree in the main checkout's
   `engineering/.ai-eos/worktrees.json` (git-ignored) and prints the path and the command to start a session there.
2. Open a Claude Code session in the printed path (`cd <path> && claude`) and run the normal workflow there:
   `/ai-eos:go <request>` (approve the envelope there first if `aieos autopilot status` is not valid). Approvals, locks, evidence and
   agents belong to that worktree alone.
3. `aieos worktree list [--json]` from the main checkout shows every registered worktree: branch, workflow state,
   progress percent, `eta_ms` and path. It reads each worktree's `state.json` read-only and marks a vanished one
   `missing`. While a run is on, the live view band adds the others, for example `+2 features: auth 64% · billing 20%`.
4. When the feature is `COMPLETED`, merge its branch `ai-eos/<name>` the way your team merges (pull request or
   `git merge`).
5. `aieos worktree remove <name> [--force]` from the main checkout. It refuses unless that workflow is `COMPLETED`
   and archived or its branch is merged; `--force` overrides. It runs `git worktree remove`, never deletes the branch,
   and unregisters the worktree.

**Isolation.** A session works only inside its own checkout: a path inside a sibling worktree is outside the project
root, so the guards deny edits there. Check commands, evidence and fingerprints are per worktree.

### Merging feature branches back

Each worktree runs one workflow of its own (`WF-<date>-<name>-…`). The end of a feature is
**archive → commit → merge → remove**:

1. In the worktree, `aieos archive` (after `COMPLETED`) moves the workflow's records to
   `engineering/archive/<workflow_id>/`, a directory unique to that workflow, then restores `engineering/.ai-eos/**`
   and the workflow Markdown (`progress.md`, `checks.md`, …) to the base commit's content. The branch's net change
   to the live workspace is therefore zero: evidence, findings and recovery records (`EV-0001`, `F-001`, `REC-001`)
   travel only inside the archive folder, so two features never collide even though their IDs repeat.
2. Commit, and merge `ai-eos/<name>` as you merge any branch.
3. From the main checkout, `aieos worktree remove <name>`. It refuses a workflow that was neither archived as
   COMPLETED nor merged (`--force` overrides); it never deletes the branch.

Still merged by hand (also listed under `manual_merge` in `aieos worktree list --json`):

- `requirements.md`: sections both features added and REQ IDs that collide; status rows only when adjacent.
- New content both features added to `repo-analysis.md`, `architecture.md`, `risks.md` or `decisions.md`: take both
  sides, keeping each `RISK-`/`REQ-` ID once.
- `ai-eos.config.json` when the features registered different checks (an identical check merges cleanly).
- Code both features changed.
- A branch merged **without** archiving conflicts on the whole workspace; archive first.

## Ad-hoc reservations (1.7)

Analysts, planners and reviewers take no file-ownership lock, but they still write under an ID: a repository analyst
its fragment `analysis/REPO-NNN.md`, a task planner its draft `drafts/PLANDR-NNN.json`. Each such agent is bound to
its ID the way implementation agents are bound to their locks:

1. Before the dispatch message, the orchestrator reserves every ID, one call each:
   `aieos lock reserve <ID> --agent <type>`, for example `aieos lock reserve REPO-004 --agent repository-analyst`.
   IDs are `REPO-`, `REQAN-`, `ARCHAN-`, `PLANDR-`, `REVIEW-`, `SEC-`, `ARCHREV-` or `QAREV-` followed by NNN, and
   each prefix belongs to one agent type. The record goes to `engineering/.ai-eos/adhoc.json`. A reservation is not a
   file lock, but it counts against the per-model caps and the ceiling: `aieos lock reserve --ids A,B,C --agent <type>` returns `admitted` (launch these, on the `model` returned, which may be a cheaper family) and `queued` (reserve again after a SubagentStop frees capacity); reserving an ID twice is refused.
2. Each agent's prompt starts with "Run `aieos claim <ID>` first." The PreToolUse hook binds the agent's `agent_id`
   to the reservation on that call.
3. Policy: an analyst may write `analysis/<ID>.md` and a planner `drafts/<ID>.json` only for the ID bound to its own
   `agent_id`. An unbound agent is denied with "run `aieos claim <ID>` first", so a second analyst cannot overwrite
   the first one's fragment.
4. The reservation is released when the agent stops (SubagentStop) and cleared by `aieos archive`.

`tasks dispatch` is unchanged: implementation tasks still get locks. `/ai-eos:setup` and every stage of
`/ai-eos:go` (analyze, plan, run, review, verify, ship) reserve their ad-hoc IDs before each dispatch.

## Writing good requirements and plans

- Requirement headings must be `## REQ-NNN — Title` with the field table. The engine parses them.
- Keep tasks small (S/M). Give each a precise `files_owned`. For a large plan, group requirements by module so each
  task planner owns a distinct area of the code. Shared files belong to one task; dependents wait.
- Plan for width: never give two tasks `src/**`, split XL tasks on the critical path, depend only on real needs, and
  fix every pair `plan check` reports as serialized.
- Validation commands must be the project's real commands; the same `check_id` must mean the same command everywhere.
- Give every check `paths`, and a `scoped_command` when its runner takes test files, so a change re-runs only what it
  can affect (see [Impact-based checks](#impact-based-checks-17)).

## CI usage

The engine runs without Claude Code:

```bash
node path/to/ai-eos/scripts/aieos.mjs check run CHK-NODE-UNIT --json
node path/to/ai-eos/scripts/aieos.mjs gate --json      # exit 1 if any gate is unmet
```

**Live proof (this repository, 1.9).** `.github/workflows/live-proof.yml` runs live scenario Q nightly and on
`workflow_dispatch`, capped with `--max-budget-usd` (input, default `3`). Add the `ANTHROPIC_API_KEY` repository
secret to enable it; without it the job is skipped with a notice. It uploads `results.md` and `Q-report.json`, opens
an issue labelled `live-proof` when an assertion fails and comments on it again after the next pass. It costs money
and depends on the model, so it never gates pull requests.

## The live view module

Since 1.5.0 the plugin ships a hooks module next to the command hooks: `hooks/hooks.json` names
`"modules": ["./register.tsx"]`. It runs inside Claude Code, compiled by the engine, with no Node and no npm packages,
and it only reads and draws (see [docs/hooks-guide.md](hooks-guide.md#hooks-module-live-view)).

| File | Role |
|---|---|
| `hooks/register.tsx` | `register(on)`: declares the hooks, opens the pane, registers `/ai-eos-live` |
| `hooks/live/contract.ts` | Shared constants (empty board, default `live` config, pane id, file paths, glyphs, spinner frames, complexity weights) and re-exported types |
| `hooks/live/reader.ts` | Offset-based tail of `events.jsonl` (4 MiB guard) |
| `hooks/live/model.ts` | Folds events and `$.agent.list()` into the board |
| `hooks/live/motion.ts` | Frame clock, tweens, spinner; every frame a pure function of `(state, now)`; `live.motion` modes |
| `hooks/live/usage.ts` | `turn.complete` and `$.session.usage()` accumulation; writes `usage.json` |
| `hooks/live/format.ts` | Elapsed, token and cost formatting, width-aware truncation |
| `hooks/live/pane.tsx` | The pane: header with bar, agent rows, footer, per-agent view |
| `hooks/live/band.tsx` | The band above the prompt, narrow-width collapse |
| `hooks/live/cards.tsx` | Step cards through `$.ui.place` |
| `hooks/live/state.ts` | `$.state` atoms (board, motion, agentUsage, paneClosed) |
| `types/index.d.ts` | The `$.state` contract (`plugin.json` → `types`). Self-contained: no `import` line, by rule of the validator |

**Type-check:** once the plugin has loaded in Claude Code, the engine writes its API declarations under
`.claude-plugin/types/`. A `tsconfig.json` that includes `.claude-plugin/types/**/*.d.ts`, `types/index.d.ts` and
`hooks/**/*.ts*` with `"jsx": "react-jsx"` lets `npx tsc --noEmit` check the module. **Test:** `claude plugin test
plugins/ai-eos` runs `hooks/live/*.test.tsx` against the engine's test kit with mounted surfaces (terminal, desktop).
`claude plugin validate plugins/ai-eos --strict` checks the module statically.

**Event log contract** (`engineering/.ai-eos/events.jsonl`, one JSON object per line, `{ ts, seq, type, ...fields }`;
written by `scripts/lib/events.mjs` under the workspace lock, never throws, rotated at 5 MB):

| Type | Fields |
|---|---|
| `state` | `from, to, actor, reason` |
| `task` | `task_id, from, to, actor, reason` |
| `dispatch` | `task_id, agent, subagent_type, model, wave, description, rank, critical, scheduling, estimate_ms` |
| `report` | `task_id, agent_id, agent_type, status, valid, transition, superseded` |
| `lock` | `task_id, action: acquired \| bound \| released \| stale, agent_id` |
| `check` | `check_id, verdict, evidence_id, reused, duration_ms, recovery_id, attempt, concurrent` |
| `recovery` | `id, check_id, action: opened \| attempt \| resolved \| blocked \| reopened \| note, attempts, max_attempts` |
| `prompt` | `tool, summary, agent_type, agent_id` (a permission prompt the person must answer) |
| `tool` | `tool, agent_type, agent_id, task_id, summary` (a file written or command run; redacted) |
| `progress` | `percent, phase, eta_ms` |
| `archive` | `workflow_id, archive_dir, final_state` |
| `review` | `task_ids, reviewer, kind` (an incremental review recorded by `review mark`) |
| `agent` | `action: start \| stop, agent_type, agent_id`, plus `task_id` on stop (SubagentStart/SubagentStop hooks; feeds the concurrency table) |
| `reservation` | `id, action: reserved \| bound \| released, agent_type, agent_id` (an ad-hoc reservation, since 1.7) |
| `inbox_open` | `id, kind, summary, blocks` (a decision parked in the inbox, since 1.8) |
| `inbox_answer` | `id, kind, option, by` (the developer's `/ai-eos:decide D-NNN <option>`, since 1.8) |
| `usage` | `scope: workflow \| agent \| task \| phase, id, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd, model` |

`aieos events tail` prints the last events; `aieos events list --type check --json` filters. The same log feeds
`report timing` and the archive's run report.

## Optional integrations

`integrations/mcp/` contains opt-in MCP server examples (GitHub, Jira). Copy one into your project's `.mcp.json` if
your team wants Claude to read issues or open pull requests. AI-EOS works fully without them. Since 2.0 the `mcp__.*`
PreToolUse guard denies MCP calls that reference `engineering/.ai-eos` or a secret path, and asks before a tool whose
name looks mutating (see [hooks guide](hooks-guide.md)); MCP tool output is untrusted input. Repository content must
not be sent to external services without your authorization.
