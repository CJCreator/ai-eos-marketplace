# Requirement status classification

| Status | Meaning | Evidence required |
|---|---|---|
| `COMPLETE` | All acceptance criteria are implemented, and behavior is confirmed by reading the logic and, where possible, a passing test | `path:line` of the implementation plus test name or observed run |
| `PARTIAL` | Some acceptance criteria are implemented; others are missing or wrong | Implemented parts with `path:line`; list of unmet criteria |
| `MISSING` | No implementation found after a real search | The searches performed (symbols, routes, strings, tests) and where |
| `UNVERIFIED` | Code that appears to implement it exists, but behavior could not be confirmed (no tests, cannot run, depends on unavailable services) | `path:line` and why it could not be verified |

## Rules

- A file named `health.js` is not evidence that health checks work. Read it.
- A passing test is evidence only if it asserts the acceptance criterion.
- Stubs (`TODO`, `NotImplemented`, HTTP 501, empty handlers, feature flags off) are `PARTIAL` or `MISSING`, never `COMPLETE`.
- When in doubt between two statuses, choose the less complete one and explain.
