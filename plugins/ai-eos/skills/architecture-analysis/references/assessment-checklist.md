# Architecture assessment checklist

## Boundaries and coupling
- Are layers (UI, API, domain, data) separated as the codebase intends? Any upward/cyclic imports?
- Is business logic duplicated between UI and server, or across services?
- Do modules expose narrow interfaces, or do callers reach into internals?

## Contracts
- Are request/response shapes validated at the boundary? Is the error model consistent?
- Are breaking changes avoided or versioned? Are consumers identified?
- Are events/messages schema-defined and idempotent to replay?

## Data
- Single owner per entity? Cross-service joins or shared tables?
- Migrations forward-only and reversible (or a documented forward fix)? Long-running migration risks?
- Transactions and concurrency (lost updates, race conditions)?

## Cross-cutting
- Authentication established once; authorization enforced near data access.
- Input validation, output encoding, error handling without leaking internals.
- Logging/auditing: who did what, without secrets or personal data in logs.
- Configuration via environment, not code; secrets via a secret store.

## Operability
- Health/readiness endpoints, metrics, alerting hooks.
- Timeouts, retries with backoff, circuit breaking for external calls.
- Graceful degradation and startup/shutdown behavior.

## Scalability and performance
- State held in process memory (limits horizontal scaling)?
- Unbounded queries, pagination, N+1 access patterns, synchronous heavy work on request paths.
