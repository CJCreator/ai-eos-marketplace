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

## Development

Requirements: Node.js 18+, git, Claude Code 2.1.314+. There are no npm dependencies to install.

```bash
npm test               # unit, hooks, structure, integration, install suites
npm run validate       # claude plugin validate --strict for the plugin and the marketplace
npm run test:e2e       # live scenarios A–G and P (spends model tokens; budget-capped per run); AIEOS_E2E_MODE=auto runs P in auto mode
claude --plugin-dir ./plugins/ai-eos   # try the working copy in any project
```

Releasing a new plugin version: [plugins/ai-eos/docs/release-management.md](plugins/ai-eos/docs/release-management.md).

## License

[MIT](LICENSE) © 2026 Techgramam Engineering. The plugin folder carries its own copy
([plugins/ai-eos/LICENSE](plugins/ai-eos/LICENSE)), so installed copies include the license.
