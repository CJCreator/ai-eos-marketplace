# Installation, upgrade and rollback

All commands below were exercised by `tests/install/install.test.mjs` against a real git marketplace in an isolated
`CLAUDE_CONFIG_DIR` (Claude Code 2.1.314).

## Prerequisites

- Claude Code **2.1.314 or newer** (`claude --version`). SessionStart warns when the session runs an older version.
- Node.js **20+** on `PATH` (`node --version`). Hooks fail closed without it.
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

After a major upgrade (for example 1.x to 2.0), run `aieos --version` to confirm the engine version, then
`aieos migrate --dry-run` and `aieos migrate` in each project: they upgrade older workspace files, copy the originals
to `engineering/.ai-eos/migrations/<stamp>/` and refuse files written by a newer plugin. `aieos doctor` diagnoses a
workspace that will not load (`--repair` restores `state.json` from `state.json.bak`). Evidence from 1.x is stale once,
so re-run the checks; the changelog lists every upgrade step ([Upgrading from 1.x](../CHANGELOG.md#200---2026-11-12)).

Third-party marketplaces do not auto-update by default. Enable it per marketplace with `autoUpdate` in
`extraKnownMarketplaces` if your team wants that.

## Pinning a version

Pin the marketplace to a release tag (`#ref`):

```bash
claude plugin marketplace add CJCreator/ai-eos-marketplace#v1.10.1
```

or in settings: `"source": { "source": "github", "repo": "CJCreator/ai-eos-marketplace", "ref": "v1.10.1" }`. The
settings template pins the current release.
Removing a marketplace uninstalls its plugins. To re-pin: `marketplace remove` → `marketplace add …#vX` → `install`.

### How the `ref` pin works, and "ref not found"

The settings template (`aieos config install-settings`) sets the marketplace `ref` to `v<version>`. Claude Code
fetches the plugin from that tag before any command runs, so the tag must exist. Since 1.9.1 the `release-tags`
GitHub Actions workflow creates the annotated tag `v<version>` automatically when a version lands on the default
branch; it never moves or deletes an existing tag. Tags of earlier releases that were never pushed are created once by
a maintainer: Actions → release-tags → Run workflow → `backfill` = true. A backfilled tag sits on the last commit that
carried that version (the parent of the commit that replaced it with the next one): it always contains the whole
release, and can also include early work of the next one because versions are bumped at the end of a release.

If you see "ref not found" (or the plugin cannot be fetched) for a `v…` pin: run the `release-tags` workflow (with
`backfill` for an old version), or set `"ref": "main"` (or remove `ref`) until the tag exists. The workflow needs the
repository to allow workflow write permission (Settings → Actions → General → Workflow permissions → Read and write).
This is an assumption: it could not be verified from the environment that builds the plugin, which cannot push tags.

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
