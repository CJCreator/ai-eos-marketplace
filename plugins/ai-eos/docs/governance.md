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
  (or answer a parked plan with `/ai-eos:decide D-NNN <option>`; the 1.7 `/ai-eos:plan approve` and
  `/ai-eos:release approve` are deprecated aliases). The model cannot trigger that event, and the command refuses
  model invocation (both verified).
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
