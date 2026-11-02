# Agent guide

All agents are plugin subagents invoked as `ai-eos:<name>`. Each runs on a model chosen for its work (see
[Model routing](#model-routing)).
None has the `Agent` tool, so orchestration stays in the main session. Plugin agents cannot carry their own hooks or
permission modes; least privilege comes from their `tools` list plus the plugin's hooks.

## Model routing

Each dispatch runs on the model suited to the work, not on your session's model. The engine decides
(`scripts/lib/models.mjs`), so the choice is deterministic; the orchestrator passes it as the Agent tool's `model`
on every dispatch. Agent files declare `model: inherit`, so a dispatch without an explicit model (routing disabled)
really runs on your session's model.

| Work | Model | Why |
|---|---|---|
| code-reviewer, security-engineer, architecture-analyst | opus (sonnet for small, non-sensitive diffs) | Judgment and missed defects are expensive |
| requirement-analyst, repository-analyst, release-engineer | sonnet | Structured extraction and writing over many files |
| task-planner | opus | Decomposition, ownership and dependencies decide the run's width; mistakes are expensive |
| Implementation task, complexity XS | haiku | Small, fully specified change: fastest |
| Implementation task, complexity S / M | sonnet | Strong, fast coding |
| Implementation task, complexity L / XL | opus | Cross-cutting change |
| P2 (`permission_level`) or `critical` task | at least opus | Auth, migrations, dependencies, CI |
| Correction after a failed check | one step up per failed attempt (haiku → sonnet → opus) | The first model was not enough |
| `regulated: true` | security-engineer and code-reviewer at least opus | |

Your session model stays the orchestrator. See the table for a project with `aieos config models`. Override in
`engineering/ai-eos.config.json`:

```json
"models": {
  "enabled": true,
  "agents": { "code-reviewer": "sonnet" },
  "by_complexity": { "XS": "haiku", "S": "sonnet", "M": "sonnet", "L": "opus", "XL": "opus" },
  "sensitive_min": "opus",
  "escalate_on_recovery": true
}
```

Reviews: `aieos config models --review` sizes the diff against the base. Up to `review_small_diff_lines` (150)
changed lines with no sensitive (P2) file → reviewers run on `review_small_model` (sonnet); otherwise the table
above. `regulated` keeps code and security review on opus.

Values: `haiku`, `sonnet`, `opus`, `fable` or `inherit` (session model): the aliases the Agent tool's `model`
parameter accepts. The recovery ladder (haiku → sonnet → opus) and the P2 floor only apply to ladder values. An `agents` entry wins over
complexity routing. `"enabled": false` makes every agent use your session model. A dispatch after an invalid report
or a `failed` report steps up one model, like a failed correction.

## Responsibility matrix

| Agent | Stage | Tools | May write (hook-enforced) | Preloaded skills | Must not |
|---|---|---|---|---|---|
| requirement-analyst | 0 | Read, Grep, Glob, Bash (`claim` only), Write, Edit | `engineering/**` (fragment mode: only the fragment of the ID it claimed) | requirement-intelligence | modify code; invent requirements; use IDs outside its range |
| repository-analyst | 1 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` (shard mode: only the fragment of the ID it claimed) | repository-intelligence | modify code; infer status from file names |
| architecture-analyst | 1, 4 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` | architecture-analysis | implement architectural changes |
| frontend-engineer | 3 | Read, Grep, Glob, Edit, Write, Bash | claimed task files (+ `engineering/*.md` notes) | test-strategy | edit outside ownership; bypass design system |
| backend-engineer | 3 | Read, Grep, Glob, Edit, Write, Bash | claimed task files | test-strategy, security-assessment | unapproved P2 changes |
| qa-engineer | 3, 5 | Read, Grep, Glob, Edit, Write, Bash | claimed test files | test-strategy, quality-assurance | report proposed tests as executed |
| security-engineer | 4, 5 | Read, Grep, Glob, Bash | findings only | security-assessment | print secrets; claim compliance |
| task-planner | 2 | Read, Grep, Glob, Bash (`claim` only), Write | only the draft `engineering/.ai-eos/drafts/<TASK>.json` of the ID it claimed | engineering-planning, test-strategy | write source, `tasks.json` or `plan.md` |
| code-reviewer | 4 | Read, Grep, Glob, Bash | nothing | code-review | approve unread code |
| release-engineer | 8 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**`, claimed version files | release-management, documentation-management | deploy |

Fan-out modes: several `repository-analyst`s (one per shard from `aieos analyze shards`) and `requirement-analyst`s
(one per source document, each with a reserved REQ ID range) write fragments under `engineering/.ai-eos/analysis/`,
merged by `aieos analyze merge`; several `task-planner`s (one per requirement group, `PLANDR-NNN`) write drafts under
`engineering/.ai-eos/drafts/`, merged by `aieos plan merge`. The policy lets each write only its own file there.

**Ad-hoc binding (1.7).** Every analyst, planner and reviewer is dispatched under a reserved ID (`REPO-`, `REQAN-`,
`ARCHAN-`, `PLANDR-`, `REVIEW-`, `SEC-`, `ARCHREV-`, `QAREV-`): the orchestrator runs
`aieos lock reserve <ID> --agent <type>` before the dispatch, and the agent's first command is `aieos claim <ID>`,
which binds its `agent_id` to the reservation. A fragment or draft may be written only under the ID bound to the
writing agent; an unbound agent is told "run `aieos claim <ID>` first". The requirement analyst and task planner
have Bash for that one command only. The reservation is released when the agent stops.

Read-only agents' Bash commands are also checked: mutations outside `engineering/`, git state changes and package
installs are denied.

## Report contract

Every agent ends its final message with one fenced `json` block matching `schemas/agent-report.schema.json`:

```json
{
  "task_id": "FE-001",
  "agent": "frontend-engineer",
  "status": "completed",
  "requirements_addressed": ["REQ-001"],
  "files_inspected": [],
  "files_created": [],
  "files_modified": [],
  "implementation_summary": "",
  "tests_executed": [],
  "evidence": [],
  "blockers": [],
  "risks": [],
  "handoff": ""
}
```

Optional fields: `tests_proposed`, `findings` (severity, title, file, line, requirement_ids, recommendation),
`questions`. The SubagentStop hook:

1. extracts the last fenced JSON block;
2. validates it against the schema and checks that `agent` matches the real agent type;
3. if invalid, sends the agent back once with the errors (`decision: block`);
4. if valid, stores `engineering/.ai-eos/reports/<TASK>.json` (+ history), moves the task
   `IN_PROGRESS → REPORTED/BLOCKED/FAILED`, releases its lock, and imports `findings` into the review.

A `completed` report never verifies a task. `aieos task done` requires fresh PASS evidence produced after the report.

**Parked calls (1.8).** Under an approved autopilot policy, a tool call outside the envelope is denied with
"parked as D-NNN: <reason>" and the decision goes to the developer's inbox. Every agent's definition tells it not to
retry or work around the call, but to finish what it can and report `status: "blocked"` with that ID and reason in
`blockers` (for example `"D-004 parked: npm install left-pad (dependency not in the allowlist)"`). The task waits for
`/ai-eos:decide D-004 <option>`; the scheduler keeps dispatching the others, and the orchestrator re-dispatches the
task once the item is answered.

## Task packets

`aieos task packet <TASK>` renders `templates/task-packet.md` with the task's requirements, ownership, acceptance
criteria, validation commands, expected outputs, the exact `claim` command (absolute path), and a report example.
The orchestrator passes it verbatim as the agent prompt.

## Adding an agent

1. Create `agents/<name>.md` with `name`, `description`, `tools`, `model: inherit`, optional `skills`.
2. If it edits code, add it to `IMPLEMENTATION_AGENTS` in `scripts/lib/agents.mjs` and to the `agent` enums in
   `schemas/task.schema.json` and `schemas/agent-report.schema.json`.
3. End the body with the report contract. Run `npm test`. The structure tests check all of this.
