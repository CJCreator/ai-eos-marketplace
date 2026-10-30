# Requirement format and examples

## Template

```markdown
## REQ-004 — Export tasks as CSV

| Field | Value |
|---|---|
| Type | functional |
| Priority | medium |
| Status | approved |
| Business value | Lets managers analyze workload in spreadsheets (OPS-77) |
| Verification method | test |
| Dependencies | REQ-001 (task list API) |
| Risks | Large exports may time out |

**Description:** Authenticated users can download their visible tasks as a CSV file.

**Functional expectations:**
- The export contains only tasks the user can see in the UI.
- Columns: id, title, status, created_at (ISO 8601, UTC).

**Acceptance criteria:**
- AC-1: Given a user with 3 visible tasks, when they request `GET /api/tasks.csv`, then the response is 200,
  `text/csv`, with a header row and 3 data rows.
- AC-2: Given a task title containing a comma, when exported, then the field is quoted per RFC 4180.
- AC-3: Given an unauthenticated request, when `GET /api/tasks.csv` is called, then the response is 401.
```

## Good vs. weak acceptance criteria

| Weak | Testable |
|---|---|
| "Export should be fast" | "Given 10,000 tasks, the export completes in under 5 s on the CI runner" (only if the source states a target) |
| "Handle errors gracefully" | "Given the database is unavailable, the endpoint returns 503 with `{ error: 'unavailable' }`" |
| "Secure endpoint" | "Given a user without the `export` permission, the endpoint returns 403" |

## Splitting rules

- One requirement per observable capability. "Users can export and import CSV" is two requirements.
- Non-functional targets that apply to many requirements get their own `non-functional` requirement and are
  referenced as dependencies.

## Questions

Write questions so the developer can answer quickly, with a recommended default:

> Q3 (REQ-004): Should archived tasks be included in the export? Recommended: no, matching the UI list.
