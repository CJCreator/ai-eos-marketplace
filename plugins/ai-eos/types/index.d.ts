// Type contract of the AI-EOS hooks module: the shapes of its $.state values and of everything
// hooks/live/*.ts share. Self-contained by rule (claude plugin validate refuses an import here);
// the constants that go with these types live in hooks/live/contract.ts.
/** One line of engineering/.ai-eos/events.jsonl (see scripts/lib/events.mjs for the field list). */
export type LogEvent = {
  ts: string
  seq: number
  type:
    | 'state' | 'task' | 'dispatch' | 'report' | 'lock' | 'check' | 'recovery'
    | 'prompt' | 'tool' | 'progress' | 'archive' | 'usage' | 'review'
  [field: string]: unknown
}

export type WorkflowState =
  | 'DRAFT' | 'ANALYZING' | 'PLANNING' | 'AWAITING_APPROVAL' | 'READY' | 'IN_PROGRESS'
  | 'INTEGRATING' | 'VERIFYING' | 'RECOVERING' | 'BLOCKED' | 'COMPLETED' | 'FAILED'

export type TaskState = 'PENDING' | 'READY' | 'IN_PROGRESS' | 'REPORTED' | 'VERIFIED' | 'BLOCKED' | 'FAILED'

/** Token and cost figures, summed over whatever scope holds them. */
export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  cost_usd: number
  turns: number
}


/** One task of the plan as the pane draws it. */
export type TaskRow = {
  task_id: string
  title: string
  agent: string            // backend-engineer, frontend-engineer, …
  model: string | null     // routed model of the latest dispatch
  state: TaskState
  complexity: 'XS' | 'S' | 'M' | 'L' | 'XL'
  wave: number | null
  agent_id: string | null  // the running subagent's id (from the lock / dispatch), if any
  started_at: number | null   // ms since epoch of the latest dispatch
  finished_at: number | null  // ms of the latest report or verification
  tool_calls: number
  last_tool: string | null    // "Edit src/server/auth.js", "Bash npm test"
  last_tool_at: number | null
  last_file: string | null
  /** `concurrent`: a FAIL taken while other tasks ran (re-run it; not a real failure yet). */
  checks: { check_id: string; verdict: string | null; concurrent?: boolean }[]
  usage: Usage
  /** On the critical path (from the dispatch event); drawn as ◆. */
  critical?: boolean
  /** Scheduling rank of the latest dispatch (1 = dispatched first when slots are scarce). */
  rank?: number | null
  /** Marked by a code `review` event since its latest dispatch (incremental review). */
  reviewed?: boolean
  /** Marked by a `review` event of kind `security` since its latest dispatch. */
  security_reviewed?: boolean
  /** Started speculatively (a dependency only REPORTED, not yet VERIFIED); drawn as ⚡ until confirmed or cancelled. */
  speculative?: boolean
  /** The engine's estimate of the latest dispatch (ms); null when the dispatch carried none. */
  estimate_ms?: number | null
  /** Live status of the subagent from $.agent.list(), when it is known. */
  live: 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed' | null
  /** ms when the row last changed state: drives the flash / fade animations. */
  changed_at: number
}

export type PromptWaiting = {
  tool: string | null
  summary: string
  agent_type: string | null
  since: number           // ms
}

export type RecoveryRow = { id: string; check_id: string; status: string; attempts: number; max_attempts: number }

/** The whole board: the one value the pane, band, cards and status line read. */
export type Board = {
  has_workspace: boolean
  workflow_id: string | null
  state: WorkflowState | null
  state_since: number | null     // ms the current state was entered
  wave: { current: number; total: number } | null
  tasks: TaskRow[]
  prompt: PromptWaiting | null   // a permission prompt waiting on the person
  recoveries: RecoveryRow[]
  /** `concurrent` counts the FAILs among `fail` taken while other tasks ran (to re-run). */
  checks: { pass: number; fail: number; total: number; concurrent?: number }
  /**
   * `eta_ms`: the engine's remaining simulated run time (0 at COMPLETED, null unknown), as of
   * `eta_at` (ms the module learned it), so a drawing can count it down between progress events.
   */
  progress: { percent: number; phase: string; previous: number; changed_at: number; eta_ms?: number | null; eta_at?: number }
  usage: { workflow: Usage; by_phase: Record<string, Usage> }
  context_percent: number | null // the main conversation's context-window fill
  rate_limits: { name: string; used_percent: number; resets_at: number | null }[]
  budget_usd: number | null
  last_event_seq: number
  updated_at: number
  /** Milestones not yet turned into transcript cards (drained by cards.tsx). */
  pending_cards: Milestone[]
  /** Latest verdict per check_id (what `checks` totals are computed from); absent on an unfolded board. */
  check_verdicts?: Record<string, string>
  /** check_ids whose latest FAIL was taken while other tasks ran. */
  concurrent_checks?: string[]
  /** Running tasks over `max_parallel_agents` (the engine's slots). */
  slots?: { running: number; max: number }
  /** Scheduling mode from the latest dispatch event (`rolling` overlaps waves). */
  scheduling?: 'rolling' | 'waves' | null
  /** Incremental reviews seen (review events, every kind) and who made the latest; `security_events` counts kind `security`. */
  review?: { events: number; reviewer: string | null; at: number | null; security_events?: number }
  /** Background reviewer subagents running that are not bound to a task. */
  reviewers_running?: number
  /** Other features' workflows (`aieos worktree`), read from the main checkout's registry; absent or empty when none. */
  features?: FeatureRow[]
  /** Open decisions of engineering/.ai-eos/inbox.json (`aieos inbox`); absent or empty when none wait. */
  inbox?: InboxRow[]
  /** The autopilot policy: true approved and valid, false needs `/ai-eos:decide approve autopilot`, null/absent no policy configured. */
  autopilot?: boolean | null
}

/** One open inbox item, as the band counts it and the pane lists it. */
export type InboxRow = {
  id: string                 // D-001
  kind: string               // plan, ask, question, recovery, …
  summary: string
  options: string[]
  recommended: string | null
  created_at: string | null
  requirement_ids?: string[]  // 1.11: the requirements a question concerns
}

/** A one-time code that approves exactly the items it names (lib/bulkapprove.mjs). */
export type BulkCode = {
  code: string               // 4 characters, a digit and a letter
  items: string[]            // D-NNN ids the code covers
  issued_at: string
  expires_at: string
  used_at: string | null
}

/** Why a failing run is a failure (`real`, `concurrent`, `environment`, `flaky`) and the tests it named. */
export type FailureSignature = {
  runner: string
  tests: string[]
  files: string[]
  excerpt: string[]
  hash: string | null
}

/** Where a recovery item's failing tasks came from (lib/recovery.mjs attributeFailure). */
export type RecoveryAttribution = { method: 'reported_since_pass' | 'all_users' }

/** The covered work of an earlier partial attempt, shown in the next packet. */
export type PreviousReport = { status: 'partial'; covered: string }

/** Another worktree's workflow, as the band shows it (`auth 64%`). */
export type FeatureRow = {
  name: string           // the worktree name, or `main` for the main checkout seen from a worktree
  state: string | null   // its workflow state
  percent: number        // 0..100
  /** Open decisions in that checkout's inbox (answered in a session there); absent when unknown. */
  decisions?: number
}

export type Milestone = {
  id: string                                   // unique, e.g. `dispatch:2:BE-002`
  kind: 'dispatch' | 'verified' | 'failed' | 'blocked' | 'completed' | 'prompt' | 'recovery' | 'archive'
  at: number
  text: string                                 // one-row summary
  detail: string[]                             // the expanded rows
}


/** Settings read from engineering/ai-eos.config.json `live` (defaults in scripts/lib/config.mjs). */
export type LiveConfig = {
  enabled: boolean
  auto_open: boolean
  motion: 'full' | 'reduced' | 'off'
  cards: 'all' | 'milestones' | 'off'
  notify: boolean
  tick_ms: number
  /** The spending cap: top-level `budget_usd` of the config, else `live.budget_usd` (1.8.x). */
  budget_usd: number | null
  /** Top-level `max_parallel_agents` of the config (not under `live`). */
  max_parallel_agents: number
  /** Top-level `overdue_factor` of the config: a running task past this × its estimate is overdue (default 2). */
  overdue_factor: number
}


export type AgentUsage = Usage & { model: string | null }

/** The frame clock the animations read: advanced by motion.ts only while something moves. */
export type Motion = {
  now: number          // ms of the last tick
  frame: number        // increments per tick
  running: boolean     // true while a timer is armed
}

declare module 'claude-code' {
  interface PluginState {
    'ai-eos': {
      board: Shaped<Board>
      motion: Shaped<Motion>
      /** Usage per subagent id, accumulated from turn.complete until a task claims it. */
      agentUsage: Shaped<Record<string, AgentUsage>>
      /** Whether the person closed the pane this session (do not reopen it on every event). */
      paneClosed: Shaped<boolean>
    }
  }
}
