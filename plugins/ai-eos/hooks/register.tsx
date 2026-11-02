// AI-EOS live view: the hooks module Claude Code runs beside the command hooks in hooks.json.
// Shows, inside Claude Code, which agent is doing what and how far the workflow has come.
// Read-only: it never hooks tool.call, tool.check or agent.spawn and never decides a permission.
// Wiring: session.start loads the board and arms the timer; the classic events and turn.complete
// call refresh() (never awaited in the chain, never throwing); the timer advances the motion atom and
// refreshes about once per second; ui.render hooks live in hooks/live/{pane,band,cards}.tsx.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { registerBand } from './live/band'
import { placeCards, registerCards } from './live/cards'
import { PANE_ID, PANE_TITLE, USAGE_FILE } from './live/contract'
import type { Board, FeatureRow, InboxRow, WorkflowState } from './live/contract'
import { fmtEta } from './live/format'
import { applyEvents, attention, autopilotText, budgetText, decisionsText, mergeAgentStatus, overdueTasks, runningCount, withSlots } from './live/model'
import { tickMs, wantsTimer } from './live/motion'
import { registerPane } from './live/pane'
import { hasWorkspace, readAutopilot, readFeatures, readInboxState, readLiveConfig, readNewEvents, readProgressFromState } from './live/reader'
import {
  BOARD_SHAPE, INITIAL_BOARD, INITIAL_MOTION, INITIAL_PANE_CLOSED, INITIAL_USAGE, MOTION_SHAPE, PANE_SHAPE, USAGE_SHAPE, getConfig, setConfig,
} from './live/state'
import { addTurnUsage, attributeUsage, usageFileText } from './live/usage'

// The atoms this file reads, declared here because the validator's scan reads only this file (see state.ts).
const board = atom({ plugin: 'ai-eos', key: 'board' } as const, INITIAL_BOARD, { shape: BOARD_SHAPE })
const motion = atom({ plugin: 'ai-eos', key: 'motion' } as const, INITIAL_MOTION, { shape: MOTION_SHAPE })
const agentUsage = atom({ plugin: 'ai-eos', key: 'agentUsage' } as const, INITIAL_USAGE, { shape: USAGE_SHAPE })
const paneClosed = atom({ plugin: 'ai-eos', key: 'paneClosed' } as const, INITIAL_PANE_CLOSED as boolean, { shape: PANE_SHAPE })

const COMMAND = 'ai-eos-live'
const PROMPT_NOTIFY_MS = 10_000
const USAGE_WRITE_MS = 5_000
const REFRESH_MS = 1_000
const WORKSPACE_RECHECK_MS = 10_000
const FEATURES_MS = 5_000

type Dollar = EngineInterface

/** Module state the drawings never read (lost on a reload at no cost beyond one refresh). */
let timer: { cancel: () => void } | null = null
let timerMs = 0
let isWorking = false
let paneOpen = false
let refreshing = false
let refreshAgain = false
let lastRefreshAt = 0
let lastUsageWriteAt = 0
let lastUsageText = ''
let lastWorkspaceCheckAt = 0
let lastFeaturesAt = 0
let features: FeatureRow[] = []
let inboxKey = ''
let autopilot: boolean | null = null
let notifiedPromptSince: number | null = null
let lastNotifiedState: WorkflowState | null = null
const logged = new Set<string>()

function logOnce($: Dollar, key: string, text: string): void {
  if (logged.has(key)) return
  logged.add(key)
  try { $.ui.log(`ai-eos: ${text}`, { to: 'debug' }) } catch { /* nothing draws */ }
}

/** The status line pinned under the prompt (plan §1.2): state, slots, percent, ETA, overdue tasks, a waiting prompt. */
export function statusLine(b: Board, now = b.updated_at): string {
  const running = runningCount(b)
  const max = b.slots?.max ?? getConfig().max_parallel_agents
  const parts = [`AI-EOS ${b.state ?? 'NO STATE'}`, `${running}/${max} running`, `${Math.round(b.progress.percent)} %`]
  const eta = b.state === null ? null : fmtEta(b.progress, now)
  if (eta !== null && eta !== 'done') parts.push(eta)
  const overdue = overdueTasks(b, now, getConfig().overdue_factor).length
  if (overdue > 0) parts.push(`${overdue} overdue`)
  if (b.prompt) parts.push('1 prompt waiting')
  const decisions = decisionsText(b)
  if (decisions !== null) parts.push(decisions)
  const budget = budgetText(b)
  if (budget !== null) parts.push(budget)
  const pilot = autopilotText(b)
  if (pilot !== null) parts.push(pilot)
  return parts.join(' · ')
}

/** Raises the OS notifications of plan §1.3, each once per transition. */
async function notifyTransitions($: Dollar, previous: Board, next: Board, now: number): Promise<void> {
  if (!getConfig().notify) return
  const promptSince = next.prompt?.since ?? null
  if (promptSince === null) notifiedPromptSince = null
  else if (notifiedPromptSince !== promptSince && now - promptSince >= PROMPT_NOTIFY_MS) {
    notifiedPromptSince = promptSince
    await $.ui.notify(`Permission prompt waiting: ${next.prompt?.summary ?? 'see the prompt'}`, { title: 'AI-EOS' })
  }
  if (next.state !== previous.state && next.state !== lastNotifiedState) {
    if (next.state === 'BLOCKED') {
      lastNotifiedState = next.state
      await $.ui.notify(`Workflow BLOCKED: ${attention(next, now) ?? 'see /ai-eos:status'}`, { title: 'AI-EOS' })
    } else if (next.state === 'COMPLETED') {
      lastNotifiedState = next.state
      await $.ui.notify(`Workflow COMPLETED (${Math.round(next.progress.percent)} %)`, { title: 'AI-EOS' })
    }
  }
}

async function writeUsage($: Dollar, b: Board, now: number): Promise<void> {
  if (!b.has_workspace || now - lastUsageWriteAt < USAGE_WRITE_MS) return
  const record = await read($, agentUsage)
  const text = usageFileText(b, record)
  if (text === lastUsageText) return
  lastUsageText = text
  lastUsageWriteAt = now
  await $.fs.write(USAGE_FILE, text)
}

/** Arms, re-arms or cancels the single timer from what the board needs; idle means no timer. */
function armTimer($: Dollar, b: Board): void {
  const config = getConfig()
  const wanted = config.enabled && b.has_workspace && wantsTimer(b, config, isWorking)
  if (!wanted) {
    if (timer) {
      timer.cancel()
      timer = null
      timerMs = 0
      void update($, motion, m => (m.running ? { ...m, running: false } : m)).catch(() => undefined)
    }
    return
  }
  const ms = Math.max(50, tickMs(b, config, isWorking))
  if (timer && ms === timerMs) return
  timer?.cancel()
  timerMs = ms
  timer = $.clock.every(ms, () => { void tick($) })
}

async function tick($: Dollar): Promise<void> {
  try {
    const now = await $.clock.now()
    await update($, motion, m => ({ now, frame: m.frame + 1, running: true }))
    if (now - lastRefreshAt >= REFRESH_MS) await refresh($)
  } catch (error) {
    logOnce($, 'tick', `tick failed: ${String(error)}`)
  }
}

/** Tails the event log, merges the live agent list and the usage figures, redraws, notifies, places cards. */
async function refresh($: Dollar): Promise<void> {
  if (refreshing) { refreshAgain = true; return }
  refreshing = true
  try {
    const now = await $.clock.now()
    lastRefreshAt = now
    const previous = await read($, board)
    let b = previous

    if (!b.has_workspace && now - lastWorkspaceCheckAt >= WORKSPACE_RECHECK_MS) {
      lastWorkspaceCheckAt = now
      if (await hasWorkspace($)) b = { ...b, has_workspace: true }
    }
    if (!b.has_workspace) {
      if (previous !== b) await update($, board, () => b)
      armTimer($, b)
      return
    }

    const events = await readNewEvents($, b.last_event_seq)
    if (events.length > 0) b = applyEvents(b, events, now)
    if (b.last_event_seq === 0) {
      const progress = await readProgressFromState($)
      if (progress && (progress.percent !== b.progress.percent || progress.eta_ms !== (b.progress.eta_ms ?? null))) {
        b = { ...b, progress: { percent: progress.percent, phase: progress.phase, previous: b.progress.percent, changed_at: now, eta_ms: progress.eta_ms, eta_at: now } }
      }
    }

    try {
      const agents = await $.agent.list()
      b = mergeAgentStatus(b, agents.map(a => ({ id: a.id, type: a.type, description: a.description, status: a.status })), now)
    } catch (error) {
      logOnce($, 'agents', `agent list unavailable: ${String(error)}`)
    }
    b = withSlots(b, getConfig().max_parallel_agents)

    // The inbox is one small file: read on every refresh, so an answered or new decision shows at once.
    const inboxState = await readInboxState($, b.workflow_id)
    const inbox: InboxRow[] = inboxState.open
    const nextInboxKey = JSON.stringify(inbox)
    const inboxChanged = nextInboxKey !== inboxKey
    inboxKey = nextInboxKey

    // Other worktrees' workflows (plan Q2) and the autopilot policy (config + approvals + a hash): a few
    // small reads, so every FEATURES_MS rather than every refresh, or at once when the inbox changed.
    if (now - lastFeaturesAt >= FEATURES_MS || inboxChanged) {
      lastFeaturesAt = now
      features = await readFeatures($)
      autopilot = await readAutopilot($)
    }
    if (JSON.stringify(b.features ?? []) !== JSON.stringify(features)) b = { ...b, features }
    if (JSON.stringify(b.inbox ?? []) !== nextInboxKey) b = { ...b, inbox }
    if ((b.autopilot ?? null) !== autopilot) b = { ...b, autopilot }
    // The spending cap: a developer raise recorded in the inbox (scripts/lib/budget.mjs) wins over the config.
    const budgetUsd = inboxState.raised_usd ?? getConfig().budget_usd
    if (b.budget_usd !== budgetUsd) b = { ...b, budget_usd: budgetUsd }

    try {
      const usage = await $.session.usage()
      const record = await read($, agentUsage)
      b = attributeUsage(b, record, {
        costUsd: usage.cost?.usd ?? null,
        contextPercent: usage.context.percent ?? null,
        rateLimits: usage.rateLimits.map(r => ({
          name: r.kind, usedPercent: r.percentUsed, resetsAt: r.resetsAt ? Date.parse(r.resetsAt) || null : null,
        })),
      })
    } catch (error) {
      logOnce($, 'usage', `session usage unavailable: ${String(error)}`)
    }

    b = await placeCards($, b)
    b = { ...b, updated_at: now }
    await update($, board, () => b)
    $.ui.status(statusLine(b))
    await notifyTransitions($, previous, b, now)
    await writeUsage($, b, now)
    armTimer($, b)
  } catch (error) {
    logOnce($, 'refresh', `refresh failed: ${String(error)}`)
  } finally {
    refreshing = false
    if (refreshAgain) {
      refreshAgain = false
      void refresh($)
    }
  }
}

function safeRefresh($: Dollar): void {
  try {
    void refresh($)
  } catch (error) {
    logOnce($, 'refresh', `refresh failed: ${String(error)}`)
  }
}

async function openPane($: Dollar): Promise<boolean> {
  try {
    const result = await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    paneOpen = result.isPlaced
    return result.isPlaced
  } catch (error) {
    logOnce($, 'open', `pane not opened: ${String(error)}`)
    return false
  }
}

async function closePane($: Dollar): Promise<void> {
  paneOpen = false
  await update($, paneClosed, () => true)
  try { await $.ui.close({ id: PANE_ID }) } catch { /* already closed */ }
}

export const register: Register = (on) => {
  registerPane(on)
  registerBand(on)
  registerCards(on)

  on('session.start', async ($, e, next) => {
    try {
      setConfig(await readLiveConfig($))
    } catch (error) {
      logOnce($, 'config', `live config unreadable, defaults used: ${String(error)}`)
      setConfig(null)
    }
    if (!getConfig().enabled) return next(e)

    try {
      await $.command.register({ name: COMMAND, description: 'Open, close or toggle the AI-EOS live view pane' })
    } catch (error) {
      logOnce($, 'command', `command not registered: ${String(error)}`)
    }

    lastWorkspaceCheckAt = 0
    lastFeaturesAt = 0
    await refresh($)
    const b = await read($, board)
    const closed = await read($, paneClosed)
    if (b.has_workspace && getConfig().auto_open && !closed && e.surface !== null && e.isInteractive) {
      void openPane($)
    }
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const action = (e.args ?? '').trim().split(/\s+/)[0]?.toLowerCase() || 'toggle'
    const b = await read($, board)
    if (action === 'status') return { text: b.has_workspace ? statusLine(b) : 'No AI-EOS workspace here. Run /ai-eos:setup.' }
    if (action === 'close' || (action === 'toggle' && paneOpen)) {
      await closePane($)
      return { text: 'AI-EOS live view closed.' }
    }
    if (action === 'open' || action === 'toggle') {
      await update($, paneClosed, () => false)
      safeRefresh($)
      const placed = await openPane($)
      return { text: placed ? 'AI-EOS live view opened.' : 'AI-EOS live view could not be placed on this surface.' }
    }
    return { text: `Unknown argument "${action}". Use: /${COMMAND} open | close | toggle | status` }
  }).catch(() => ({ text: 'AI-EOS live view: the command failed; see the debug log.' }))

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE_ID) {
      paneOpen = false
      if (e.origin.kind === 'person') await update($, paneClosed, () => true).catch(() => false)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      isWorking = true
      // A typed /ai-eos:decide has just changed the inbox or the approvals: show it now.
      lastFeaturesAt = 0
      safeRefresh($)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) isWorking = false
    try {
      if (e.usage) {
        const usage = e.usage
        await update($, agentUsage, record => addTurnUsage(record, e.agentId ?? null, usage, usage.model))
      }
    } catch (error) {
      logOnce($, 'turn-usage', `usage not recorded: ${String(error)}`)
    }
    safeRefresh($)
    return next(e)
  })

  // Observers only: each refreshes without awaiting and passes the event on; a failure passes it on too.
  on('classic.PostToolUse', ($, e, next) => { safeRefresh($); return next(e) }).catch(($, e, next) => next(e))
  on('classic.SubagentStart', ($, e, next) => { safeRefresh($); return next(e) }).catch(($, e, next) => next(e))
  on('classic.SubagentStop', ($, e, next) => { safeRefresh($); return next(e) }).catch(($, e, next) => next(e))
  on('classic.Stop', ($, e, next) => { isWorking = false; safeRefresh($); return next(e) }).catch(($, e, next) => next(e))
  on('classic.Notification', ($, e, next) => { safeRefresh($); return next(e) }).catch(($, e, next) => next(e))

  on('session.end', ($, e, next) => {
    timer?.cancel()
    timer = null
    timerMs = 0
    return next(e)
  })
}
