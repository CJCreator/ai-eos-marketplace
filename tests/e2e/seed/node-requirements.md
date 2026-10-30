## Requirements (seeded for scenario C)

## REQ-001 — Health endpoint

| Field | Value |
|---|---|
| Type | functional |
| Priority | high |
| Status | approved |
| Business value | Operations can check service health without logs (OPS-42) |
| Verification method | test |
| Dependencies | — |
| Risks | — |

**Description:** The backend exposes a health endpoint.

**Functional expectations:**
- `GET /api/health` returns HTTP 200 with JSON `{ "status": "ok", "version": "<package.json version>" }`.

**Acceptance criteria:**
- AC-1: Given the service is running, when `GET /api/health` is called, then the response is 200 with `status` `ok` and `version` equal to the package.json version.

## REQ-002 — Status badge

| Field | Value |
|---|---|
| Type | functional |
| Priority | medium |
| Status | approved |
| Business value | Users see service status at a glance (OPS-42) |
| Verification method | test |
| Dependencies | REQ-001 (contract only) |
| Risks | — |

**Description:** The web UI renders a status badge.

**Functional expectations:**
- A pure function renders `Service: ok` or `Service: unavailable` with `role="status"`.

**Acceptance criteria:**
- AC-1: Given a healthy status, when the badge renders, then it reads "Service: ok" and has role="status".
- AC-2: Given an unavailable status, when the badge renders, then it reads "Service: unavailable".
