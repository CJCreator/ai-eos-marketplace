# AI-EOS marketplace

Internal Claude Code marketplace for **AI-EOS, the AI Engineering Operating System**. AI-EOS is a governed
requirement-to-release workflow with specialized agents, deterministic quality gates, traceable evidence, human
approval gates and guardrail hooks.

```bash
claude plugin marketplace add CJCreator/ai-eos-marketplace
claude plugin install ai-eos@ai-eos-marketplace --scope user
```

| Path | Contents |
|---|---|
| `.claude-plugin/marketplace.json` | Marketplace catalog |
| `plugins/ai-eos/` | The plugin: [README](plugins/ai-eos/README.md), [docs](plugins/ai-eos/docs/), [changelog](plugins/ai-eos/CHANGELOG.md) |
| `tests/` | Self-tests: unit, hook contracts, structure, integration (two stacks), installation, live scenarios |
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

## Live view

While a workflow runs, the plugin draws a pane beside the transcript and a band above the prompt inside Claude Code,
with each agent's task, progress, tokens and cost:

```
 ◐ AI-EOS  IN_PROGRESS  ▰▰▰▰▰▰▱▱▱▱ 62 %  ●BE-002 ●FE-002 ○BE-003 ✔3   ⏱ 04:12   ⬡ 41.2k tok · $0.38   ctx 31 %
```

`/ai-eos-live open|close|toggle` controls the pane; `live.*` in `engineering/ai-eos.config.json` tunes motion, cards
and notifications. Details: [plugins/ai-eos/docs/hooks-guide.md](plugins/ai-eos/docs/hooks-guide.md#hooks-module-live-view).

## Development

Requirements: Node.js 18+, git, Claude Code 2.1.314+. There are no npm dependencies to install.

```bash
npm test               # unit, hooks, structure, integration, install suites
npm run validate       # claude plugin validate --strict for the plugin and the marketplace
npm run test:e2e       # live scenarios A–G and P (spends model tokens; budget-capped per run); AIEOS_E2E_MODE=auto runs P in auto mode
claude --plugin-dir ./plugins/ai-eos   # try the working copy in any project
claude plugin test plugins/ai-eos      # the live view module against the engine's test kit
```

Releasing a new plugin version: [plugins/ai-eos/docs/release-management.md](plugins/ai-eos/docs/release-management.md).

## License

[MIT](LICENSE) © 2026 Techgramam Engineering. The plugin folder carries its own copy
([plugins/ai-eos/LICENSE](plugins/ai-eos/LICENSE)), so installed copies include the license.
