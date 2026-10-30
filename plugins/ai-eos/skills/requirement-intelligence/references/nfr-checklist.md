# Non-functional requirement checklist

Record an NFR only when the source states it or an explicit constraint implies it. Otherwise ask.

| Area | Questions to resolve |
|---|---|
| Performance | Latency/throughput targets? Data volumes? Peak load? |
| Scalability | Expected growth? Horizontal scaling assumptions? |
| Availability / reliability | Uptime target? Degraded-mode behavior? Retry/timeout policy? |
| Security | Authentication method? Authorization model (roles/permissions)? Input trust boundaries? |
| Privacy | Personal data (PII) or health data (PHI) involved? Minimization, retention, deletion, consent? |
| Auditability | Who did what, when: which actions must be logged and retained, for how long? |
| Compliance | Named regulations or internal policies (express as verifiable controls, never "is compliant")? |
| Accessibility | Target standard (e.g. WCAG 2.2 AA)? Screen-reader and keyboard requirements? |
| Compatibility | Browsers, OS versions, devices, API versions that must keep working? |
| Observability | Required logs, metrics, alerts, health endpoints? |
| Maintainability | Coding standards, documentation obligations, supported runtime versions? |
| Internationalization | Locales, time zones, currencies, text direction? |
| Data integrity | Consistency, idempotency, concurrency rules, backups? |
| Deployment | Environments, release windows, rollback expectations, feature flags? |

For regulated (e.g. healthcare) projects, also capture: data classification per field, encryption expectations,
audit trail scope, break-glass access, retention schedule, and who signs off on validation.
