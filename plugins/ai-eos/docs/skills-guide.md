# Skills guide

AI-EOS ships 20 skills in `skills/<name>/SKILL.md`.

## Command skills (developer entry points)

`analyze`, `plan`, `run`, `verify`, `review`, `release`, `ship` (run → review → verify in one command) and `status`
(read-only). These are invoked as `/ai-eos:<name>`. They use
`disable-model-invocation: true`, verified in Claude Code 2.1.314 to make the Skill tool refuse model-initiated
calls, so only you can start them. They use `$ARGUMENTS` and call the engine through
`${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs`, which resolves on every machine.

`/ai-eos-live open|close|toggle` is not a skill: the hooks module registers it (`hooks/register.tsx`) for the live
view pane. It is display only and shares nothing with the command skills above.

The spec's `commands/` directory is the documented *older* plugin format. AI-EOS uses the current
`skills/<name>/SKILL.md` layout, with identical invocation.

## Procedure skills (loaded on demand)

Hidden from the slash menu (`user-invocable: false`) but available to the orchestrator and preloaded into agents via
their `skills:` frontmatter. Each has the sections Objective, Required inputs, Execution workflow, Rules and
constraints, Expected outputs, Validation requirements and Failure handling (enforced by the structure tests).

| Skill | Stage | Used by | References |
|---|---|---|---|
| requirement-intelligence | 0 | requirement-analyst, /ai-eos:analyze | requirement-format, nfr-checklist |
| repository-intelligence | 1 | repository-analyst | stack-signals, status-classification |
| architecture-analysis | 1, 4 | architecture-analyst | assessment-checklist |
| engineering-planning | 2 | /ai-eos:plan, task-planner | task-decomposition |
| multi-agent-execution | 3 | /ai-eos:run | dispatch-protocol |
| test-strategy | 2, 3, 5 | engineers, qa-engineer, task-planner, /ai-eos:plan | test-levels-by-stack |
| quality-assurance | 5 | /ai-eos:verify (orchestrator) | check-catalog-by-stack |
| security-assessment | 4, 5 | security-engineer, backend-engineer | security-checklist, regulated-data |
| code-review | 4 | code-reviewer, /ai-eos:review | review-checklist |
| failure-recovery | 6 | /ai-eos:verify, /ai-eos:run | failure-taxonomy |
| documentation-management | 7 | release-engineer, orchestrator | doc-sync-rules |
| release-management | 8 | release-engineer, /ai-eos:release | deployment-checklist |

Progressive disclosure: only skill descriptions are always loaded (about 3.2k tokens for the whole plugin per
`claude plugin details`). Bodies load when a skill fires; references only when the body points to them.

## Adding a skill

1. `skills/<name>/SKILL.md` with `name`, a third-person `description` saying what it does and when to use it,
   and `user-invocable: false` for procedures.
2. Write the seven sections; move long material into `references/` and link it relatively.
3. Run `npm test` and `npm run validate`.
