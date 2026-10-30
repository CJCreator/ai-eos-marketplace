# Agent and skill validation report

Date: 2026-10-30

## Agents (9)

| Agent | Tools | Write scope (enforced by hook) | Preloaded skills | Structure test | Live evidence |
|---|---|---|---|---|---|
| requirement-analyst | Read, Grep, Glob, Write, Edit | `engineering/requirements.md`, `engineering/notes/**` | requirement-intelligence | PASS | see live-scenarios.md (A) |
| repository-analyst | Read, Grep, Glob, Bash, Write, Edit | `engineering/repo-analysis.md`, notes | repository-intelligence | PASS | A |
| architecture-analyst | Read, Grep, Glob, Bash, Write, Edit | `engineering/architecture.md`, notes | architecture-analysis | PASS | A |
| frontend-engineer | Read, Grep, Glob, Edit, Write, Bash | claimed task files | test-strategy | PASS | C (edits audited after the post-bash fix, run 3) |
| backend-engineer | Read, Grep, Glob, Edit, Write, Bash | claimed task files | test-strategy, security-assessment | PASS | C, E |
| qa-engineer | Read, Grep, Glob, Edit, Write, Bash | claimed test files | test-strategy, quality-assurance | PASS | not invoked live (AC-007 PARTIAL) |
| security-engineer | Read, Grep, Glob, Bash | nothing (findings in report) | security-assessment | PASS | not invoked live (AC-007 PARTIAL) |
| code-reviewer | Read, Grep, Glob, Bash | nothing | code-review | PASS | not invoked live (AC-007 PARTIAL) |
| release-engineer | Read, Grep, Glob, Bash, Write, Edit | `engineering/release-notes.md`, claimed version files | release-management, documentation-management | PASS | not invoked live (AC-007 PARTIAL) |

Facts verified against Claude Code 2.1.314:
- Plugin agents are invoked as `ai-eos:<name>`. Their tool calls carry `agent_id` and `agent_type`, which is how
  ownership and read-only rules are enforced (Spike S-1).
- Namespaced `skills:` entries (`ai-eos:<skill>`) preload into plugin agents (probe confirmed both forms load).
- No agent has the `Agent` tool, so orchestration stays in the main session.
- Engine commands that change state are denied to every subagent; they may run read-only subcommands and `claim`
  (unit tests: "subagents cannot run orchestrator-only engine commands").

## Report contract (AC-010)

| Check | Evidence |
|---|---|
| Valid report captured, task → REPORTED, lock released | `tests/integration/lifecycle.test.mjs` "agents implement…reports are validated and captured" |
| Invalid report sent back (decision: block) once; never loops | `tests/hooks/contract.test.mjs` "subagent-stop … blocks once" |
| Report `agent` must match the real `agent_type` | lifecycle test (mislabeled report rejected) |
| Report examples in all agent definitions validate against the schema | structure test |
| `completed` ≠ verified: `task done` needs fresh PASS evidence newer than the report | lifecycle test "a reported task is not verified without fresh passing evidence" |

## Skills (18)

- 12 procedure skills: all seven required sections, references resolve, descriptions scope-gated to AI-EOS workspaces
  (to avoid triggering in unrelated repositories), roles stated (orchestrator-only steps marked).
- 6 command skills: developer-only (`disable-model-invocation`, verified in Spike S-1 to make the Skill tool refuse
  model calls), human actions recorded by hook, legal state-transition paths for re-analysis/re-planning.

An independent `plugin-dev:skill-reviewer` pass rated the first version *Needs Improvement*. It found 4 critical and 12
major workflow-correctness issues where literal instructions would hit engine refusals or unreachable completion. All
were addressed (DEC-009). Examples: an invalid `QA-REVIEW-NNN` ID; subagents able to run `gate --complete`;
NOT APPLICABLE guidance contradicting the gate; checks run while other agents were still editing; a missing correction
path for review findings.
