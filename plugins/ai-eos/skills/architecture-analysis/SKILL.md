---
name: architecture-analysis
description: AI-EOS procedure, used only inside an AI-EOS workflow (the project has engineering/.ai-eos/). Assesses module boundaries, service relationships, API contracts, data design, cross-cutting concerns, scalability and architectural risk, and reviews whether changes respect them, producing engineering/architecture.md and review findings. Used by the architecture-analyst agent (Stages 1 and 4).
user-invocable: false
---

# Architecture analysis

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

## Objective

Describe the architecture as built, judge proposed and completed changes against it, and recommend improvements
that humans approve, without implementing them.

## Required inputs

- The code itself, `aieos detect` output and `engineering/requirements.md`. During analysis (`/ai-eos:setup`, `/ai-eos:go`),
  `repo-analysis.md` is written concurrently by another agent. Do not depend on it.
- For review: changed files, related task IDs, agent reports, and the plan.

## Execution workflow

1. **Component map from code.** Derive components from imports, routing, dependency injection and data access,
   not from directory names. Record responsibilities and owned data.
2. **Relationships.** Draw dependencies (Mermaid in `architecture.md`). Flag cycles and layer violations.
3. **Contracts.** For each API/event/queue: producer, consumers, schema, error model, versioning, evidence.
4. **Data design.** Entities, ownership, consistency boundaries, migration strategy, multi-tenancy.
5. **Cross-cutting concerns.** Walk [references/assessment-checklist.md](references/assessment-checklist.md).
6. **Scalability and performance.** Stateful components, hot paths, N+1 patterns, unbounded work.
7. **Risks.** Likelihood × impact with mitigation, in `architecture.md` and in the report's `risks`. The orchestrator
   owns `engineering/risks.md`.
8. **Recommendations.** Concrete, with rationale. Mark changes to boundaries, schemas, auth or infrastructure
   as **P2: requires approval**.
9. **Review mode.** For each changed file, check: right layer? existing abstractions reused? contract compatibility?
   data ownership respected? new coupling? Report deviations as findings with file and line.

## Rules and constraints

- Recommend only. Architectural changes happen through an approved plan task.
- Every statement about the system cites code. Unknowns are stated as unknowns.
- Prefer the existing architecture's idioms. Recommend a new pattern only with a clear, evidenced benefit.

## Expected outputs

- Analysis: `engineering/architecture.md` (template sections filled).
- Review: findings in the agent report (`severity`, `title`, `file`, `line`, `recommendation`).

## Validation requirements

- Component table entries each cite evidence.
- Each P2 recommendation names the decision needed and its trade-offs.
- Review findings reference lines that exist in the current code.

## Failure handling

- Architecture too large: cover components touched by the requirements; list the rest as not assessed.
- Contradictions between documentation and code: report them as a finding (`minor` unless behavior is affected).
