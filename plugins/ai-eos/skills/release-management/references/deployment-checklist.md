# Deployment checklist and rollback

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

## Before approval
- [ ] `aieos gate --for release` READY (all mandatory checks fresh PASS, no open blockers/recoveries)
- [ ] Version bumped in every version file; CHANGELOG entry matches release notes
- [ ] Migrations reviewed: order, duration, locking, reversibility
- [ ] New configuration/secrets provisioned in target environments (names listed, values never)
- [ ] Feature flags and defaults decided
- [ ] Monitoring/alerts cover the changed behavior
- [ ] Rollback plan written and owner named
- [ ] Release notes reviewed by the developer

## Rollback plan template

| Item | Value |
|---|---|
| Trigger | e.g. error rate > 2% for 5 min, health check failing, data integrity alarm |
| Previous version / artifact | e.g. `0.3.0` image `org/app:0.3.0` |
| Steps | 1. Redeploy previous artifact … 2. Revert config … 3. Data: run down-migration X / forward-fix Y |
| Data considerations | Irreversible migrations? Backups taken at? |
| Owner | name/role |
| Verification after rollback | health endpoint, smoke checks |

## Post-deployment validation
- Health/readiness endpoints respond as expected.
- Smoke checks for each changed requirement (configured as `deploy.post_deploy_checks`).
- No new errors in logs/metrics for the observation window.
