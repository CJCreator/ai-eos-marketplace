# Review checklist and severity rubric

## Correctness
- Each acceptance criterion is implemented and observable; no criterion silently reinterpreted.
- Boundaries: empty, null/undefined, zero, max length, off-by-one, time zones, encodings.
- Error paths: failures handled or propagated deliberately; no swallowed exceptions; resources released.
- Concurrency: shared state, async ordering, idempotency of retries.

## Contracts and integration
- API shapes, status codes and error formats match the documented contract and existing clients.
- Changes to shared types/schemas are reflected in every consumer in scope.
- Migrations match model changes; reversible or with a documented forward fix.

## Maintainability
- Follows the surrounding code's patterns, naming and layering; reuses existing helpers.
- No dead code, debug output, commented-out blocks, or TODOs without a tracked follow-up.
- Complexity proportional to the problem.

## Performance
- No N+1 queries, unbounded loops over user data, synchronous heavy work on request paths, or unnecessary re-renders.

## Tests
- Tests assert the acceptance criteria (not just "no crash"); failure cases covered; deterministic.
- No weakened assertions, skipped tests, or snapshot updates hiding regressions.

## Severity rubric

| Severity | Meaning | Gate effect |
|---|---|---|
| `blocker` | Wrong behavior for a requirement, data loss/corruption, security exposure, broken contract, failing build | Blocks completion until fixed (PASS evidence) or accepted by a human |
| `major` | Likely defect in realistic edge cases, missing error handling on an external call, significant maintainability risk | Must be fixed or explicitly accepted before release |
| `minor` | Small correctness or clarity issue with low impact | Follow-up |
| `info` | Observation or suggestion | None |
