# AI-EOS 1.5.0 — Live view inside Claude Code

| Field | Value |
|---|---|
| Status | **AWAITING_APPROVAL** |
| Date | 2026-11-02 |
| Goal | A pane beside the chat that shows, while a workflow runs, which agent is doing what and how far the run has come. No browser, no extra process. |
| Builds on | 1.4.0 (`engineering/.ai-eos/*.json`, hooks, `aieos report timing`) |

## 0. What Claude Code gives us (checked against the 2.1.316 plugin API)

- A plugin may ship a **hooks module** (`hooks/hooks.json` → `"modules": ["./register.tsx"]`), a TypeScript file
  with `register(on)`. It runs inside the engine, with no Node and no DOM; everything goes through `$`.
- `$.ui.open({ id, title })` opens a **pane**: docked beside the transcript in fullscreen from 110 columns,
  otherwise inline above the prompt. The plugin draws it by hooking `ui.render` for `{ component: 'Pane', requestId }`
  and returning a tree of `Box`/`Text`/`Button` elements. One pane per id; the person tabs between panes
  (ctrl+x tab) and closes them (Esc or ctrl+x x). The pane is raised on every surface: terminal, desktop app,
  VS Code, mobile.
- The pane knows which transcript is in view (`view.agentId`), so it can show the whole board on the main
  conversation and one agent's card when the person opens that agent's transcript.
- `$.ui.status(text)` pins one line under the prompt; `$.ui.notify(text)` raises an OS notification;
  `$.ui.toast(text)` a transient message.
- `$.agent.list()` returns every subagent of the session with `id`, `type`, `description`, `status`
  (`pending | running | waiting | idle | completed | failed | killed`) and `parentId`.
- The classic hook events are hookable from the module as `classic.PostToolUse`, `classic.SubagentStart`,
  `classic.SubagentStop`, `classic.Stop`, `classic.Notification`, with the same `e` the command hooks receive.
- `$.fs.read(path)` reads a file (4 MiB limit), `$.clock.every(ms, fn)` ticks, `$.store` persists across
  sessions, `$.state` across reloads within a session. Values the drawing reads live in **atoms**
  (`atom`, `read`, `update`): a write redraws every reader. Each atom is declared in `types/index.d.ts`.
- `$.command.register({ name })` plus a `command.run` hook gives `/ai-eos-live` as a slash command.
- `claude plugin validate <dir>` checks the module statically; `claude plugin test <dir>` runs `*.test.tsx`
  against the engine's test kit with mounted surfaces (`['terminal', 'desktop']`).

Open point to settle in the first hour (Phase 0): whether one plugin's `hooks.json` may carry both `"hooks"`
(our command hooks) and `"modules"`. If the validator refuses the mix, the live view ships as a companion
plugin `plugins/ai-eos-live` in the same marketplace, declaring `dependencies: ["ai-eos"]`, and nothing else
in this plan changes.

## 1. What the person sees

### 1.1 The pane (`AI-EOS` tab, opened automatically when a workspace is detected)

```
 AI-EOS · IN_PROGRESS · wave 2 of 3 · 00:04:12                 ████████░░░░ 62 %
 ───────────────────────────────────────────────────────────────────────────────
 Tasks  3 verified · 2 running · 1 ready · 0 failed             checks 4/6 PASS
 ───────────────────────────────────────────────────────────────────────────────
 ● BE-002  backend-engineer   sonnet   01:48  Add refresh-token endpoint
          └ editing src/server/auth.js · 7 tool calls · last: npm test
 ● FE-002  frontend-engineer  sonnet   01:46  Login form error states
          └ editing src/frontend/login.js · 5 tool calls · last: Edit
 ○ BE-003  backend-engineer   opus     ready  Rotate secrets (P2, waits BE-002)
 ✔ BE-001  backend-engineer   sonnet   02:10  verified · CHK-UNIT PASS
 ✔ FE-001  frontend-engineer  sonnet   01:52  verified
 ✔ DB-001  backend-engineer   opus     03:05  verified · CHK-MIG PASS
 ───────────────────────────────────────────────────────────────────────────────
 ⚠ 1 permission prompt waiting (Bash: rm -rf dist)        REC-001 attempt 1/3
 next: /ai-eos:verify   ·   [Open status] [Timing] [Prompts]
```

- **Header**: workflow state, wave n of m (from `tasks waves`), elapsed since the state entered IN_PROGRESS,
  and the **completion bar**.
- **Agent rows**: one per task in READY/IN_PROGRESS/REPORTED/FAILED/VERIFIED. Glyph by state (● running,
  ○ ready, ◐ reported, ✔ verified, ✖ failed, ⏸ blocked), agent type, routed model, elapsed, task title, and a
  second line with the file last written, the tool-call count and the last tool. Running rows refresh every
  second.
- **Footer**: anything that needs the person (permission prompt waiting, BLOCKED state, recovery attempts),
  and the single next command, with buttons that run `/ai-eos:status`, `report timing`, and show the
  prompt log.
- With an **agent transcript in view** (the person opened a task from the tasks list), the pane shows only
  that agent's card, expanded: owned files, the validation commands it must run, time in each tool.

### 1.2 Status line (always on, even when the pane is closed)

`AI-EOS IN_PROGRESS · 2 running · 62 % · 1 prompt waiting` via `$.ui.status`. Cleared outside a workspace.

### 1.3 Notifications

`$.ui.notify` on: a permission prompt that waits more than 10 s, workflow → BLOCKED, workflow → COMPLETED,
release → DEPLOYED. Off by `live.notify: false` in `ai-eos.config.json`.

## 2. How completion is measured

Percent = weighted progress over the plan's tasks, each task's weight its complexity (XS 1, S 2, M 3, L 5,
XL 8), each task's progress by state: PENDING 0, READY 0.05, IN_PROGRESS 0.35 (+ up to 0.25 by its own
validation checks that have passed), REPORTED 0.7, VERIFIED 1.0, FAILED/BLOCKED keep their last value.
Phase after IN_PROGRESS adds a fixed share: INTEGRATING 5 %, VERIFYING 10 % (the mandatory re-run), so the
bar reaches 100 % only at COMPLETED. The same number is written by the engine into `state.json`
(`progress: { percent, weights, at }`) so `/ai-eos:status`, `progress.md` and the pane agree.

## 3. Data flow

```
engine commands / hook scripts ──► engineering/.ai-eos/events.jsonl  (append-only, one JSON per line)
                                       │
hooks module (register.tsx) ◄──────────┘ tails the file on classic.PostToolUse, classic.SubagentStop,
   │                                     classic.Stop, classic.Notification and a 1 s clock tick
   ├─ $.agent.list()  live status of every subagent (running / completed / failed)
   ├─ atoms: board, agents, prompts, progress
   └─ ui.render(Pane) · $.ui.status · $.ui.notify
```

Why a log and not the JSON files: the pane needs *what just happened* (dispatch, report received, check
verdict, prompt) and *when*, which six snapshot files cannot give without diffing. The event log is also the
input `report timing` and the archive's run report will read from.

Events (`{ ts, type, ... }`): `state` (from, to, reason), `dispatch` (task_id, agent, agent_id, model, wave),
`report` (task_id, status, valid), `task` (task_id, from, to), `lock` (task_id, acquired|released|stale),
`check` (check_id, verdict, reused, ms), `recovery` (id, action), `prompt` (tool, summary, waited_ms),
`tool` (agent_id, task_id, tool, path|command summary; written by post-bash/post-write hooks only for agents
holding a lock), `progress` (percent).

## 4. Work breakdown

| # | Task | Owner | Size | Files |
|---|---|---|---|---|
| LV-000 | Spike: validate a minimal module next to the command hooks; decide same-plugin vs companion plugin | orchestrator | XS | `hooks/hooks.json`, `hooks/register.tsx` |
| LV-001 | `events.jsonl`: `appendEvent()` in `scripts/lib/events.mjs` under the workspace lock; emit from state/task transitions, dispatch, reports, locks, checks, recovery, archive; add to `.ai-eos/.gitignore`; rotate at 5 MB | backend-engineer | M | `scripts/lib/{events,state,tasks,locks,checks,recovery,reports,archive}.mjs`, `scripts/cmd/*.mjs` |
| LV-002 | Progress model: `computeProgress(tasks, state, checks)` in `scripts/lib/progress.mjs`; written to `state.json.progress` on every transition; shown by `aieos state get`, `/ai-eos:status`, `progress.md` | backend-engineer | S | `scripts/lib/progress.mjs`, `scripts/lib/status.mjs`, `skills/status/SKILL.md` |
| LV-003 | Tool events from hooks: `post-bash.mjs` / `post-write.mjs` append a `tool` event for lock-holding agents (file or command summary, 120 chars, secrets redacted); `notification.mjs` appends `prompt` events with `waited_ms` on resolution | backend-engineer | S | `hooks/scripts/{post-bash,post-write,notification}.mjs` |
| LV-004 | Hooks module: reader of `events.jsonl` (offset-based tail, 4 MiB guard), atoms `board/agents/prompts/progress`, `$.agent.list()` merge, 1 s tick only while something runs | frontend-engineer | M | `hooks/register.tsx`, `hooks/live/{reader,model}.ts`, `types/index.d.ts` |
| LV-005 | Pane drawing: header with bar, agent rows, footer, per-agent view (`view.agentId`), buttons; terminal and desktop element tables; width-aware (truncate at `bodyColumns`) | frontend-engineer | M | `hooks/live/pane.tsx` |
| LV-006 | Status line, notifications, `/ai-eos-live` command (open/close/toggle), `live.*` config keys and schema (`enabled`, `notify`, `auto_open`, `tick_ms`) | frontend-engineer | S | `hooks/register.tsx`, `schemas/config.schema.json`, `scripts/lib/config.mjs` |
| LV-007 | Tests: unit for progress model and event log; `claude plugin test` cases for the pane (empty workspace, running wave, blocked, completed) on terminal and desktop; structure test for the module and contract; e2e scenario P asserts `events.jsonl` has dispatch/report/check events and `progress.percent === 100` at COMPLETED | qa | M | `tests/unit/{progress,events}.test.mjs`, `hooks/live/pane.test.tsx`, `tests/structure/*`, `tests/e2e/run-scenarios.mjs` |
| LV-008 | Docs and release: hooks-guide (module section), README screenshot, troubleshooting (pane not placed: < 110 columns, mods not enabled), CHANGELOG 1.5.0, version bump, template pin v1.5.0 | docs | S | `docs/*.md`, `CHANGELOG.md`, `.claude-plugin/plugin.json`, `templates/claude-settings.project.json` |

Waves: LV-000 alone → LV-001 + LV-002 + LV-003 in parallel → LV-004 + LV-005 + LV-006 in parallel (LV-004 and
LV-005 share `hooks/live/`, split by file) → LV-007 → LV-008. Estimated three to four working sessions.

## 5. Constraints and decisions

- **Zero dependencies stays.** The module is plain TSX compiled by the engine; no bundler, no npm packages.
- **Security guards untouched.** The module never hooks `tool.call` or decides permissions; it reads and draws.
  All deny/ask logic stays in the existing command hooks.
- **Read-only in the UI.** Buttons run the engine's read-only commands or type a slash command; no button
  changes state, approves a plan or releases a lock. Those stay typed by the person.
- **Fails quiet.** A corrupt or missing log draws "no workflow" and logs once via `$.ui.log`; a hook that
  throws is skipped by the engine and never blocks a tool call.
- **No secrets in events.** Tool summaries pass through the existing redaction used by `prompts.jsonl`.
- **Headless runs unaffected.** Under `claude -p` there is no surface: the module loads, draws nothing, and the
  event log still feeds `report timing` and the archive.

## 6. Acceptance

| AC | Criterion | Evidence |
|---|---|---|
| LV-AC-1 | During `/ai-eos:run` with two parallel tasks the pane shows both agents as running with model, elapsed and last tool, within 2 s of each change | manual run in the terminal at ≥ 110 columns; screenshot in `engineering/validation/evidence/` |
| LV-AC-2 | The completion bar reaches 100 % exactly at COMPLETED and equals `state.json.progress.percent` | e2e scenario P assertion |
| LV-AC-3 | A waiting permission prompt appears in the footer and the status line within one tick | hook test with `classic.Notification` |
| LV-AC-4 | Pane, status line and notification render on terminal and desktop element tables | `claude plugin test` matrix |
| LV-AC-5 | 147 existing tests still pass; `claude plugin validate --strict` passes; CI green on three OSes | CI |
| LV-AC-6 | Nothing the module does can deny, allow or alter a tool call | validator report lists no gating hooks for the module |

## 7. Out of scope (later)

Browser dashboard, GitHub PR summary comment, archived HTML run report, cost per agent (needs the engine to
receive usage figures the hooks do not carry today).
