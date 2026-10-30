# Agent guide

All agents are plugin subagents invoked as `ai-eos:<name>` with `model: inherit` (they use your session's model).
None has the `Agent` tool, so orchestration stays in the main session. Plugin agents cannot carry their own hooks or
permission modes; least privilege comes from their `tools` list plus the plugin's hooks.

## Responsibility matrix

| Agent | Stage | Tools | May write (hook-enforced) | Preloaded skills | Must not |
|---|---|---|---|---|---|
| requirement-analyst | 0 | Read, Grep, Glob, Write, Edit | `engineering/**` | requirement-intelligence | modify code; invent requirements |
| repository-analyst | 1 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` | repository-intelligence | modify code; infer status from file names |
| architecture-analyst | 1, 4 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` | architecture-analysis | implement architectural changes |
| frontend-engineer | 3 | Read, Grep, Glob, Edit, Write, Bash | claimed task files (+ `engineering/*.md` notes) | test-strategy | edit outside ownership; bypass design system |
| backend-engineer | 3 | Read, Grep, Glob, Edit, Write, Bash | claimed task files | test-strategy, security-assessment | unapproved P2 changes |
| qa-engineer | 3, 5 | Read, Grep, Glob, Edit, Write, Bash | claimed test files | test-strategy, quality-assurance | report proposed tests as executed |
| security-engineer | 4, 5 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**` | security-assessment | print secrets; claim compliance |
| code-reviewer | 4 | Read, Grep, Glob, Bash | nothing | code-review | approve unread code |
| release-engineer | 8 | Read, Grep, Glob, Bash, Write, Edit | `engineering/**`, claimed version files | release-management, documentation-management | deploy |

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

## Task packets

`aieos task packet <TASK>` renders `templates/task-packet.md` with the task's requirements, ownership, acceptance
criteria, validation commands, expected outputs, the exact `claim` command (absolute path), and a report example.
The orchestrator passes it verbatim as the agent prompt.

## Adding an agent

1. Create `agents/<name>.md` with `name`, `description`, `tools`, `model: inherit`, optional `skills`.
2. If it edits code, add it to `IMPLEMENTATION_AGENTS` in `scripts/lib/agents.mjs` and to the `agent` enums in
   `schemas/task.schema.json` and `schemas/agent-report.schema.json`.
3. End the body with the report contract. Run `npm test`. The structure tests check all of this.
