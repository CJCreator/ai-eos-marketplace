# Task decomposition guide

## Sizing

| Complexity | Typical scope | Model the agent runs on (default routing) |
|---|---|---|
| XS | One function or config value plus a test | haiku (fastest) |
| S | One endpoint/component plus tests | sonnet |
| M | A feature slice across 3–6 files in one layer | sonnet |
| L | A cross-cutting change in one layer; consider splitting | opus |
| XL | Too big. Split it. | opus |

Complexity selects the implementing agent's model, so size honestly: underrating a task puts a weaker model on
it, and overrating slows the run. `"permission_level": "P2"` and `"priority": "critical"` raise the model to opus.
Small, well-specified tasks are the fastest path: they run on fast models and in parallel.

## Agent assignment

| Work | Agent |
|---|---|
| UI components, client state, styling, accessibility, frontend tests | `frontend-engineer` |
| APIs, business logic, data access, validation, auth, backend tests | `backend-engineer` |
| Cross-cutting test suites, E2E, regression packs, test infrastructure | `qa-engineer` |
| Version files, CHANGELOG, release scripts | `release-engineer` |
| Analysis/review deliverables (no code) | analysts, `security-engineer`, `code-reviewer` |

## Ownership patterns (root-anchored globs)

- Backend feature: `["src/server/health/**", "test/server/health*.test.js"]`
- Frontend feature: `["src/frontend/components/StatusBadge*", "test/frontend/status-badge*.test.js"]`
- Shared router file owned by one task: `["src/server/routes.js"]`; other backend tasks depend on it.
- Avoid `src/**` unless the task truly spans everything (it serializes every other task).

## Plan for width

The scheduler dispatches any ready task, from any wave, highest critical-path rank first. The rank is the task's
weight (XS 1, S 2, M 3, L 5, XL 8) plus its heaviest chain of dependents. Wall time is bounded by the critical path,
not by the number of tasks, so:

- **Narrow ownership.** Two tasks with overlapping globs never run together, whatever their dependencies.
- **Split the critical path.** An XL or L task with dependents is the first to split; independent pieces can then run
  side by side and unblock dependents sooner.
- **Real dependencies only.** Depend on an interface by agreeing on its contract (see `FE-001` below), not by
  waiting for the implementation.
- **Read `plan check`.** Its parallelism line reports `max_width`, the critical path and the speedup (total weight /
  critical length; near 1 means the plan is effectively serial). Each "serialized by ownership overlap" warning names
  the two tasks and the globs; narrow them before submitting.
- **Read the estimate.** `estimate: ~1h10m with 7 slots (waves ~2h05m, one agent ~4h30m)` simulates the scheduler with
  minutes per complexity (the median of past workflows once there are 3 samples, else `estimates` in the config).
  Over `time_budget_minutes`, `plan check` names the L/XL tasks on the critical path: split those first.

## Example tasks.json

```json
{
  "schema_version": 1,
  "plan_id": "PLAN-001",
  "summary": "Health endpoint and status badge (OPS-42)",
  "tasks": [
    {
      "task_id": "BE-001",
      "requirement_ids": ["REQ-001"],
      "title": "Add GET /api/health",
      "description": "Return { status: 'ok', version } using the package.json version read at startup.",
      "agent": "backend-engineer",
      "priority": "high",
      "depends_on": [],
      "files_owned": ["src/server/**", "test/api*.test.js"],
      "files_read": ["package.json"],
      "acceptance_criteria": ["GET /api/health returns 200 and { status: 'ok', version: <package.json version> }"],
      "validation": [{ "check_id": "CHK-BE-001-UNIT", "name": "health contract tests", "command": "node --test test/api-health.test.js", "category": "unit" }],
      "expected_outputs": ["route handler", "contract test"],
      "complexity": "S",
      "status": "PENDING"
    },
    {
      "task_id": "FE-001",
      "requirement_ids": ["REQ-002"],
      "title": "Status badge",
      "description": "Render 'Service: ok' / 'Service: unavailable' with role=status from /api/health.",
      "agent": "frontend-engineer",
      "priority": "medium",
      "depends_on": [],
      "files_owned": ["src/frontend/**", "public/**", "test/render*.test.js"],
      "acceptance_criteria": ["Badge shows Service: ok when /api/health returns ok", "Badge has role=status"],
      "validation": [{ "check_id": "CHK-FE-001-UNIT", "name": "badge tests", "command": "node --test test/render-badge.test.js", "category": "unit" }],
      "expected_outputs": ["badge renderer", "unit tests"],
      "complexity": "S",
      "status": "PENDING"
    }
  ]
}
```

`FE-001` does not depend on `BE-001`: it is built and tested against the agreed contract. That lets both run at
once. If the frontend needed the backend running for its tests, it would depend on `BE-001`.

Each task's check runs only its own tests, so one task's result never depends on another agent's unfinished work.
The full suite (`npm test`) is a project-wide mandatory check (`CHK-NODE-UNIT`) run during integration and
verification.

## Task ID prefixes

| Plan tasks | Reserved for ad-hoc dispatches (never in tasks.json) |
|---|---|
| `BE-`, `FE-`, `QA-`, `REL-`, `DOC-` | `REQAN-`, `REPO-`, `ARCHAN-`, `ARCHREV-`, `REVIEW-`, `SEC-`, `QAREV-`, `RELNOTE-`, `PLANDR-` |

For ad-hoc dispatches, NNN is the next number not yet present in `engineering/.ai-eos/reports/`. With task planners,
each group uses its own hundred (`BE-100…199` for group 1, `BE-200…299` for group 2), so drafts never collide.
