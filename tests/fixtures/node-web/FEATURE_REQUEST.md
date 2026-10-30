# Feature request: service health and status badge

**From:** Operations team · **Ticket:** OPS-42

Operations needs to know whether the task tracker is healthy without opening logs.

1. The backend must expose `GET /api/health` returning HTTP 200 and JSON `{ "status": "ok", "version": "<package.json version>" }`.
2. The web UI must show a small status badge reading "Service: ok" (or "Service: unavailable" when the health
   call fails). The badge must be readable by screen readers.
3. Existing task list behavior must not change.

Out of scope: authentication for the health endpoint, metrics.
