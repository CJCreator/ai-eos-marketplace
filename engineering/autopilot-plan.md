# AI-EOS 1.8.0: autopilot, one approval up front and the rest runs unattended

Status: PLANNED (not implemented). Built on 1.7.0.

## Goal

For a typical feature, the developer does three things: types `/ai-eos:go <request>`, approves once, and reads the
result. Everything inside a pre-approved envelope runs without prompts. A decision that is genuinely the
developer's goes to a **decision inbox**: it parks only the work that depends on it, and everything else carries
on.

Target per feature:

| | Today (1.7.0) | Autopilot |
|---|---|---|
| Commands typed | `/ai-eos:analyze`, `/ai-eos:plan`, `/ai-eos:plan approve`, `/ai-eos:ship` (4) | `/ai-eos:go <request>` (1) |
| Approvals | plan approval every feature, plus each `ask` prompt | 0 inside the envelope (one-time policy approval per repository); 1 plan approval only when a plan leaves the envelope |
| Questions | up to 4 per round during analysis | none; defaults are recorded and answered later in the inbox |
| Interruptions mid-run | every prompt stops the session | none; parked decisions arrive in one batch |
| Release / deploy | human | **human (unchanged)** |

## Inventory: every point where a human is needed today

| # | Touchpoint | Where | Autopilot treatment |
|---|---|---|---|
| H1 | `/ai-eos:plan approve` | prompt-expansion hook (typed, hash-bound) | engine auto-approves a plan **inside the envelope** under the signed policy; outside it, a human approval is still required |
| H2 | Analysis questions (≤ 4 per round, AskUserQuestion) | analyze skill | recommended defaults recorded; "blocking" categories go to the inbox, the rest are never asked |
| H3 | Re-analysis / re-plan confirmation mid-run | analyze, plan skills | inside the envelope: automatic; otherwise inbox |
| H4 | Guard `ask` prompts (64 sites in policy.mjs) | guard hooks | by **tag**: allowed categories pass under the policy; never-list asks stay; the rest go to the inbox (the call is denied with "parked as D-NNN", and the agent continues with other work) |
| H5 | Claude Code's own permission prompts (tools the guard does not decide) | Claude Code | `install-settings --auto` plus a prompt audit (`aieos report prompts`) that proposes allow rules from `prompts.jsonl` |
| H6 | Recovery BLOCKED after 3 attempts → `/ai-eos:verify reopen` | recovery engine | the policy pre-authorizes N automatic reopens with a stronger model, or one automatic re-plan that splits the task; after that, inbox |
| H7 | `/ai-eos:verify unblock` | prompt hook | inbox only (never automatic) |
| H8 | Confirmed blocker finding that is a false positive → `/ai-eos:review accept` | review | **never automatic**; inbox |
| H9 | Agent reports `blocked`, overdue twice, needs files outside every task | run/ship | inside the envelope: automatic re-plan; otherwise inbox |
| H10 | Commit at the end | `commit_on_ship` | on under autopilot (local commit on the feature branch or worktree branch; never push) |
| H11 | `/ai-eos:release approve`, deploy confirmation | release | **unchanged; human** |

## Design

### A1 The autopilot policy (one human approval per repository, hash-bound)

`engineering/ai-eos.config.json` gains an `autopilot` block. The developer approves it once by typing
`/ai-eos:autopilot approve`, which the hook records like the plan approval, bound to the policy's sha256. Editing the
block invalidates that approval, so the model cannot widen its own envelope.

```json
"autopilot": {
  "enabled": true,
  "plan": {
    "max_tasks": 20,
    "max_estimate_minutes": 240,
    "allowed_paths": ["src/**", "tests/**", "docs/**"],
    "forbidden_paths": ["infra/**", "migrations/**"],
    "allow_p2": ["dependency_add"],
    "allow_deletions": "owned"
  },
  "permissions": { "allow_tags": ["off_plan_within_allowed_paths", "removal_owned", "p2_dependency_add"],
                   "dependency_allowlist": ["^@types/", "^eslint-"] },
  "questions": { "ask": ["security", "data_loss", "scope_conflict"] },
  "recovery": { "auto_reopen": 1, "auto_replan": 1 },
  "commit": true,
  "notify": true
}
```

**The never-list** is hard-coded and cannot be configured: secrets, engine records and policy files, git push,
history rewrites, production deploy, release approval, risk acceptance of blockers, `unblock`, governance-file
changes, writes outside the project or into sibling worktrees, and anything the guard cannot resolve.

### A2 Plan auto-approval inside the envelope (engine)

- `plan check --submit` with a valid autopilot approval evaluates the envelope:
  - task count, rolling estimate, and every task's `files_owned` inside `allowed_paths` and outside
    `forbidden_paths`;
  - P2 kinds only from `allow_p2`, deletions only as allowed, no governance files;
  - no unresolved `requirements.md` open questions in a blocking category.
- Inside the envelope, the engine records an approval with source `autopilot AP-NNN` (hash-bound to the plan, the
  same as a human approval) and moves to READY.
- Outside it, the workflow stays in AWAITING_APPROVAL with the **reasons** listed. The run does not stop silently:
  the plan becomes inbox item D-NNN.
- `approval status plan` shows which kind of approval it was. Audit trail: approvals.jsonl, events and the live
  view.

### A3 Guard asks by category (engine)

- Every `ask` in policy.mjs gets a stable tag. Some exist today (`off_plan`, `p2`, `governance`, `replan`,
  `removal`), and the untagged ones get tags such as `git_history`, `git_push`, `modified_script`, `unresolved`,
  `symlink`, `network_path`, `permissions`, `deploy`, `secret_file`.
- Under a valid autopilot approval:
  - an ask whose tag and detail fall inside `permissions.allow_tags` becomes **allow**;
  - a never-list tag stays **ask** for the main session and **deny** for subagents;
  - any other ask becomes a **parked decision**: the hook denies the call with "parked as D-NNN: <reason>", writes
    the item to the inbox, and the agent continues with other work. A subagent that cannot proceed without it
    reports `blocked` with that ID.

### A4 Decision inbox (engine + hook + skill)

- `engineering/.ai-eos/inbox.json` holds items
  `{ id: 'D-NNN', kind: 'plan'|'permission'|'question'|'finding'|'recovery'|'replan', summary, detail, options,
  recommended, blocks: [task_ids], created_at, status }`.
- `aieos inbox [--json]` lists them. The developer answers with `/ai-eos:decide D-001 <option> [D-002 <option> …]`:
  typed, recorded by the prompt hook, never by the model.
- An answered item releases what it parked:
  - for a plan item, the approval is recorded;
  - for a permission item, a **one-shot** allow for that exact command or path;
  - for a question, the answer is written to `requirements.md`;
  - for recovery, a reopen.
- The scheduler skips tasks blocked by open inbox items and keeps everything else running.
- Notification: a desktop or push notification and the live view band (`🛎 2 decisions waiting`) fire when an item
  opens. The live view lists items with their recommended option.

### A5 `/ai-eos:go <request>` (skill)

1. Run analyze with `--no-questions` under autopilot, so blocking-category questions go to the inbox.
2. Plan, then `plan check --submit`, which auto-approves inside the envelope.
3. Ship: run, review, verify, then commit.
4. Report.

At every stage it continues past parked items. It ends with one summary: what is done, what is parked (D-NNN with
recommended options), and the single `/ai-eos:decide …` line that would unblock it all. Typed again after
decisions, `/ai-eos:go` resumes where it stopped.

### A6 Fewer native prompts (tooling)

- `aieos report prompts` reads `prompts.jsonl` and groups the prompts that still occurred by tool, command and
  tag. It proposes `allow` rules for the read-only ones, the same way the existing `install-settings` template
  does. Nothing is applied automatically; `install-settings --auto --apply-suggested` writes them after the
  developer confirms.
- The live run report prints the prompt count per stage, so a regression is visible.

### A7 Recovery without stopping (engine)

- `recovery.auto_reopen: N`: when an item hits its attempt limit, the engine reopens it once with a fresh budget
  and the strongest model, recorded as `autopilot`, instead of BLOCKED.
- `recovery.auto_replan: 1`: still failing, the orchestrator may re-plan only that task, by splitting or
  narrowing it inside the envelope. The plan is re-approved by A2, or parked when it leaves the envelope.
- After that the item is BLOCKED and parked in the inbox. Other tasks keep running.

## Safety invariants (tests must prove each)

- The model can never record, widen or simulate an approval. The autopilot approval, `/ai-eos:decide` and plan
  approvals outside the envelope are typed by the human and recorded by the prompt hook. The policy is
  hash-bound, and editing it voids it.
- Never-list operations are never auto-allowed, whatever the config says.
- Every automatic decision is recorded with source `autopilot`, in approvals, events and the completion report.
- `autopilot.enabled: false`, or no valid approval, gives exactly the 1.7.0 behaviour.

## Work split (when implemented)

| Agent | Owns |
|---|---|
| R policy + auto-approval | `lib/autopilot.mjs` (new: envelope evaluation, never-list), `lib/preconditions.mjs`/`approvals.mjs` (autopilot approval source), `cmd/plan.mjs` (`--submit` path), config defaults and schema, prompt hook (`/ai-eos:autopilot approve`), tests |
| S guard categories + inbox | `lib/policy.mjs` (tag every ask, apply the policy), `lib/inbox.mjs` + `cmd/inbox.mjs` (new), guard hooks (park and deny), prompt hook (`/ai-eos:decide`), scheduler skip of parked tasks (`lib/schedule.mjs`), tests |
| T recovery + prompts report | `lib/recovery.mjs` (auto reopen), `lib/timing.mjs`/`cmd/report.mjs` (`report prompts`), `cmd/config.mjs` (`install-settings --apply-suggested`), tests |
| U skills, docs, live view | new `skills/go/SKILL.md`, analyze/plan/run/ship/verify/review/status under autopilot, the inbox in the live view (band + pane), docs (governance.md: the envelope and the never-list), CHANGELOG 1.8.0 |

## Acceptance

- AP-1: a plan inside the envelope is approved automatically, and one outside it parks D-NNN with reasons.
- AP-2: editing the autopilot block voids its approval.
- AP-3: allowed-tag asks pass; never-list asks never do; other asks park and deny.
- AP-4: `/ai-eos:decide` releases parked work.
- AP-5: the scheduler keeps unblocked tasks running.
- AP-6: auto reopen and auto re-plan stop after their budget and park.
- AP-7: a scripted `/ai-eos:go` on fixture P completes with zero prompts and one approval (the policy) in a live
  run.
- AP-8: autopilot disabled gives 1.7.0 behaviour (the full existing suite passes unchanged).
