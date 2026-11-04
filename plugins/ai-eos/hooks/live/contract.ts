// Shared constants of the AI-EOS live view. The types are in types/index.d.ts (the plugin's $.state
// contract, which must stay self-contained); every file under hooks/live/ imports both from here.
// Nothing here imports from the engine: the module runs inside Claude Code, with no Node.
import type { Board, LiveConfig, TaskState, Usage } from '../../types'

export type {
  AgentUsage, Board, FeatureRow, InboxRow, LiveConfig, LogEvent, Milestone, Motion, PromptWaiting, RecoveryRow, TaskRow, TaskState, Usage, WorkflowState,
} from '../../types'

export const EMPTY_USAGE: Usage = {
  input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: 0, turns: 0,
}

/** `max_parallel_agents` when the config does not say (mirrored from scripts/lib/config.mjs). */
export const DEFAULT_MAX_PARALLEL_AGENTS = 50

/** `overdue_factor` when the config does not say: a running task past 2 × its estimate is overdue (mirrored from scripts/lib/config.mjs). */
export const DEFAULT_OVERDUE_FACTOR = 2

/**
 * Marks: a critical-path task, a FAIL taken while other tasks ran (re-run), a code-reviewed task, a
 * security-reviewed task, a running task past `overdue_factor` × its estimate (⌛ is two columns wide).
 */
export const CRITICAL_GLYPH = '◆'
export const CONCURRENT_FAIL_GLYPH = '✖~'
export const REVIEWED_GLYPH = '☑'
export const SECURITY_REVIEWED_GLYPH = '⛨'
export const OVERDUE_GLYPH = '⌛'
/** A task started speculatively: one of its dependencies is REPORTED, not yet VERIFIED (scheduling "speculative"). */
export const SPECULATIVE_GLYPH = '⚡'

export const EMPTY_BOARD: Board = {
  has_workspace: false, workflow_id: null, state: null, state_since: null, wave: null, tasks: [], prompt: null,
  recoveries: [], checks: { pass: 0, fail: 0, total: 0 },
  progress: { percent: 0, phase: 'none', previous: 0, changed_at: 0, eta_ms: null, eta_at: 0 },
  usage: { workflow: { ...EMPTY_USAGE }, by_phase: {} }, context_percent: null, rate_limits: [], budget_usd: null,
  last_event_seq: 0, updated_at: 0, pending_cards: [],
  concurrent_checks: [], slots: { running: 0, max: DEFAULT_MAX_PARALLEL_AGENTS }, scheduling: null,
  review: { events: 0, reviewer: null, at: null, security_events: 0 }, reviewers_running: 0,
}

export const DEFAULT_LIVE_CONFIG: LiveConfig = {
  enabled: true, auto_open: true, motion: 'full', cards: 'milestones', notify: true, tick_ms: 1000, budget_usd: null,
  max_parallel_agents: DEFAULT_MAX_PARALLEL_AGENTS, overdue_factor: DEFAULT_OVERDUE_FACTOR,
}

export const PANE_ID = 'ai-eos'
export const PANE_TITLE = 'AI-EOS'
export const WORKSPACE_DIR = 'engineering/.ai-eos'
export const EVENTS_FILE = `${WORKSPACE_DIR}/events.jsonl`
export const USAGE_FILE = `${WORKSPACE_DIR}/usage.json`
export const CONFIG_FILE = 'engineering/ai-eos.config.json'
/** The main checkout's worktree registry and, in a worktree, its pointer to the main checkout (both from scripts/lib/worktree.mjs). */
export const WORKTREES_FILE = `${WORKSPACE_DIR}/worktrees.json`
export const WORKTREE_POINTER_FILE = `${WORKSPACE_DIR}/worktree.json`
/** Decisions waiting on the person (scripts/lib/inbox.mjs) and the approvals the autopilot policy is checked against. */
export const INBOX_FILE = `${WORKSPACE_DIR}/inbox.json`
export const APPROVALS_FILE = `${WORKSPACE_DIR}/approvals.json`
/** Written by `aieos autopilot status` ({ valid }); read only when the module cannot hash the policy itself. */
export const AUTOPILOT_STATUS_FILE = `${WORKSPACE_DIR}/autopilot-status.json`
/** Keys of `config.autopilot` the policy approval does not cover (mirrored from scripts/lib/autopilot.mjs). */
export const AUTOPILOT_UNHASHED_KEYS = ['proposed_from', 'summary']

/** Glyphs by task state, the same in every drawing so the person learns them once. */
export const STATE_GLYPH: Record<TaskState, string> = {
  PENDING: '·', READY: '○', IN_PROGRESS: '●', REPORTED: '◐', VERIFIED: '✔', BLOCKED: '⏸', FAILED: '✖',
}

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

/** Task weight by complexity, mirrored from scripts/lib/progress.mjs. */
export const COMPLEXITY_WEIGHT = { XS: 1, S: 2, M: 3, L: 5, XL: 8 } as const

/** The engine's state file: its presence is what "has a workspace" means; `progress` in it seeds a cold start. */
export const STATE_FILE = `${WORKSPACE_DIR}/state.json`

/** Motion timings (ms), the same in the pane, the band and the tests. */
export const BAR_TWEEN_MS = 600
export const SHIMMER_MS = 900
export const FLASH_MS = 2000
export const COUNTER_TWEEN_MS = 400
export const PROMPT_BLINK_MS = 10_000
export const MOTION_TICK_MS = 125

/** Raster colours (0x00RRGGBB; 0x01000000 is the terminal's default). */
export const COLOR_FILL = 0x4cc27a
export const COLOR_FILL_HEAD = 0x9af0b8
export const COLOR_AMBER = 0xe0a020
export const COLOR_AMBER_HEAD = 0xffd060
export const COLOR_SHIMMER = 0xffffff
export const COLOR_DEFAULT = 0x01000000
export const COLOR_TRACK_FG = 0x3a3a3a

/** How far a task counts by state (mirrored from scripts/lib/progress.mjs). */
export const TASK_PROGRESS: Record<TaskState, number> = {
  PENDING: 0, READY: 0.05, IN_PROGRESS: 0.35, REPORTED: 0.7, VERIFIED: 1, BLOCKED: 0, FAILED: 0,
}
