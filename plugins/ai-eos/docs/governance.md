# Governance

## Permission levels

| Level | Examples | Mechanism |
|---|---|---|
| **P0 Read** | Reading code and docs, analysis | Allowed. Secret files denied by `guard-read`/`guard-bash` |
| **P1 Development** | Assigned source edits, safe tests, docs | Allowed (auto-approved by the guard with `auto_allow`) when the plan is approved **and** the edit is inside the claimed task's ownership |
| **P2 Sensitive** | Dependency manifests/lockfiles and installs, DB migrations, auth/security code, CI/infra files, `.claude/` and AI-EOS config | Covered by the plan approval when the task owns the file (listed in plan.md); otherwise `ask`, or under an approved autopilot policy allowed inside the envelope and parked outside it |
| **P3 Critical** | Catastrophic operations (root/home/project deletion, raw devices), production deploys/infra/data, force-push to protected branches | `deny`. Deploys become `ask` only after `/ai-eos:decide approve release`. Ordinary deletions are `ask` (or allowed when the plan lists them in `files_deleted`) |

Requirements with status `implemented`, `verified`, `deferred` or `rejected` are closed: `plan check` does not
require tasks for them, and `aieos archive` sets `implemented` on the ones a finished workflow verified.

An agent's presence never implies permission. The engine and hooks check the actor, the workflow state, the
approval and ownership on every call.

## Approvals

- Recorded **only** by the `UserPromptExpansion` hook when you type `/ai-eos:decide approve autopilot|plan|release`
  (or answer a parked plan with `/ai-eos:decide D-NNN <option>`). The model cannot trigger that event, and the command
  refuses model invocation (both verified). The 1.7 verbs (`/ai-eos:plan approve`, `/ai-eos:release approve`, …) are
  retired since 1.9: the hook records nothing and prints the `/ai-eos:decide …` replacement.
- The one exception is a plan approval with source `autopilot`: `plan check --submit` records it only under a valid,
  developer-approved autopilot policy and only for a plan inside the envelope. It is hash-bound to the plan exactly
  like yours. See [Autopilot](#autopilot).
- Each approval stores the artifact's SHA-256 (`plan.md` narrative + canonical `tasks.json`; `release-notes.md`
  narrative; or the canonical JSON of the `autopilot` block without `proposed_from` and `summary`), approver (`git config user.name`), time and session.
- Any change to the approved artifact invalidates the approval automatically. The workflow returns to
  `AWAITING_APPROVAL`, and agents' source edits are blocked again.
- `approvals.json` is write-protected against tools and shell redirection, including inline scripts that reference it.

## Workflow state machine

| From | To | By |
|---|---|---|
| — | DRAFT | `aieos init` |
| DRAFT / PLANNING / COMPLETED | ANALYZING | orchestrator |
| ANALYZING | PLANNING | orchestrator |
| PLANNING | AWAITING_APPROVAL | `plan check --submit` |
| PLANNING | READY | `plan check --submit` when approval is not required |
| PLANNING | READY | `plan check --submit` with source `autopilot`, for a plan inside an approved envelope |
| AWAITING_APPROVAL | READY | **your approval only** (`/ai-eos:decide approve plan` or the parked plan's `D-NNN`) |
| READY…COMPLETED | AWAITING_APPROVAL | engine, when the approved plan changes |
| READY → IN_PROGRESS → INTEGRATING → VERIFYING | | orchestrator |
| VERIFYING ⇄ RECOVERING | | recovery engine |
| VERIFYING | COMPLETED | **`aieos gate --complete` only** |
| any | BLOCKED | recovery engine (3 failed attempts, then the autopilot budgets) or a human |
| BLOCKED / FAILED | RECOVERING / PLANNING / ANALYZING | **human CLI only** |

Task states: `PENDING → READY → IN_PROGRESS → REPORTED → VERIFIED`, or `BLOCKED` / `FAILED`. `REPORTED` (the agent's
claim) is never `VERIFIED` (evidence).

## Completion gate

`COMPLETED` requires all of:
- a valid plan (and approval, if configured);
- every task `VERIFIED`;
- every mandatory check's latest evidence `PASS` and **fresh** (the working tree has not changed since it ran);
- each mandatory category satisfied by a fresh PASS or a justified `NOT APPLICABLE`;
- no `OPEN`/`BLOCKED` recovery item;
- no open `blocker` finding.

The release gate additionally requires `COMPLETED` and release notes.

## Recovery policy

≤ `max_recovery_attempts` (default and maximum 3) per failure. Every attempt must follow a code change. The last
failure blocks the item, its tasks and the workflow. Only the developer typing `/ai-eos:decide reopen REC-NNN <reason>` restores an attempt
budget, and only `/ai-eos:decide unblock <STATE> <reason>` leaves BLOCKED. The one exception is the budget the
developer approved in advance with the autopilot envelope: `recovery.auto_reopen` new budgets (strongest model,
recorded as `autopilot`), then `recovery.auto_replan` re-plans of the failing task through the envelope. After them
the item is BLOCKED and parked; only the developer goes further.

## Findings

`blocker` findings block completion until resolved with PASS evidence or accepted by a human
(`/ai-eos:decide accept F-NNN <reason>`, typed by them; autopilot never accepts a risk). `major` findings are reported in the gate notes and release notes.

## Autopilot

The developer approves one envelope (`engineering/ai-eos.config.json → autopilot`, proposed by `/ai-eos:setup`) with
`/ai-eos:decide approve autopilot`. The approval is bound to the block's hash; any edit voids it, and without a valid
approval nothing below applies (behaviour is 1.7's).

**Autopilot may decide**, inside the envelope only:

| Decision | Condition |
|---|---|
| Approve a plan (source `autopilot`) | task count and rolling estimate within `max_tasks`/`max_estimate_minutes`; every `files_owned` glob inside `allowed_paths` and clear of `forbidden_paths`; P2 kinds allowed; deletions only of owned files; no governance file; no open question in a `questions.ask` category |
| Allow an off-plan edit | the path is inside `allowed_paths` |
| Allow a removal | the file is owned by the task |
| Allow a dependency install | its ecosystem is in `p2.ecosystems` and its name matches `p2.dependency_allowlist` |
| Reopen a recovery item | within `recovery.auto_reopen`, on the strongest model |
| Re-plan one failing task | within `recovery.auto_replan`, re-submitted through the envelope |
| Answer a question with its default | the question is not in a `questions.ask` category |
| Commit after a passing gate | `commit: true`; never push, never amend |

**Autopilot may never decide** (the never-list, hard-coded): reading or printing secrets; writing engine records,
approvals or policy files; governance files; `git push` and history rewrites; deploys; release approval; risk
acceptance; unblock; writes outside the project or into sibling worktrees; targets the guard cannot resolve. These
behave exactly as without autopilot.

**Everything else is parked**: the call is denied with "parked as D-NNN: <reason>", the item waits in the inbox
(`engineering/.ai-eos/inbox.json`, `aieos inbox`), the subagent reports `blocked` with that ID, and only the tasks the
item blocks wait. The developer answers with `/ai-eos:decide D-NNN <option>`; the answer releases exactly that work
(a plan approval, a one-shot allow for the exact command or path, a question answer, a reopen or an unblock).

## Approving the envelope in one step (1.9.1)

`/ai-eos:setup --approve-envelope` is a deliberate, typed opt-in: you add the flag, the prompt hook records it as a
protected intent, and the approval is bound to the hash of the `autopilot` block like any other. The model can never
supply it. It approves the envelope in the same turn only when the envelope is not wider than anything previously
approved (the first setup requires an empty dependency allowlist); otherwise setup stops and asks for
`/ai-eos:decide approve autopilot` exactly as before. Without the flag nothing changes: the default flow is still
setup, review, then `/ai-eos:decide approve autopilot`.

`/ai-eos:decide recommended [permission] [question] [recovery]` answers open inbox items with their recommended option.
It never answers plan, budget or unblock items, and items without a recommendation are listed as skipped.

## Notifications and remote answers (1.9)

- `notify` (`ai-eos.config.json`) sends `decision`, `blocked`, `completed`, `overdue` and `budget` events to `command`,
  `webhook` or `desktop` channels. Sending is the engine's, not the model's; a failing channel never blocks. A webhook
  URL is read from the environment variable `url_env` names, never from the config file.
- A decision notification carries a one-time **reply code** (`D-003 · reply code 7F2K`). `/ai-eos:decide D-003 allow
  7F2K`, typed in any session attached to the repository (remote and mobile sessions too), is recorded exactly like a
  typed answer. The code binds the answer to that notification and expires with it; a wrong or expired code is
  refused. It is proof of intent, not a new authority: the hook still records only typed input, and no web endpoint
  accepts answers.
- Answers stay per worktree. `aieos inbox --all-features` lists every feature's items; each names the session that
  answers it.

## Budget (1.9)

Under a valid autopilot policy, `budget_usd` caps the workflow's spend (from `usage.json`). At 80 % a `budget`
notification; at 100 % `tasks dispatch` dispatches nothing (`budget reached`), running agents finish, and an inbox
item of kind `budget` parks with the options `raise <usd>` and `stop`. Only the developer answers it; autopilot never
raises its own budget. Without usage data the cap only warns, it never blocks.
