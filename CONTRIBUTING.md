# Contributing to AI-EOS

The plugin lives in `plugins/ai-eos`. This repository is its marketplace and the home of its dev tooling.

The marketplace also carries a second, independent plugin, Swarm Orchestrator, in `plugins/swarm-orchestrator`, with
its tests in `tests/swarm`. Everything below applies to it too, except where a rule names an AI-EOS file. See
[Swarm Orchestrator](#swarm-orchestrator) for what differs.

## Requirements

- Node.js 20 or newer
- git
- Claude Code 2.1.314 or newer (the `claude` CLI, needed for `npm run validate` and `npm run test:live`)

## Develop

1. Run the plugin from source in a scratch project: `claude --plugin-dir ./plugins/ai-eos`
2. Install the dev tools at the repository root: `npm ci`

## Commands

| Command | Purpose |
|---|---|
| `npm ci` | Install dev tools (ESLint, TypeScript) |
| `npm test` | Unit, hook, structure, integration and install tests, plus the swarm suite |
| `npm run test:swarm` | Only the Swarm Orchestrator suite (`tests/swarm`) |
| `npm run lint` | ESLint over the repository |
| `npm run typecheck` | TypeScript type check |
| `npm run test:live` | `claude plugin test` live view tests |
| `npm run validate` | `claude plugin validate --strict` for both plugins and the marketplace |
| `npm run test:e2e` | Scenarios against the real model. Spends model tokens; budget-capped |

## Rules

- The plugin keeps zero runtime dependencies and has no `package.json`. Its scripts are Node ESM using the standard library. Dev tools live at the repository root.
- New CLI flags must be registered in `BOOLEAN_FLAGS` or `VALUE_FLAGS` at the top of `plugins/ai-eos/scripts/lib/cli.mjs`, and nowhere else.
- Never delete or skip a test to get green. Fix the code, or correct a test whose expectation is wrong and explain why in the commit message.
- Update `plugins/ai-eos/CHANGELOG.md` for every user-visible change.
- Run `npm test` and `npm run validate` before opening a pull request.

## Swarm Orchestrator

- Source: `plugins/swarm-orchestrator`. Tests: `tests/swarm`, run by `npm run test:swarm` and as part of `npm test` and CI.
- Like AI-EOS it has zero runtime dependencies and no `package.json`. Its two scripts, `scripts/ledger.mjs` and `scripts/safety-hook.mjs`, are Node ESM using the standard library.
- Try it from source in a scratch git repository: `claude --plugin-dir ./plugins/swarm-orchestrator`.
- Update `plugins/swarm-orchestrator/CHANGELOG.md` for every user-visible change.
- A version bump changes two places that CI compares: `plugins/swarm-orchestrator/.claude-plugin/plugin.json` and the `swarm-orchestrator` entry in `.claude-plugin/marketplace.json`.
- Its releases are not tagged. The `v<version>` tags and the settings-template pin belong to AI-EOS.
- The checks before a release that the automated tests cannot do are in [plugins/swarm-orchestrator/docs/live-run.md](plugins/swarm-orchestrator/docs/live-run.md).

## Releases

Follow [plugins/ai-eos/docs/release-management.md](plugins/ai-eos/docs/release-management.md). It covers the version bump, the changelog, and the release tag.
