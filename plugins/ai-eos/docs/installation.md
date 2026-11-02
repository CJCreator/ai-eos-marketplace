# Installation, upgrade and rollback

All commands below were exercised by `tests/install/install.test.mjs` against a real git marketplace in an isolated
`CLAUDE_CONFIG_DIR` (Claude Code 2.1.314).

## Prerequisites

- Claude Code **2.1.314 or newer** (`claude --version`).
- Node.js **18+** on `PATH` (`node --version`). Hooks fail closed without it.
- git, with read access to the private repository github.com/CJCreator/ai-eos-marketplace (git uses your credential helper; there
  are no interactive prompts).
- Windows: Git for Windows (Claude Code runs hooks with Git Bash).

## Install (each developer)

```bash
claude plugin marketplace add CJCreator/ai-eos-marketplace          # GitHub shorthand
# or the full URL: claude plugin marketplace add https://github.com/CJCreator/ai-eos-marketplace.git
claude plugin install ai-eos@ai-eos-marketplace --scope user
claude plugin list                                                  # ai-eos@ai-eos-marketplace <version>
```

In a session: `/plugin marketplace add CJCreator/ai-eos-marketplace`, then `/plugin install ai-eos@ai-eos-marketplace`.
Restart Claude Code after installing or updating.

Scopes: `user` (all your projects), `project` (recorded in `.claude/settings.json` for the team), `local` (this
checkout only).

## Team auto-setup (per repository)

Commit this to the project's `.claude/settings.json` (merge with existing content). The full template, including
permissions and sandbox, is `templates/claude-settings.project.json`:

```json
{
  "extraKnownMarketplaces": {
    "ai-eos-marketplace": { "source": { "source": "github", "repo": "CJCreator/ai-eos-marketplace" } }
  },
  "enabledPlugins": { "ai-eos@ai-eos-marketplace": true }
}
```

Teammates are prompted to trust the marketplace. Each person still installs once
(`claude plugin install ai-eos@ai-eos-marketplace --scope project`).

Then initialize the workspace in the project: run `/ai-eos:setup` (it calls `aieos init`, surveys the repository, registers the checks and proposes the autopilot
envelope), then type `/ai-eos:decide approve autopilot`. Commit `engineering/`.

## Local development of the plugin

```bash
git clone https://github.com/CJCreator/ai-eos-marketplace.git && cd ai-eos-marketplace
claude --plugin-dir ./plugins/ai-eos          # loads the working copy for one session (shown as ai-eos@inline)
npm test                                      # self-tests (no dependencies to install)
npm run validate                              # claude plugin validate --strict (plugin + marketplace)
```

A `--plugin-dir` plugin replaces an installed plugin with the same name for that session.

## Upgrade

Releases are versioned. Installed copies change only when `version` changes.

```bash
claude plugin marketplace update ai-eos-marketplace
claude plugin update ai-eos@ai-eos-marketplace        # "updated from 1.0.0 to 1.0.1"
```

Third-party marketplaces do not auto-update by default. Enable it per marketplace with `autoUpdate` in
`extraKnownMarketplaces` if your team wants that.

## Pinning a version

Pin the marketplace to a release tag (`#ref`):

```bash
claude plugin marketplace add CJCreator/ai-eos-marketplace#v1.8.0
```

or in settings: `"source": { "source": "github", "repo": "CJCreator/ai-eos-marketplace", "ref": "v1.8.0" }`. The
settings template pins the current release; the tag is created when the release is merged (see release management).
Removing a marketplace uninstalls its plugins. To re-pin: `marketplace remove` → `marketplace add …#vX` → `install`.

## Rollback

- **Preferred:** publish a fix-forward release (for example 1.0.2 reverting the faulty change).
- **Fast:** revert the marketplace's default branch to the previous release commit. Developers run
  `marketplace update` + `plugin update` and are moved back (verified: "updated from 1.0.1 to 1.0.0").
- **Per developer:** re-pin to the previous tag as shown above.

## Uninstall

```bash
claude plugin uninstall ai-eos@ai-eos-marketplace --scope user
```

Workspace files in your projects (`engineering/`) are untouched.

## Pilot checklist (first team rollout)

- [x] Publish the marketplace repository (github.com/CJCreator/ai-eos-marketplace, private) and tag `v1.0.0`
- [ ] Give each pilot developer read access to the private repository
- [ ] Two developers (one Windows, one macOS/Linux) install with the commands above
- [ ] Run `/ai-eos:setup` → `/ai-eos:go` → `/ai-eos:release` on a small real change in a non-critical repository
- [ ] Tune `guards` (noise vs. safety) and `mandatory_categories` per repository; record decisions
- [ ] Verify an upgrade (1.0.1) and a rollback on one machine
- [ ] Collect feedback; triage into `CHANGELOG.md` / backlog
