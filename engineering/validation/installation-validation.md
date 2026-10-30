# Installation validation report

Date: 2026-10-30 · Claude Code 2.1.314 · Windows 11

All runs used an isolated `CLAUDE_CONFIG_DIR`, so the developer's real Claude Code configuration was never touched,
and a real git marketplace served over smart HTTP (`tests/helpers/git-http-server.mjs` wrapping `git http-backend`),
the same mechanism as an internal git host.

## Automated test (`tests/install/install.test.mjs`, 5 tests, all PASS, ~22 s)

| Step | Command (as documented in docs/installation.md) | Observed |
|---|---|---|
| Install | `claude plugin marketplace add <git url>` then `claude plugin install ai-eos@ai-eos-marketplace --scope user` | `ai-eos@ai-eos-marketplace` 1.0.0 installed; hooks, engine, agents, skills present; `tests/` not distributed |
| Upgrade | publish 1.0.1 on main, `claude plugin marketplace update ai-eos-marketplace`, `claude plugin update ai-eos@ai-eos-marketplace` | "updated from 1.0.0 to 1.0.1" |
| Rollback | revert main to v1.0.0, then the same two commands | downgraded to 1.0.0 |
| Pinning | `marketplace remove` (uninstalls its plugins), `marketplace add <url>#v1.0.0`, `install` | 1.0.0 although main is at 1.0.1 |
| Uninstall | `claude plugin uninstall ai-eos@ai-eos-marketplace --scope user` | no ai-eos plugin listed |

## Additional checks

| Check | Result |
|---|---|
| Local directory marketplace (`marketplace add C:\Users\HP\ai-eos-marketplace`) | Installed 1.0.0 (manual run) |
| `file://` marketplace URLs | Rejected by Claude Code ("Invalid marketplace source format"); documented |
| URL without `.git` | Treated as a marketplace.json download, not git; documented |
| Settings template loads in a session (`claude -p … --settings templates/claude-settings.project.json`) | Loaded without errors; Claude Code warns that the sandbox is inactive on native Windows (documented) |
| Headless isolation (`--setting-sources project,local`) | Only built-in plugins load; used for live scenarios |

## Published repository (github.com/CJCreator/ai-eos-marketplace, private)

Run 2026-10-30 on Windows 11 in an isolated `CLAUDE_CONFIG_DIR`, with the commands exactly as documented:

| Step | Observed |
|---|---|
| `claude plugin marketplace add CJCreator/ai-eos-marketplace` | Cloned the private repository through the git credential helper; marketplace validated and added |
| `claude plugin install ai-eos@ai-eos-marketplace --scope user` | Installed; `plugin list` shows `ai-eos@ai-eos-marketplace 1.0.0`, enabled |
| Installed copy | Contains `LICENSE`, the CJCreator install docs and the DEC-011 fixes; no `tests/` |
| `claude plugin uninstall ai-eos@ai-eos-marketplace --scope user` | Uninstalled; `plugin list` empty |

## Not verified (pending human action)

- Installation by a second developer. It needs read access to the private repository.
- macOS installation. CI runs the self-tests on macOS, but nobody has installed the plugin there.
- Team pilot with two developers (checklist in docs/installation.md).
