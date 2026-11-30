# AI-EOS marketplace

Internal Claude Code marketplace for **AI-EOS, the AI Engineering Operating System**. AI-EOS is a governed
requirement-to-release workflow with specialized agents, deterministic quality gates, traceable evidence, human
approval gates and guardrail hooks. You approve an autopilot envelope once; every feature is then
`/ai-eos:go <request>`.

```bash
claude plugin marketplace add CJCreator/ai-eos-marketplace
claude plugin install ai-eos@ai-eos-marketplace --scope user
```

| Path | Contents |
|---|---|
| `.claude-plugin/marketplace.json` | Marketplace catalog |
| `plugins/ai-eos/` | The plugin: [README](plugins/ai-eos/README.md), [docs](plugins/ai-eos/docs/), [changelog](plugins/ai-eos/CHANGELOG.md) |
| `plugins/swarm-orchestrator/` | A second, separate plugin: [README](plugins/swarm-orchestrator/README.md), [changelog](plugins/swarm-orchestrator/CHANGELOG.md). See [below](#swarm-orchestrator) |
| `tests/` | Self-tests: unit, hook contracts, structure, integration (two stacks), installation, live scenarios; `tests/swarm/` holds the Swarm Orchestrator suite |
| `engineering/` | This plugin's own build plan, progress, decisions and validation reports |

## Parallel execution

Since 1.6.0 a run has no wave barrier. Every free agent slot is refilled as soon as a task is verified, critical path
first; each task is verified as it reports, while other agents still edit; background code and security reviewers
review verified tasks during the run; and independent failures are corrected in parallel. `plan check` estimates the
run time before you approve (calibrated from past workflows, optional `time_budget_minutes`), and an agent running
past twice its estimate is flagged `OVERDUE` and checked rather than waited on. Analysis and planning fan out too:
one repository analyst per shard of a large repository, one requirement analyst per source document, and parallel
task planners (merged by `aieos plan merge`) for a large plan; `aieos report timing` shows the concurrency of each
stage and flags a `serial` one. `scheduling: "waves"` and
`verification: "wave"` in `engineering/ai-eos.config.json` restore the 1.5 behaviour. Details:
[plugins/ai-eos/docs/developer-guide.md](plugins/ai-eos/docs/developer-guide.md#parallel-execution-16).

Since 1.7.0 checks are impact-based: a check that declares `paths` keeps its PASS while nothing under them changes,
so a change re-runs only what it can affect (`aieos check affected`), and a task can be verified on its own test
files through a check's `scoped_command`. Several features run at once in git worktrees (`aieos worktree new|list|remove`,
one workflow each), and analysts, planners and reviewers are bound to reserved IDs (`aieos lock reserve`, then
`aieos claim`), so parallel agents cannot overwrite each other's fragments. Details:
[plugins/ai-eos/docs/developer-guide.md](plugins/ai-eos/docs/developer-guide.md#impact-based-checks-17).

## Five commands, one approval (1.8)

```text
/ai-eos:setup                      # once: learns the repository, registers checks, proposes the autopilot envelope
/ai-eos:decide approve autopilot   # once: you approve the envelope
/ai-eos:go <request>               # every feature, end to end; a bare /ai-eos:go resumes
```

One-step variant: `/ai-eos:setup --approve-envelope`, then `/ai-eos:go <request>` (the envelope is approved in the same
turn when it is not wider than anything approved before; otherwise setup stops and asks for the approval as above).

Since 1.8.0 the slash menu is `setup`, `go`, `decide`, `status` and `release`. `/ai-eos:setup` analyses the whole
repository once and derives the **autopilot envelope** (the areas a plan may touch, what is off limits, dependency
ecosystems, plan size and time limits); you approve it once. A plan inside it is approved automatically and the run
never stops for prompts; anything else waits in one inbox, answered with `/ai-eos:decide D-NNN <option>`, while
unrelated work keeps running. The 1.7 commands (`/ai-eos:analyze` … `/ai-eos:ship`, `/ai-eos:plan approve` …) map to
`go` and `decide`: [migration table](plugins/ai-eos/README.md#migrating-from-17). Details:
[plugins/ai-eos/docs/developer-guide.md](plugins/ai-eos/docs/developer-guide.md#autopilot-18).

Since 1.9 a run needs no one at the keyboard: `notify` sends decisions, blocks, completion and budget alerts outside
the terminal with a one-time reply code (`/ai-eos:decide D-003 allow 7F2K` from any session), `budget_usd` caps
the spend, and `aieos inbox --all-features` gathers every worktree's decisions.

Since 2.0 the gate is stricter and the engine safer to run unattended: only you waive a mandatory check category
(`/ai-eos:decide waive <category> <reason>`), the final gate needs every mandatory check fresh for the whole tree,
every changed file must be accounted for (integration), MCP tools that look mutating ask first, `auto_allow` no longer
approves everything by default, and `aieos doctor` / `aieos migrate` repair and upgrade a workspace. Upgrading from 1.x:
[plugins/ai-eos/README.md](plugins/ai-eos/README.md#upgrading-from-1x-to-20) and the
[changelog](plugins/ai-eos/CHANGELOG.md).

## Live view

While a workflow runs, the plugin draws a pane beside the transcript and a band above the prompt inside Claude Code,
with each agent's task, progress, tokens and cost:

```
 ◐ AI-EOS  IN_PROGRESS  ▰▰▰▰▰▰▱▱▱▱ 62 %  ●BE-002 ●FE-002 ○BE-003 ✔3   ⏱ 04:12   ⬡ 41.2k tok · $0.38   ctx 31 %
```

`/ai-eos-live open|close|toggle` controls the pane; `live.*` in `engineering/ai-eos.config.json` tunes motion, cards
and notifications. Details: [plugins/ai-eos/docs/hooks-guide.md](plugins/ai-eos/docs/hooks-guide.md#hooks-module-live-view).

## Swarm Orchestrator

A second plugin in this marketplace, independent of AI-EOS. It takes a written plan and runs it to the end with one
command: independent items in parallel, each author in its own git worktree, a separate verifier for every item, a
model chosen per item, and a ledger that accepts "done" only with a verifier's evidence. It asks once before merging
and never pushes.

```bash
claude plugin install swarm-orchestrator@ai-eos-marketplace --scope user
```

```text
/swarm-orchestrator:preview <plan>   # what the plan would launch and a rough cost; starts nothing
/swarm-orchestrator:swarm <plan>     # run it
/swarm-orchestrator:status           # where the run stands, with the proof for each item
/swarm-orchestrator:cleanup          # afterwards: remove merged branches and worktrees
```

It is much smaller than AI-EOS: no requirement analysis, no quality-gate registry, no release stage. Use AI-EOS for a
governed feature workflow, and the swarm when you already have a plan and want it carried out and checked. Both
plugins guard shell commands and the end of a turn through their own hooks, and they have not been run together in
one workflow, so use one at a time in a project. Details: [plugins/swarm-orchestrator/README.md](plugins/swarm-orchestrator/README.md).

## Development

Requirements: Node.js 20+, git, Claude Code 2.1.314+. There are no npm dependencies to install.

```bash
npm test               # unit, hooks, structure, integration, install suites, plus the swarm suite
npm run test:swarm     # only the Swarm Orchestrator suite (tests/swarm)
npm run lint           # ESLint over the plugin, tests and live view
npm run typecheck      # tsc over the live view module
npm run validate       # claude plugin validate --strict for both plugins and the marketplace
npm run test:e2e       # live scenarios A–G and P (spends model tokens; budget-capped per run); AIEOS_E2E_MODE=auto runs P in auto mode
claude --plugin-dir ./plugins/ai-eos   # try the working copy in any project
claude plugin test plugins/ai-eos      # the live view module against the engine's test kit (npm run test:live)
```

The nightly live proof (`.github/workflows/live-proof.yml`, scenario Q, capped at `--max-budget-usd`, default $3)
needs the `ANTHROPIC_API_KEY` repository secret; without it the job is skipped. It never gates pull requests.

Releasing a new plugin version: [plugins/ai-eos/docs/release-management.md](plugins/ai-eos/docs/release-management.md).

## License

[MIT](LICENSE) © 2026 Techgramam Engineering. Each plugin folder carries its own copy
([plugins/ai-eos/LICENSE](plugins/ai-eos/LICENSE),
[plugins/swarm-orchestrator/LICENSE](plugins/swarm-orchestrator/LICENSE)), so installed copies include the license.
