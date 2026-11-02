# AI-EOS 1.8.0: five commands, setup learns the repository, and autopilot runs the rest

Status: IMPLEMENTED (engine, guards, inbox, commands, docs, live view; full suite green). Live unattended run (AP-7) still to do. Built on 1.7.0.

## Goal

Fewer commands, fewer approvals.

- The first step, `/ai-eos:setup`, analyses the whole repository once. From that analysis it derives the checks
  (with `paths`/`scoped_command`) and the **autopilot envelope**: which areas a plan may touch, which are off
  limits, the dependency ecosystems, and plan size and time limits. The developer approves that envelope once.
- From then on, every feature is `/ai-eos:go <request>`. A plan inside the envelope is approved automatically, and
  the run never stops for prompts.
- What genuinely needs the developer waits in one inbox, answered with `/ai-eos:decide`. Unrelated work keeps
  running meanwhile.

## The command surface: 8 commands + 5 typed verbs → 5 commands

| 1.7.0 | 1.8.0 |
|---|---|
| `/ai-eos:analyze`, `/ai-eos:plan`, `/ai-eos:run`, `/ai-eos:review`, `/ai-eos:verify`, `/ai-eos:ship` | **`/ai-eos:go <request>`** (also resumes the current feature when called bare; `--worktree <name>` runs the feature in its own worktree) |
| (none, first analyze did it implicitly) | **`/ai-eos:setup`** (deep repository analysis, checks, envelope; re-run to refresh after big changes) |
| `/ai-eos:plan approve`, `/ai-eos:release approve`, `/ai-eos:review accept F-NNN`, `/ai-eos:verify reopen REC-NNN`, `/ai-eos:verify unblock STATE` | **`/ai-eos:decide …`**: every human decision: `D-NNN <option>` (inbox), `approve autopilot|plan|release`, `accept F-NNN <reason>`, `reopen REC-NNN <reason>`, `unblock <STATE> <reason>` |
| `/ai-eos:status` | **`/ai-eos:status`** (adds the inbox and the envelope) |
| `/ai-eos:release` | **`/ai-eos:release [version] \| deploy \| verify-deploy`** (its approval moves to `/ai-eos:decide approve release`) |

- The six stage skills stay as **internal procedures**: `user-invocable: false`, loadable by the model, so `go`
  runs them. They keep their content.
- The old typed verbs (`/ai-eos:plan approve` …) keep working for one release as deprecated aliases, recorded the
  same way. They are no longer advertised.

## Setup: learn the repository once (`/ai-eos:setup`)

1. Run `aieos init`, then `aieos detect`, then `aieos analyze shards`. The repository analysts, one per shard, and
   the architecture analyst all go out in one message, each with its ID reserved. Then `analyze merge`.
2. Register the checks from detection and the survey with `check add … --paths … --scoped-command …`, then run the
   baselines once. Pre-existing failures are recorded, not hidden.
3. **`aieos autopilot propose [--json]`** derives the envelope from the analysis and writes it to
   `ai-eos.config.json → autopilot`, under `proposed_from: <analysis sha>`:
   - `allowed_paths`: the source and test modules the survey and shards found, such as `src/**` or `tests/**`.
   - `forbidden_paths`: CI and infra (`.github/**`, `infra/**`, `deploy/**`, `terraform/**`, `k8s/**`,
     `Dockerfile*`), migrations, lockfiles that are only edited through the package manager, vendored code and
     generated code.
   - `p2`: `dependency_add` allowed only for the detected ecosystems, with a `dependency_allowlist` of name
     patterns that starts empty. Anything else is parked.
   - `max_tasks` and `max_estimate_minutes`, scaled to repository size from the shard file counts; for example
     12 tasks and 180 minutes for a small repository, 25 tasks and 360 minutes for a large one.
   - `recovery: { auto_reopen: 1, auto_replan: 1 }`, `commit: true`, `questions.ask: ["security", "data_loss",
     "scope_conflict"]`.
   - `summary`: one line per rule, saying why it is there and citing the evidence (the file or survey section).
4. Show the developer the envelope summary and stop with:
   > Review the autopilot envelope in `engineering/ai-eos.config.json` (summary above). To approve it, type
   > **`/ai-eos:decide approve autopilot`**.
5. `setup` is idempotent. Re-running it refreshes the survey (refresh mode), re-proposes the envelope and shows the
   diff. Any change to the `autopilot` block voids its approval.

## Autopilot engine

- **The policy approval** is hash-bound to the canonical JSON of `config.autopilot` (excluding `proposed_from` and
  `summary`). It is recorded only by the prompt hook on a typed `/ai-eos:decide approve autopilot`. Status:
  `aieos autopilot status`, which reports valid, invalid with the reason, or absent.
- **Envelope check** (`lib/autopilot.mjs → evaluatePlan(plan, config, estimate)`) returns `{ inside, reasons[] }`.
  A plan is inside when all of these hold:
  - its task count and rolling estimate are within the limits;
  - every `files_owned` glob is inside `allowed_paths` and none overlaps `forbidden_paths`;
  - its P2 kinds are allowed, its deletions are only of owned files, and it touches no governance files;
  - it has no open blocking-category questions.
- **Auto-approval:** `plan check --submit`, with a valid policy and a plan inside the envelope, records a plan
  approval with source `autopilot` (hash-bound to the plan like a human one) and moves to READY. Outside the
  envelope it parks inbox item `D-NNN` (kind `plan`) with the reasons.
- **Guard asks by category:** every `ask` in `policy.mjs` carries a tag. Under a valid policy:
  - tags inside the envelope (`off_plan` inside `allowed_paths`, `removal` of owned files,
    `p2:dependency_add` matching the allowlist and an allowed ecosystem) become **allow**;
  - **never-list** tags keep today's behaviour;
  - any other tag becomes **park**: the call is denied with "parked as D-NNN: <reason>", the item goes to the
    inbox, and a subagent reports `blocked` with that ID.
- **The never-list** is hard-coded: secrets, engine records and policy files, governance files, git push, history
  rewrites, deploy, release approval, risk acceptance, unblock, writes outside the project or into sibling
  worktrees, and unresolvable targets.
- **Recovery:** at the attempt limit, the engine gives `auto_reopen` new budgets, using the strongest model and
  recorded as `autopilot`. Then `auto_replan`, where the orchestrator re-plans only that task: split or narrow it,
  then re-submit through the envelope. After that the item is BLOCKED and parked.
- **Inbox:** `engineering/.ai-eos/inbox.json`, `aieos inbox [--json]`. Each item is
  `{ id, kind, summary, detail, options[], recommended, blocks[], created_at, status, answer }`.
  - The scheduler (`selectDispatchable`) skips tasks blocked by open items. Other tasks run.
  - An answered item releases its work: a plan approval, a one-shot allow for the exact command or path, a
    question answer written to `requirements.md`, a reopen, or an unblock.
- **Disabled or absent policy:** behaviour is exactly 1.7.0. The prompt asks stay, and the human approves the plan
  with `/ai-eos:decide approve plan`.

## `/ai-eos:go <request>`

1. No workspace, or no autopilot policy:
   - If there is no workspace, run setup first.
   - If the policy is not approved, still run the feature, but every approval goes to the inbox. The run reports
     the single `/ai-eos:decide approve autopilot` that would make future runs unattended.
2. Analyze the request with `--no-questions`. Blocking-category questions are parked, and defaults are recorded.
3. Plan. Large plans fan out to task-planners. Then `plan check --submit`, which auto-approves inside the envelope.
4. Ship: run, incremental review, verify, gate, then commit (`autopilot.commit`), never push.
5. End with one report: what is done (evidence), what is parked (`D-NNN` with recommended options), and the exact
   `/ai-eos:decide …` line that unblocks it. A bare `/ai-eos:go` resumes.

## Prompts that still happen

`aieos report prompts` groups `prompts.jsonl` by tool, command and tag, and suggests Claude Code allow rules for the
read-only ones. `aieos config install-settings --auto --apply-suggested` writes them, and only when the developer
runs it.

## Live view

The band shows `🛎 2 decisions` while inbox items are open. The pane lists the items with their recommended option,
and the status line shows `autopilot ✓` (policy valid) or `autopilot ✗` (approval needed).

## Work split

| Agent | Owns |
|---|---|
| R autopilot engine | `lib/autopilot.mjs` (new: canonical hash, propose, evaluatePlan, never-list, auto reopen/replan helpers), `cmd/autopilot.mjs` (new: `propose`, `status`), `lib/approvals.mjs`, `lib/preconditions.mjs`, `cmd/plan.mjs` (`--submit` auto-approval), `lib/recovery.mjs` (auto reopen), `lib/config.mjs`, `schemas/config.schema.json`, `schemas/approval.schema.json`, `templates/ai-eos.config.json`, `tests/unit/autopilot.test.mjs` |
| S guards, inbox, decide | `lib/policy.mjs` (tag every ask; apply allow/park), `lib/guardctx.mjs`, `lib/inbox.mjs` + `cmd/inbox.mjs` (new), `hooks/scripts/guard-*.mjs` (park and deny), `hooks/scripts/prompt-expansion.mjs` (`/ai-eos:decide` with every verb, plus deprecated aliases), `hooks/hooks.json` (matcher), `lib/schedule.mjs` (skip parked), `lib/cli.mjs` (register `autopilot` and `inbox`), `tests/unit/inbox.test.mjs` |
| U commands and docs | `skills/**` (new `setup`, `go`, `decide`; stage skills turned internal; status and release updated), `agents/**`, `docs/**`, READMEs, `CHANGELOG.md` 1.8.0, versions and the template pin, `tests/structure/**` |
| V live view and prompts report | `hooks/live/**`, `types/index.d.ts`, `hooks/register.tsx`, `lib/timing.mjs` (`report prompts`), `cmd/report.mjs`, `cmd/config.mjs` (`--apply-suggested`), `tests/unit/prompts-report.test.mjs` |

## Acceptance

- AP-1: `autopilot propose` derives `allowed_paths` and `forbidden_paths`, the limits and the summary from a
  fixture repository's analysis. It is idempotent and shows a diff.
- AP-2: `/ai-eos:decide approve autopilot` records a hash-bound approval, and editing the block voids it. The
  model cannot record one: there is no CLI path to it, and the prompt hook only acts on typed input.
- AP-3: a plan inside the envelope is auto-approved with source `autopilot`. Outside it, `D-NNN` is parked with
  reasons. Without a valid policy, behaviour is 1.7.0.
- AP-4: asks inside the envelope are allowed, never-list asks are unchanged, and other asks park and deny.
- AP-5: `/ai-eos:decide D-NNN <option>` releases parked work, and the scheduler keeps unblocked tasks running.
- AP-6: auto reopen and auto re-plan stop at their budgets and then park.
- AP-7: the slash menu shows exactly setup, go, decide, status and release, and the old typed verbs still work as
  aliases.
- AP-8: the full suite passes, tsc is clean, strict validation passes, `claude plugin test` passes, and CI is green
  on all platforms.
