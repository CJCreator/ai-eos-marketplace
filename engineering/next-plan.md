# AI-EOS 1.7.0: impact-based checks, parallel features in worktrees, bound ad-hoc agents

Status: IMPLEMENTED (engine, skills, docs, live view; full suite green). Not yet exercised on a live run. Built on 1.6.0 (`engineering/parallel-plan.md`), on the same branch.

## Q1 Impact-based checks (run only what a change can affect)

Checks are the long pole once agents run in parallel: a task's validation and every integration round re-run whole
suites even when the change touched one module.

- Catalog entries (config `checks[]` and task `validation[]`) gain two optional fields:
  - `paths`: ownership-style globs of the code the check covers (for example `["src/server/**", "tests/server/**"]`).
  - `scoped_command`: a command with a `{files}` placeholder that runs only the given test files
    (for example `npx vitest run {files}`).
- **Path-scoped freshness.** When a check declares `paths`, its evidence also records `paths_fingerprint`, the tree
  fingerprint restricted to those globs (reuse `treeFingerprint`; add an `include` option next to `exclude`).
  - A PASS stays valid for `--if-stale` reuse, `task done` and `gate --complete` when either the full fingerprint or
    the `paths_fingerprint` matches.
  - Checks without `paths` keep today's strict full-tree rule.
  - Config `impact: { enabled: true }` (default); `false` restores strict full-tree freshness everywhere.
- `aieos check affected [--task T | --files a,b | --since-pass] [--json]` lists the catalog checks whose `paths`
  intersect the changed files, plus those with no `paths` (always affected). JSON:
  `{ affected: [id], unaffected: [{ check_id, reusable_evidence }], changed_files }`.
- **Scoped runs for task verification.** `aieos check run <CHK> --files a,b` runs `scoped_command` with the files
  substituted. Paths are shell-quoted; the run is refused when the check has no `scoped_command`.
  - The evidence gets `scope: { files }`.
  - `task done` accepts a scoped PASS when the files cover every changed file of the task that matches the check's
    `paths`.
  - `--if-stale` reuse and `gate --complete` never accept scoped evidence; integration runs the full commands.
- Rolling verification (`concurrent_tasks`, `scoped_fingerprint`) keeps working on top of this.

## Q2 Several features at once (git worktrees)

One workflow per repository today. A team, or one developer with two features, waits for the first to finish.

- `aieos worktree new <name> [--base <ref>] [--json]`:
  - creates `git worktree add <parent>/<repo>-aieos-<name> -b ai-eos/<name> <base>`, default base the current HEAD;
  - runs `aieos init` there;
  - copies the shared, committed engineering inputs (config with its checks, requirements, repo analysis,
    architecture, risks) when the base does not already carry them;
  - records the worktree in the main checkout's `engineering/.ai-eos/worktrees.json` (gitignored);
  - prints the path and the command to start a session there (`cd <path> && claude`).
- `aieos worktree list [--json]`: every registered worktree with branch, workflow state, progress percent,
  `eta_ms` and the path. Reads each worktree's `state.json` read-only, and marks missing worktrees `missing`.
- `aieos worktree remove <name> [--force]`:
  - refuses unless that workflow is COMPLETED and archived, or the worktree branch is merged, unless `--force`;
  - runs `git worktree remove`, never deletes the branch, and unregisters it.
- **Merge-friendliness.** Workspace records that two branches would both rewrite must not make every merge
  conflict.
  - Investigate which `engineering/` files are committed and conflict when two feature branches merge:
    `state.json`, `tasks.json`, `progress.md`, `checks.md`, `requirements.md`, the evidence ids `EV-NNNN`, `F-NNN`
    and others.
  - Make worktree workflows conflict-free where practical. Options to weigh: a per-worktree id prefix for evidence,
    findings and recovery items (`EV-<name>-0001`), and archive-on-finish so only `engineering/archive/<workflow_id>/`
    (unique) carries a finished feature's records back.
  - Document what still needs a manual merge, such as requirement status lines in `requirements.md`.
- Guards: a session in one checkout must not edit another registered worktree's files (a path inside a sibling
  worktree is outside the project root; confirm the existing guards already treat it so, and add a test).
- Live view: the band shows other active worktree workflows when there are any, for example
  `+2 features: auth 64% · billing 20%`, read from the main checkout's registry.

## Q3 Bound ad-hoc agents (close the round-3 gap)

Analysts and planners take no lock, so the guard allows any `REPO-NNN.md` and any `PLANDR-NNN.json` to an agent of
that type. Two shard analysts could overwrite each other's fragments.

- `aieos lock reserve <ID> --agent <type>`, run by the orchestrator, records an ad-hoc reservation in
  `engineering/.ai-eos/adhoc.json`. IDs are `REPO-`, `REQAN-`, `ARCHAN-`, `PLANDR-`, `REVIEW-`, `SEC-`, `ARCHREV-`
  or `QAREV-` followed by NNN. Reservations are not file-ownership locks and do not take parallel slots.
- The agent's first action is `aieos claim <ID>`. The PreToolUse hook binds its `agent_id` to the reservation, the
  same way it binds implementation agents to locks.
- Policy:
  - an analyst may write `analysis/<ID>.md` only for the ID bound to its own `agent_id`;
  - a planner may write `drafts/<ID>.json` on the same rule;
  - an unbound agent is denied, with the message "run `aieos claim <ID>` first".
- Reservations are released when the agent stops (SubagentStop) and cleared on archive.
- `tasks dispatch` stays as it is. The analyze and plan skills reserve their IDs before dispatching, in the same
  message flow.

## Work split (parallel agents, disjoint files)

| Agent | Owns |
|---|---|
| M impact | `scripts/lib/checks.mjs`, `scripts/cmd/check.mjs`, `scripts/lib/fingerprint.mjs`, `scripts/lib/gate.mjs`, `scripts/cmd/task.mjs`, `scripts/lib/config.mjs`, `schemas/config.schema.json`, `schemas/task.schema.json`, `schemas/evidence.schema.json`, `templates/ai-eos.config.json`, `tests/unit/impact.test.mjs` |
| N worktrees | `scripts/lib/worktree.mjs` (new), `scripts/cmd/worktree.mjs` (new), `scripts/lib/cli.mjs`, `scripts/lib/init.mjs`, `scripts/lib/archive.mjs`, `scripts/lib/paths.mjs` (only if id prefixes need it), ID allocators it must touch (evidence, findings, recovery: coordinate through the report, not by editing M's `checks.mjs`), `hooks/live/**`, `types/index.d.ts`, `hooks/register.tsx`, `tests/unit/worktree.test.mjs` |
| O ad-hoc | `scripts/lib/adhoc.mjs` (new), `scripts/cmd/lock.mjs`, `scripts/cmd/claim.mjs`, `scripts/lib/policy.mjs`, `scripts/lib/guardctx.mjs`, `hooks/scripts/guard-bash.mjs`, `hooks/scripts/subagent-stop.mjs`, `tests/unit/adhoc.test.mjs` |
| P docs | `skills/**`, `agents/**`, `docs/**`, READMEs, `CHANGELOG.md` (new 1.7.0), versions in `plugin.json`, `marketplace.json` and the template pin |

The orchestrator integrates: policy classification of the new `worktree` and `check affected` commands, then the
full suite, `tsc`, strict validation and `claude plugin test`.

## Acceptance

- IMP-1: a check with `paths` reuses its PASS after a change outside those paths. It re-runs after a change inside
  them. Without `paths` it is strict.
- IMP-2: `check affected` is correct for task, files and since-pass.
- IMP-3: a scoped run verifies a task only when it covers the task's matching files. It is never reused, and the
  gate refuses it.
- IMP-4: `impact.enabled: false` restores strict behaviour.
- WT-1: `worktree new|list|remove` work on a real git repository, and `remove` refuses an unfinished workflow.
- WT-2: two worktree workflows produce no conflicting ids. Merging two finished feature branches back conflicts only
  in the documented places.
- WT-3: the guard denies edits into a sibling worktree.
- ADH-1: a bound analyst writes only its own fragment. An unbound one is denied. A second analyst cannot overwrite
  the first's fragment.
- ADH-2: a reservation is released on stop and cleared on archive.
- The suite passes on Linux, and CI is green on all platforms.
