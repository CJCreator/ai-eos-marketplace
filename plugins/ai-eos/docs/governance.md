# Governance

## Permission levels

| Level | Examples | Mechanism |
|---|---|---|
| **P0 Read** | Reading code and docs, analysis | Allowed. Secret files denied by `guard-read`/`guard-bash` |
| **P1 Development** | Assigned source edits, safe tests, docs | Allowed (auto-approved by the guard with `auto_allow`) when the plan is approved **and** the edit is inside the claimed task's ownership |
| **P2 Sensitive** | Dependency manifests/lockfiles and installs, DB migrations, auth/security code, CI/infra files, `.claude/` and AI-EOS config | Covered by `/ai-eos:plan approve` when the task owns the file (listed in plan.md); otherwise `ask` |
| **P3 Critical** | Catastrophic operations (root/home/project deletion, raw devices), production deploys/infra/data, force-push to protected branches | `deny`. Deploys become `ask` only after `/ai-eos:release approve`. Ordinary deletions are `ask` (or allowed when the plan lists them in `files_deleted`) |

Requirements with status `implemented`, `verified`, `deferred` or `rejected` are closed: `plan check` does not
require tasks for them, and `aieos archive` sets `implemented` on the ones a finished workflow verified.

An agent's presence never implies permission. The engine and hooks check the actor, the workflow state, the
approval and ownership on every call.

## Approvals

- Recorded **only** by the `UserPromptExpansion` hook when you type `/ai-eos:plan approve` or `/ai-eos:release approve`.
  The model cannot trigger that event, and the commands refuse model invocation (both verified).
- Each approval stores the artifact's SHA-256 (`plan.md` narrative + canonical `tasks.json`; or `release-notes.md`
  narrative), approver (`git config user.name`), time and session.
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
| AWAITING_APPROVAL | READY | **your approval only** |
| READY…COMPLETED | AWAITING_APPROVAL | engine, when the approved plan changes |
| READY → IN_PROGRESS → INTEGRATING → VERIFYING | | orchestrator |
| VERIFYING ⇄ RECOVERING | | recovery engine |
| VERIFYING | COMPLETED | **`aieos gate --complete` only** |
| any | BLOCKED | recovery engine (3 failed attempts) or a human |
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
failure blocks the item, its tasks and the workflow. Only the developer typing `/ai-eos:verify reopen REC-NNN <reason>` restores an attempt
budget, and only `/ai-eos:verify unblock <STATE> <reason>` leaves BLOCKED.

## Findings

`blocker` findings block completion until resolved with PASS evidence or accepted by a human
(`/ai-eos:review accept F-NNN <reason>`, typed by them). `major` findings are reported in the gate notes and release notes.
