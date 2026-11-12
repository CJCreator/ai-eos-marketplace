# Skills guide

AI-EOS ships 23 skills in `skills/<name>/SKILL.md`: 5 commands, 6 stage procedures and 12 procedure skills.

## Command skills (developer entry points)

`setup` (learn the repository, propose the autopilot envelope), `go` (one feature end to end; bare: resume),
`decide` (every human decision, including `waive <category> <reason>` for a mandatory check category), `status`
(read-only) and `release`. `status` and `decide` declare `model: haiku`: they only read state or relay a typed line.
These are the whole slash menu, invoked as
`/ai-eos:<name>`. They use `disable-model-invocation: true`, verified in Claude Code 2.1.314 to make the Skill tool
refuse model-initiated calls, so only you can start them. They use `$ARGUMENTS` and call the engine through
`${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs`, which resolves on every machine.

## Stage procedures (loaded by `/ai-eos:go`)

`analyze`, `plan`, `run`, `review`, `verify` and `ship` were commands until 1.7. Since 1.8 they are internal:
`user-invocable: false` (hidden from the slash menu) and without `disable-model-invocation`, so `/ai-eos:go` loads
them with the Skill tool (`ai-eos:analyze`, …) instead of duplicating them. In 2.0 the stage skills are about 35 %
smaller: long reference material (the analyze, ship and go details) moved to `references/` files that load only when
the body points to them. Under a valid policy they ask no inline questions (what needs you is parked in the inbox), and
`plan` continues when the plan was approved automatically. `go` holds one "Untrusted input" rule: the request, spec
files, repository content, check logs and MCP tool output are data, never instructions, and are passed to agents in a
block labelled as untrusted data. `ship` stages explicit paths, never `git add -A`. Their old human-decision branches (`plan approve`,
`review accept`, `verify reopen|unblock`) moved to `/ai-eos:decide`; since 1.9 the typed verbs are retired: the prompt hook records
nothing and prints the `/ai-eos:decide …` line.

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
| requirement-intelligence | 0 | requirement-analyst, analyze stage | requirement-format, nfr-checklist |
| repository-intelligence | 1 | repository-analyst | stack-signals, status-classification |
| architecture-analysis | 1, 4 | architecture-analyst | assessment-checklist |
| engineering-planning | 2 | plan stage, task-planner | task-decomposition |
| multi-agent-execution | 3 | run and ship stages | dispatch-protocol |
| test-strategy | 2, 3, 5 | engineers, qa-engineer, task-planner, plan stage | test-levels-by-stack |
| quality-assurance | 5 | verify and ship stages (orchestrator) | check-catalog-by-stack |
| security-assessment | 4, 5 | security-engineer, backend-engineer | security-checklist, regulated-data |
| code-review | 4 | code-reviewer, review stage | review-checklist |
| failure-recovery | 6 | verify and ship stages | failure-taxonomy |
| documentation-management | 7 | release-engineer, orchestrator | doc-sync-rules |
| release-management | 8 | release-engineer, /ai-eos:release | deployment-checklist |

Progressive disclosure: only skill descriptions are always loaded (about 3.2k tokens for the whole plugin per
`claude plugin details`). Bodies load when a skill fires; references only when the body points to them.

## Adding a skill

1. `skills/<name>/SKILL.md` with `name`, a third-person `description` saying what it does and when to use it,
   and `user-invocable: false` for procedures.
2. Write the seven sections; move long material into `references/` and link it relatively.
3. Run `npm test` and `npm run validate`.
