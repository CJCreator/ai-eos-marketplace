# Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Every Bash/Write/Read is blocked: `node: command not found` or `AI-EOS … hook error` | Guards fail closed when Node is missing or a guard crashes | Install Node.js 18+ and make sure it is on the `PATH` **Claude Code** sees. On macOS a GUI/IDE launch with nvm/fnm/volta often lacks it: start Claude Code from a shell, or install Node system-wide. Restart. Report crashes with the error text |
| `/ai-eos:*` commands missing | Plugin not installed/enabled, or session not restarted | `claude plugin list`; `claude plugin enable ai-eos@ai-eos-marketplace`; restart |
| "Plugin not found in marketplace" | Stale marketplace clone | `claude plugin marketplace update ai-eos-marketplace` |
| Marketplace add fails for a private repo | No non-interactive git credentials | Configure your credential helper (`gh auth login`, Keychain, `git-credential-store`) or SSH key |
| "No AI-EOS workspace" | Project not initialized | `/ai-eos:analyze` (runs `aieos init`) |
| "plan is not approved (or changed after approval)" | Approval missing or invalidated by an edit | Review `engineering/plan.md`; type `/ai-eos:plan approve` |
| `/ai-eos:plan approve` says "refused: Workflow is PLANNING" | Plan not submitted | Run `/ai-eos:plan` to finish and submit the plan first |
| Agent edit denied "outside … file ownership" | The plan's ownership does not cover the file | Re-plan with correct ownership (requires re-approval). Do not work around it |
| Agent edit denied "has not claimed a task" | Agent skipped the `claim` step | The orchestrator re-dispatches with the task packet; the agent's first command must be the claim |
| Main session edit denied "being modified by the agent running …" | A running agent owns that file | Wait for its report, or `aieos lock release <TASK>` if the agent died |
| Agent sent back with "report contract not met" | Final message lacked a valid JSON report | Automatic; the agent re-emits. A second failure leaves the task unverified for re-dispatch |
| `task done` refuses: "predates the agent's report" / "stale" | Evidence older than the report or the code | `aieos check run <CHK>` again |
| `check run-many` shows `FAIL (concurrent)`: "FAIL while T1, T2 were running" | The check ran while other agents were still editing; their half-finished work may be the cause | Not a failure yet: no recovery item, no attempt counted. Re-run the check after the listed tasks report. Only a FAIL with no concurrent tasks goes to recovery |
| `task done` refuses a PASS taken while others ran | A file outside the running tasks' ownership changed since the run (or `verification` is `"wave"`) | Re-run the task's checks (`check run-many <CHK>... --if-stale`); in wave mode, wait until `aieos lock list` is empty |
| Agent slots idle while ready tasks wait | Their ownership overlaps a running task (`blocked_by_overlap` in `aieos tasks ready --json`), the dependencies are not VERIFIED yet, background reviewers hold slots, or `scheduling` is `"waves"` | Verify reported tasks promptly (each one, as it reports); narrow overlapping globs at the next re-plan; set `"scheduling": "rolling"` |
| `plan check` warns two tasks are serialized by an ownership overlap | Their `files_owned` globs intersect (often a shared `src/**`), so they can never run together | Narrow the globs to the files each task changes, or give the shared file to one task and make the other depend on it |
| `plan check` speedup is close to 1 | The plan is effectively a chain: one long critical path | Split XL/L tasks on the critical path; drop dependencies that are ordering preferences, not real needs |
| `review pending` lists a task that was already reviewed | Its files changed after `review mark` (a correction, or another task touched them), or it was reviewed for the other `--kind` only | Expected: review it again; `aieos review status --kind code\|security` shows when and by whom each task was reviewed |
| `plan check` estimate is too high, or warns it exceeds `time_budget_minutes` | A long critical path (L/XL tasks in a chain), overlapping ownership, few slots, or per-complexity minutes calibrated from slow past runs | Split the critical-path tasks the warning names and narrow their ownership; drop ordering-only dependencies; raise `max_parallel_agents`. Without 3 past samples the defaults in `estimates` apply: tune them |
| `aieos lock list` marks a lock `OVERDUE` | The agent has run past `overdue_factor` × its estimate (it may still be writing files, so it is not `STALE`) | Read its output and `aieos events list --type tool --last 30`. Looping → stop it, `aieos lock release <TASK>`, re-dispatch once with a narrower packet; a second overrun → split it via re-plan. Raise `overdue_factor` if your estimates run short |
| Checks too slow | `parallel_checks` set low, long full-suite commands as task checks, or many `"serial": true` checks | Use `"parallel_checks": "auto"` (cpus − 1, 2–8); give tasks task-scoped commands; keep `serial` for checks that write shared outputs; `report timing` names the slowest checks |
| Gate: "category typecheck has no …" | Mandatory category without a check | Add a real check (`aieos check add …`) or record `NOT APPLICABLE` with a specific reason |
| Recovery: "no code change since …" | Unchanged retry refused by design | Analyze the failure, change code, then re-run |
| Workflow `BLOCKED` | 3 failed correction attempts | Investigate `recovery-log.md`; then type `/ai-eos:verify reopen REC-NNN <reason>` and `/ai-eos:verify unblock RECOVERING <reason>` |
| `npm test` check passes with 0 tests in CI | Inherited test-runner variables | The runner strips `NODE_TEST_CONTEXT`, `JEST_WORKER_ID`, `VITEST*`, `PYTEST_CURRENT_TEST`. Report other leaks |
| Check commands behave differently on Windows | Commands run in Git Bash when available, otherwise `cmd.exe` | Install Git for Windows or set `CLAUDE_CODE_GIT_BASH_PATH` |
| "Why did that prompt?" | A guard concern | `node <plugin>/scripts/aieos.mjs guard explain <command>` or `--write <path>` (add `--agent <name> --task <TASK>` to see it as that agent) |
| An agent never reported; its task stays IN_PROGRESS | The subagent ended without a SubagentStop event | `aieos lock list` flags the lock `STALE` after `stale_lock_minutes`; `aieos lock release --stale`, then re-dispatch |
| Second feature: `plan check` demands tasks for last feature's requirements | The finished workflow was not archived | `/ai-eos:analyze` archives it (`aieos archive`); verified requirements become `implemented` |
| `report timing` flags a stage `serial` | That stage dispatched agents but averaged fewer than 1.5 running, or spent more than half its time with no agent running (the orchestrator alone) | By stage: **analyze**: a large repo surveyed by one analyst (check `aieos analyze shards`) or one analyst for several source documents; **plan**: a plan written without task planners; **run**: a chain of dependent tasks or ownership overlaps (`plan check` parallelism, `blocked_by_overlap`); **verify/ship**: checks and reviews run one after another. Widen it next time: shards, planner fan-out, narrower ownership, split critical-path tasks, a higher `max_parallel_agents` |
| `aieos analyze shards` returns one shard (or too few) | Small repo (about 300 files per shard), `max_parallel_agents` low (N ≤ slots − 2), or most files in one directory | Expected on small repos: one analyst is fastest. `--max N` caps the count; raise `max_parallel_agents` for more. A dominant directory is split one level deeper automatically |
| `analyze merge` output misses a shard, or a fragment edit disappeared | A repository analyst wrote `repo-analysis.md` instead of its fragment, or someone edited the merged region | Fragments in `engineering/.ai-eos/analysis/` are the source: fix the fragment (or re-dispatch that shard) and re-run `aieos analyze merge`; it rewrites the region between the survey markers |
| `plan merge` refuses: duplicate task IDs | Two planners used the same ID (ranges overlapped, or a draft reused an existing task's ID) | Renumber inside the planner's own range in its draft (or re-dispatch it with the list) and re-merge. Give each group a disjoint hundred (`BE-100…199`, `BE-200…299`) |
| `plan merge` refuses: unresolved `depends_on` | A draft names a task another group did not create, or a typo | Point it at the real task (the other planner's report `handoff` names it), or drop it when it is only an ordering preference; re-merge |
| A run feels slow | Unknown where time goes | `node <plugin>/scripts/aieos.mjs report timing`: time per stage, per agent (with model), per check, and prompts you answered |
| Too many permission prompts | `auto_allow` off, no workspace yet, or the change is outside the plan | Keep `"auto_allow": true`; run `aieos config install-settings`; give the P2 file to a task in the plan instead of editing it ad hoc; or tune `guards.exempt_paths` |
| Stop hook blocks with "has no recovery record" | A mandatory check failed and was not recorded | `aieos recovery open --check <CHK> --category <c>` or report the workflow as not complete |
| Live view pane not shown | Terminal narrower than 110 columns in fullscreen (the pane is then drawn inline above the prompt), the pane was closed, mods disabled by policy, or an untrusted workspace | Widen the terminal or look above the prompt; `/ai-eos-live open`; check that mods are enabled for the workspace (a mod written by Claude in a session needs you to turn mods on); `claude --debug` prints `ai-eos: ui.render hook skipped …` with the reason |
| No tokens or cost in the band | Usage comes from `turn.complete`, which fires once a turn ends; `claude -p` runs have no surface and draw nothing | Wait for the first completed turn; in headless runs read `aieos report timing --tokens` instead |
| Animations are distracting | `live.motion` is `full` | Set `"live": { "motion": "reduced" }` (glyphs still change, nothing tweens) or `"off"` (static redraw on change) in `engineering/ai-eos.config.json` |
| Too many cards in the transcript | `live.cards` is `all` | Set `live.cards` to `milestones` (default) or `off` |

## Diagnostics

```bash
node <aieos> state get --json            # full status
node <aieos> config validate             # config errors (defaults are used when invalid)
node <aieos> approval status             # why an approval is (in)valid
node <aieos> lock list                   # running tasks and bindings
node <aieos> events tail                 # the last events of the log the live view reads
claude --debug --plugin-dir ./plugins/ai-eos   # hook execution details
```

The CLI path appears in the AI-EOS context at session start (`aieos CLI: node "…/scripts/aieos.mjs"`).
