---
name: release-management
description: AI-EOS procedure, used only inside an AI-EOS workflow (the project has engineering/.ai-eos/). Prepares a release candidate: readiness gate, version proposal, change summary by requirement, release notes, deployment checklist and rollback plan, followed by human approval, gated deployment and post-deployment validation. Used by /ai-eos:release (Stage 8).
user-invocable: false
---

# Release management (Stage 8)

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.
**Roles:** the release-engineer agent performs steps 1–3 (it reads the gate and writes release-notes narrative only).
Steps 4–7 are **orchestrator-only**: the engine denies `release prepare|mark-*`, `check run` and `recovery` to subagents.

## Objective

Ship only verified work, with complete notes, a tested way back, and an explicit human decision for every deployment.

## Required inputs

- Workflow `COMPLETED` with a passing release gate (`aieos gate --for release`).
- `engineering/checks.md`, `progress.md` (traceability), `review-report.md` (open findings), `decisions.md`.
- `ai-eos.config.json → deploy.commands` and `deploy.post_deploy_checks`.

## Execution workflow

1. **Readiness (agent or orchestrator).** `aieos gate --for release`. Any unmet item stops the release. Report it.
2. **Version (agent).** Propose semver from delivered changes: breaking → major, feature → minor, fix → patch.
   Version-file and CHANGELOG edits must already have been made by a planned `REL-` task before verification. At
   release time nothing outside `engineering/` may change, or the evidence becomes stale.
3. **Release notes (agent).** Fill the narrative sections of `engineering/release-notes.md` (see
   [references/deployment-checklist.md](references/deployment-checklist.md)): summary, changes by requirement with
   evidence IDs, known issues and accepted risks (open majors must appear here), security findings (severities only),
   deployment checklist, rollback plan, post-deployment validation.
4. **Prepare (orchestrator).** `aieos release prepare --version <v>` → release `AWAITING_APPROVAL`, bound to the notes.
5. **Approval (developer).** The developer reviews the notes and types `/ai-eos:decide approve release`. Nobody else can, and autopilot never does.
   Editing the notes afterwards invalidates the approval.
6. **Deploy (orchestrator, only when the developer asks).** Show the exact configured command, get the developer's
   explicit confirmation, run it, then `aieos release mark-deployed`. On failure: stop, report, and roll back only
   with the developer's confirmation.
7. **Post-deployment validation (orchestrator, only when authorized).** `aieos check run` each
   `post_deploy_checks` ID (registered as non-mandatory checks), then `aieos release mark-validated`.

## Rules and constraints

- Production deployment, publishing, tagging and infrastructure changes need explicit human approval and confirmation.
- Never deploy from a workflow that is not `COMPLETED`, or with open blocker findings or recovery items.
- Never put secret values in release notes, checklists or logs.

## Expected outputs

- `engineering/release-notes.md` complete; release status progressing `AWAITING_APPROVAL → APPROVED → DEPLOYED → VALIDATED`.

## Validation requirements

- Readiness section shows READY. Every requirement in scope appears under "Changes by requirement" with evidence.
- Rollback plan names the previous version/artifact and concrete steps.

## Failure handling

- Gate fails: return to verification/recovery; do not prepare a release.
- Deployment fails: no retries without the developer; capture output; recommend rollback per plan.
- Post-deploy check fails: report immediately, recommend rollback, and record it via `aieos recovery open`.
