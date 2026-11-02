# AI-EOS 1.5.0 — Live view inside Claude Code

| Field | Value |
|---|---|
| Status | **IMPLEMENTED** (2026-11-02, branch ccr-f772a247-7l8ta0; live scenario P re-run pending) |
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
- **Animation**: a `Raster` element (`columns` × `rows` of cells, each a code point with foreground and background
  colour) is repainted in place by `$.ui.blit({ requestId, key, cells })` with no redraw of the tree; frames fold at
  up to 120 a second, about 60 shown. Text-only animation (spinner glyphs, pulsing dots) is an atom update on a
  `$.clock.every` tick, which redraws just the readers.
- **Always visible**: a `ui.render` hook on `{ component: 'AbovePrompt' }` draws a band directly above the prompt,
  on every surface, docked pane or not. It knows `isWorking` (a turn is running), `bodyColumns` and `maxRows`.
- **Small step elements**: `$.ui.place({ id })` puts a plugin-drawn row at the end of the transcript, scrolling
  with the conversation, so each dispatch, report and verdict can leave a compact card in the flow.
- **Tokens and cost**: `$.session.usage()` returns the context window fill (`context.percent`), the rate-limit
  windows and the session cost as `/cost` totals it. `turn.complete` carries `usage` (`input_tokens`,
  `output_tokens`, cache read and creation, `model`) and `agentId`, so tokens can be summed per agent and per task.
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

### 1.4 Always-visible band (above the prompt, on every screen)

One or two rows that never leave the screen, even with the pane closed or the terminal narrow:

```
 ◐ AI-EOS  IN_PROGRESS  ▰▰▰▰▰▰▱▱▱▱ 62 %  ●BE-002 ●FE-002 ○BE-003 ✔3   ⏱ 04:12   ⬡ 41.2k tok · $0.38   ctx 31 %
```

- Left: a spinner glyph that turns while any agent runs and sits still otherwise; the state; the bar.
- Middle: one glyph per task in the current wave, so the person sees three agents go from ○ to ● to ✔ without
  reading a word. A newly verified task flashes bright for two seconds, then dims.
- Right: elapsed, tokens and cost of this workflow, context-window fill of the main conversation (turns amber at
  70 %, red at 85 %, the point where `/compact` is worth typing).
- The band collapses to the first 40 columns on narrow terminals and yields to the engine's own surveys.

### 1.5 Animations (small, meaningful, cheap)

| Where | What moves | How |
|---|---|---|
| Band and pane header | Spinner glyph (⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏) while a turn or an agent runs; frozen ◉ when waiting on a prompt, ✔ at COMPLETED | atom tick at 8 fps, only while `isWorking` or an agent is `running` |
| Completion bar | Fills smoothly from the old to the new percent over 600 ms (ease-out), with a brighter leading cell; one-off shimmer sweep when a wave completes | `Raster` 1 row × bar width, `$.ui.blit` at 30 fps for the 600 ms, then idle |
| Agent rows | A row fades in when dispatched, its glyph pulses between ● and ◉ while the agent is mid-tool-call, settles to ✔ with a short "✔ verified" flash, ✖ shakes once (two frames) on FAILED | atom updates from `classic.PostToolUse`, `classic.SubagentStop`, task events |
| Last-tool line | Marquee only when the summary is wider than the row; otherwise static | tick at 4 fps only for the rows that overflow |
| Token counter | Counts up to the new total over 400 ms instead of jumping | atom tween on the tick |
| Step cards | A card slides in as one row and expands to its final three rows over three frames | `$.ui.place` then redraw |
| Prompt waiting | The footer line blinks at 1 Hz for the first 10 s, then stays lit and the OS notification fires | tick |

Rules: nothing animates when nothing changes; all timers stop within one tick of the last running agent
finishing; `live.motion` = `full` (default) · `reduced` (no tweens or marquee, state glyphs still change) ·
`off` (static redraw on change only). Under `reduced` or on a surface that reports no viewport, the bar is drawn
with Text blocks instead of a Raster. Every animation is a pure function of `(state, now)`, so the test kit can
render any frame deterministically.

### 1.6 Tokens and cost

- **Per workflow**: input, output and cached tokens, cost, elapsed; shown in the band and the pane header.
- **Per agent and per task**: each `turn.complete` carries `agentId` and `usage`; the module maps `agentId` to the
  task through the dispatch event and accumulates. The pane row shows `12.4k tok · $0.09` beside the model, so a
  task that burns tokens without reporting is visible before it fails.
- **Per phase**: PLANNING, IN_PROGRESS, INTEGRATING, VERIFYING totals, feeding `report timing` (which becomes
  `report timing --tokens`) and the archive's run report.
- **Context pressure**: the main conversation's `context.percent` from `$.session.usage()`; the band colours it
  and the footer suggests `/compact` at 85 %. Rate-limit windows (`five_hour`, `seven_day`) show as a small
  remaining-share gauge when the API reports them, so an auto-mode run does not stall unseen on a limit.
- **Budget**: optional `live.budget_usd`; the bar's track turns amber at 80 % of budget and the footer says so.
  Informational only, the plugin never stops a run on cost (that stays with `--max-budget-usd`).
- Totals are written by the module into `engineering/.ai-eos/usage.json` so `/ai-eos:status` and the archive
  can read them without the UI.

### 1.7 Step cards in the transcript (the smaller viewable elements)

Beyond the pane, each milestone leaves a compact, scrollable card in the conversation through `$.ui.place`, so
someone reading the transcript later sees the run's shape without opening anything:

```
 ┌ ▶ wave 2 dispatched · BE-002 → backend-engineer (sonnet) · FE-002 → frontend-engineer (sonnet) ───────┐
 │ ✔ BE-001 verified in 02:10 · CHK-UNIT PASS (reused) · 9.8k tok                                       │
 │ ✖ CHK-LINT FAIL → REC-001 opened · correction attempt 1 of 3                                           │
 └ ⚑ 1 prompt waiting · Bash: rm -rf dist · answer in the prompt below ─────────────────────────────────┘
```

Cards are display-only (the model and the transcript file never see them), one row high by default, three rows
expanded on hover or focus; `live.cards` = `all` · `milestones` (default: dispatch, verified, failed, blocked,
completed) · `off`.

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
   ├─ turn.complete (usage, agentId) and $.session.usage()  ──► usage.json (per workflow / agent / task / phase)
   ├─ atoms: board, agents, prompts, progress, usage, motion (frame clock)
   └─ ui.render(Pane) · ui.render(AbovePrompt) · $.ui.place cards · $.ui.blit bar · $.ui.status · $.ui.notify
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
| LV-009 | Band above the prompt: `AbovePrompt` render hook, narrow-width collapse, survey yield, wave glyph strip with flash | frontend-engineer | S | `hooks/live/band.tsx` |
| LV-010 | Motion engine: frame clock atom, tweens (bar fill, counter), spinner table, `Raster` bar with `$.ui.blit` at 30 fps during transitions, Text fallback, `live.motion` modes, all frames pure functions of `(state, now)` | frontend-engineer | M | `hooks/live/motion.ts`, `hooks/live/bar.ts` |
| LV-011 | Usage: `turn.complete` and `$.session.usage()` accumulation per workflow / agent / task / phase; `usage.json`; context and rate-limit gauges; `live.budget_usd`; `report timing --tokens` | backend-engineer | M | `hooks/live/usage.ts`, `scripts/lib/timing.mjs`, `scripts/cmd/report.mjs` |
| LV-012 | Step cards: `$.ui.place` on milestone events, one-row and expanded forms, `live.cards` modes | frontend-engineer | S | `hooks/live/cards.tsx` |
| LV-007 | Tests: unit for progress model, event log, usage accumulation and tween maths; `claude plugin test` cases for the pane, band and cards (empty workspace, running wave, blocked, completed; frames at t=0, 300 ms, 600 ms under each `live.motion` mode) on terminal and desktop; structure test for the module and contract; e2e scenario P asserts `events.jsonl` has dispatch/report/check events and `progress.percent === 100` at COMPLETED | qa | M | `tests/unit/{progress,events}.test.mjs`, `hooks/live/pane.test.tsx`, `tests/structure/*`, `tests/e2e/run-scenarios.mjs` |
| LV-008 | Docs and release: hooks-guide (module section), README screenshot, troubleshooting (pane not placed: < 110 columns, mods not enabled), CHANGELOG 1.5.0, version bump, template pin v1.5.0 | docs | S | `docs/*.md`, `CHANGELOG.md`, `.claude-plugin/plugin.json`, `templates/claude-settings.project.json` |

Waves: LV-000 alone → LV-001 + LV-002 + LV-003 in parallel → LV-004 + LV-010 + LV-011 in parallel → LV-005 +
LV-006 + LV-009 + LV-012 in parallel (all under `hooks/live/`, split by file) → LV-007 → LV-008. Twelve tasks,
five waves of up to four agents; estimated five working sessions.

## 5. Constraints and decisions

- **Zero dependencies stays.** The module is plain TSX compiled by the engine; no bundler, no npm packages.
- **Security guards untouched.** The module never hooks `tool.call` or decides permissions; it reads and draws.
  All deny/ask logic stays in the existing command hooks.
- **Read-only in the UI.** Buttons run the engine's read-only commands or type a slash command; no button
  changes state, approves a plan or releases a lock. Those stay typed by the person.
- **Fails quiet.** A corrupt or missing log draws "no workflow" and logs once via `$.ui.log`; a hook that
  throws is skipped by the engine and never blocks a tool call.
- **No secrets in events.** Tool summaries pass through the existing redaction used by `prompts.jsonl`.
- **Animation budget.** Timers run only while something moves; idle cost is zero. A blit frame is one row of cells,
  never the whole pane. If a surface drops frames (blit answers `deny`), the module falls back to Text for the rest
  of the session and logs once.
- **Tokens are observed, never enforced.** The module reports usage; the engine and the person decide.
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
| LV-AC-7 | The band shows state, bar, wave glyphs, tokens, cost and context fill with the pane closed, at 80 columns | manual run; test-kit render at 80 and 160 columns |
| LV-AC-8 | Bar, counter and spinner frames are deterministic for a given `(state, now)`; `live.motion: off` renders no timer | unit tests on `motion.ts`; test-kit frame snapshots |
| LV-AC-9 | Per-task tokens in the pane equal the sum of that agent's `turn.complete` usages; workflow totals match `usage.json` and `report timing --tokens` | hook test feeding synthetic `turn.complete` events |
| LV-AC-10 | Every milestone of scenario P leaves one card in the transcript under `live.cards: milestones`; none under `off` | test-kit `Placed` renders |

## 7. Implementation notes (what differs from the plan above)

- One plugin carries both the command hooks and the hooks module (`hooks/hooks.json` has `hooks` and `modules`);
  no companion plugin was needed (LV-000).
- The validator accepts `read`/`update` only on atoms declared with `atom(...)` in the same file, so
  `hooks/live/state.ts` exports the shapes and initial values and each drawing file re-declares the atoms it reads.
- The completion bar is a `Raster` repainted by the motion atom's redraw at 8 frames a second (125 ms ticks) while a
  tween runs, not a 30 fps `$.ui.blit` loop: the same smooth fill at a lower cost, and one code path for all surfaces.
- `waited_ms` on prompt events is not recorded (the Notification hook has no resolution signal); the board clears a
  prompt on the next tool or report event and the pane shows "waiting since".
- Tool events are logged for the main session too (`agent_type: main`), not only for lock-holding agents.
- Non-COMPLETED phases are capped at 99.9 % so the bar reaches 100 only at COMPLETED.
- `nextCommand`: READY → `/ai-eos:ship`, IN_PROGRESS → `/ai-eos:status`, INTEGRATING → `/ai-eos:review`.
- Per-task cost is an estimate: the session cost (authoritative) multiplied by the task's token share.
- Tests: 165 engine/hook/structure/integration tests and 17 module tests (`claude plugin test`), all passing;
  `claude plugin validate --strict` passes for plugin and marketplace with no gating `tool.call`/`tool.check` hooks.

## 8. Out of scope (later)

Browser dashboard, GitHub PR summary comment, archived HTML run report, sound cues, images in the pane
(the `Image` element exists but needs a terminal that draws them).
