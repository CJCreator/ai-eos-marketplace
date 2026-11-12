# Release management

This page covers two things: releasing **your project** with AI-EOS, and releasing **AI-EOS itself** to your team.

## Releasing a project with AI-EOS

1. Finish verification: `/ai-eos:go` until the gate reports `COMPLETED`.
2. Include version files and `CHANGELOG.md` in the plan as a `release-engineer` task, so the bump is verified with
   everything else (a later bump would make evidence stale).
3. `/ai-eos:release <version>`: readiness gate, release notes (changes by requirement with evidence IDs, known issues,
   security findings, deployment checklist, rollback plan, post-deploy validation). Release → `AWAITING_APPROVAL`.
4. Review `engineering/release-notes.md`, then type `/ai-eos:decide approve release`. Editing the notes afterwards
   invalidates the approval.
5. `/ai-eos:release deploy` runs `deploy.commands` from `ai-eos.config.json`. The guard asks you to confirm the exact
   command. Without an approval, deploy/publish/infra commands are denied.
6. `/ai-eos:release verify-deploy` runs `deploy.post_deploy_checks` and records `VALIDATED`.

Configure deployment per project:

```json
"deploy": {
  "commands": ["npm run deploy:prod"],
  "post_deploy_checks": ["CHK-SMOKE-PROD"]
}
```

Unknown deploy scripts should be declared in `guards.extra_deploy_commands` (regular expressions) so they are gated.

## Releasing AI-EOS itself

1. Make changes on a branch; run `npm run lint`, `npm run typecheck`, `npm test` and `npm run validate`. Tests run in parallel; `AIEOS_TEST_CONCURRENCY=1` forces serial runs.
2. Optional: `npm run test:e2e` for live scenarios (spends model tokens; each run is budget-capped).
3. Update `plugins/ai-eos/CHANGELOG.md`. Bump the version (semver) in **both**
   `plugins/ai-eos/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` (a structure test enforces that
   they match and that the changelog has the entry).
4. Merge to the default branch. The `release-tags` workflow creates the annotated tag `vX.Y.Z` on the merge commit
   (it needs workflow write permission: Settings → Actions → General → Workflow permissions). To tag by hand instead:
   `git tag -a vX.Y.Z -m "AI-EOS X.Y.Z" && git push origin vX.Y.Z`. Missing historical tags are created once with
   Actions → release-tags → Run workflow → `backfill` = true. The settings template's marketplace `ref` must equal this
   tag (a structure test and the CI `validate` job enforce it), so projects that use it get this release.
5. Announce: developers run `claude plugin marketplace update ai-eos-marketplace` and
   `claude plugin update ai-eos@ai-eos-marketplace` (or enable `autoUpdate` for the marketplace).
6. Rollback: revert the default branch to the previous release (developers' next update downgrades), or publish a
   fix-forward release. Teams that pin `#vX.Y.Z` move only when they change the pin.

### Versioning rules

| Change | Bump |
|---|---|
| Breaking: removed/renamed command, artifact format change requiring migration, stricter default gates | major |
| New command option, agent, skill, check, guard rule (non-breaking) | minor |
| Fixes, docs, rule tuning without behavior change for compliant workflows | patch |

Artifact schemas carry `schema_version` (`state.json`, `tasks.json` and `ai-eos.config.json`). Any change to
`engineering/.ai-eos` formats must keep reading older files or ship a migration step in `scripts/lib/migrate.mjs` that
`aieos migrate` runs; a file written by a newer plugin is refused with a clear error. List the upgrade steps in the
changelog.

### CI for the marketplace repository

`.github/workflows/ci.yml` runs a fast job first (`npm run lint`, `npm run typecheck`, the unit suite), then the
self-tests on Linux, Windows and macOS with Node 20 and 22 (macOS is required), and validates the manifests with the
Claude Code CLI. `npm run test:live` runs the live view module's tests (`claude plugin test plugins/ai-eos`). Adapt it to
your git host's CI if you do not use GitHub.
