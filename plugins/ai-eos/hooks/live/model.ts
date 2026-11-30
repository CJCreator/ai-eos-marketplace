// The board model: pure functions that fold events.jsonl into the Board the pane, band, cards and
// status line draw, merge the live subagent list into it, and derive the one-line hints
// (next command, attention line). No `$` here: everything is a function of (board, events, now).
import { CRITICAL_GLYPH, DEFAULT_MAX_PARALLEL_AGENTS, DEFAULT_OVERDUE_FACTOR, EMPTY_BOARD, EMPTY_USAGE, FLASH_MS } from './contract'
import type { Board, LogEvent, Milestone, RecoveryRow, TaskRow, TaskState, Usage, WorkflowState } from './contract'
import { fmtMinutes } from './format'

const WORKFLOW_STATES: ReadonlySet<string> = new Set<WorkflowState>([
  'DRAFT', 'ANALYZING', 'PLANNING', 'AWAITING_APPROVAL', 'READY', 'IN_PROGRESS',
  'INTEGRATING', 'VERIFYING', 'RECOVERING', 'BLOCKED', 'COMPLETED', 'FAILED',
])
const TASK_STATES: ReadonlySet<string> = new Set<TaskState>([
  'PENDING', 'READY', 'IN_PROGRESS', 'REPORTED', 'VERIFIED', 'BLOCKED', 'FAILED',
])
const COMPLEXITIES: ReadonlySet<string> = new Set(['XS', 'S', 'M', 'L', 'XL'])
const WRITE_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
/** Task states in which the row counts as part of the live wave. */
const ACTIVE_STATES: ReadonlySet<TaskState> = new Set<TaskState>(['READY', 'IN_PROGRESS', 'REPORTED'])
/** Task states whose subagent holds a slot (the engine's lock). */
const SLOT_STATES: ReadonlySet<TaskState> = new Set<TaskState>(['IN_PROGRESS'])
/** Subagent types that review in the background rather than implement a task. */
const REVIEWER_TYPE = /review/i

export type AgentSummary = { id: string; type: string; description: string; status: string }

/** A fresh, unshared copy of a board (one level deeper than a spread, so a fold never mutates its input). */
export function cloneBoard(board: Board): Board {
  return {
    ...board,
    wave: board.wave ? { ...board.wave } : null,
    tasks: board.tasks.map(cloneTask),
    prompt: board.prompt ? { ...board.prompt } : null,
    recoveries: board.recoveries.map((r) => ({ ...r })),
    checks: { ...board.checks },
    progress: { ...board.progress },
    usage: { workflow: { ...board.usage.workflow }, by_phase: mapValues(board.usage.by_phase, (u) => ({ ...u })) },
    rate_limits: board.rate_limits.map((r) => ({ ...r })),
    pending_cards: [...board.pending_cards],
    check_verdicts: { ...(board.check_verdicts ?? {}) },
    concurrent_checks: [...(board.concurrent_checks ?? [])],
    slots: { ...(board.slots ?? { running: 0, max: DEFAULT_MAX_PARALLEL_AGENTS }) },
    scheduling: board.scheduling ?? null,
    review: { security_events: 0, ...(board.review ?? { events: 0, reviewer: null, at: null }) },
    reviewers_running: board.reviewers_running ?? 0,
  }
}

function cloneTask(t: TaskRow): TaskRow {
  return { ...t, checks: t.checks.map((c) => ({ ...c })), usage: { ...t.usage } }
}

/** A board that knows it has a workspace and nothing else (the archive reset, the cold start). */
export function emptyBoard(hasWorkspace: boolean, now: number): Board {
  const b = cloneBoard(EMPTY_BOARD)
  b.has_workspace = hasWorkspace
  b.updated_at = now
  return b
}

/** A task row as first seen: the pane shows it even before the plan is known to the module. */
export function newTask(task_id: string, now: number): TaskRow {
  return {
    task_id, title: task_id, agent: 'unknown', model: null, state: 'PENDING', complexity: 'M', wave: null,
    agent_id: null, started_at: null, finished_at: null, tool_calls: 0, last_tool: null, last_tool_at: null,
    last_file: null, checks: [], usage: { ...EMPTY_USAGE }, critical: false, rank: null, reviewed: false, security_reviewed: false, estimate_ms: null, live: null, changed_at: now,
  }
}

/**
 * Fold `events` (in seq order) into a new Board. Times that mean "when it happened" (state_since,
 * started_at, finished_at, prompt.since, last_tool_at) come from the event's `ts`; times that drive
 * an animation (changed_at of a row or of the progress) are `now`, the tick the fold runs on, so the
 * flash and the bar tween start when the pane learns of the change, not when the file was written.
 */
export function applyEvents(board: Board, events: LogEvent[], now: number): Board {
  const b = cloneBoard(board)
  if (!events.length) return b
  for (const e of events) {
    applyOne(b, e, now)
    if (e.seq > b.last_event_seq) b.last_event_seq = e.seq
  }
  b.wave = wave(b)
  b.slots = { running: runningCount(b), max: b.slots?.max ?? DEFAULT_MAX_PARALLEL_AGENTS }
  b.updated_at = now
  return b
}

function applyOne(b: Board, e: LogEvent, now: number): void {
  const t = eventTime(e, now)
  switch (e.type) {
    case 'state': return onState(b, e, t, now)
    case 'task': return onTask(b, e, t, now)
    case 'dispatch': return onDispatch(b, e, t, now)
    case 'lock': return onLock(b, e, now)
    case 'report': return onReport(b, e, t, now)
    case 'check': return onCheck(b, e, now)
    case 'recovery': return onRecovery(b, e, t)
    case 'prompt': return onPrompt(b, e, t)
    case 'tool': return onTool(b, e, t, now)
    case 'progress': return onProgress(b, e, now)
    case 'archive': return onArchive(b, e, t, now)
    case 'usage': return onUsage(b, e)
    case 'review': return onReview(b, e, t)
    default: return
  }
}

function onState(b: Board, e: LogEvent, t: number, now: number): void {
  const to = str(e, 'to')
  if (!to || !WORKFLOW_STATES.has(to)) return
  const workflowId = str(e, 'workflow_id')
  if (workflowId) b.workflow_id = workflowId
  const from = b.state
  b.state = to as WorkflowState
  b.state_since = t
  if (to !== from) b.progress = { ...b.progress, phase: to }
  if (to === 'BLOCKED') {
    push(b, { id: `blocked:${e.seq}`, kind: 'blocked', at: now, text: `⏸ workflow BLOCKED${reasonOf(e)}`, detail: [`from ${from ?? '?'}`, ...recoveryLines(b)] })
  } else if (to === 'COMPLETED') {
    push(b, { id: `completed:${e.seq}`, kind: 'completed', at: now, text: `✔ workflow COMPLETED · ${b.tasks.filter((x) => x.state === 'VERIFIED').length} tasks verified · checks ${b.checks.pass}/${b.checks.total} PASS`, detail: [`elapsed ${b.state_since ? fmtDuration(t - (firstStart(b) ?? t)) : '?'}`] })
  }
}

function onTask(b: Board, e: LogEvent, t: number, now: number): void {
  const id = str(e, 'task_id')
  const to = str(e, 'to')
  if (!id || !to || !TASK_STATES.has(to)) return
  const row = ensureTask(b, id, now)
  const from = row.state
  row.state = to as TaskState
  if (to !== from) row.changed_at = now
  if (to === 'VERIFIED' || to === 'FAILED') row.finished_at = t
  if (to === 'VERIFIED') {
    const checks = row.checks.filter((c) => c.verdict).map((c) => `${c.check_id} ${c.verdict}`).join(' · ')
    push(b, { id: `verified:${e.seq}:${id}`, kind: 'verified', at: now, text: `✔ ${id} verified${row.started_at ? ` in ${fmtDuration(t - row.started_at)}` : ''}${checks ? ` · ${checks}` : ''}`, detail: [row.title, `${row.agent}${row.model ? ` (${row.model})` : ''} · ${row.tool_calls} tool calls`] })
  } else if (to === 'FAILED') {
    push(b, { id: `failed:${e.seq}:${id}`, kind: 'failed', at: now, text: `✖ ${id} FAILED${reasonOf(e)}`, detail: [row.title, `${row.agent}${row.model ? ` (${row.model})` : ''}`] })
  } else if (to === 'BLOCKED') {
    push(b, { id: `blocked:${e.seq}:${id}`, kind: 'blocked', at: now, text: `⏸ ${id} BLOCKED${reasonOf(e)}`, detail: [row.title] })
  }
}

function onDispatch(b: Board, e: LogEvent, t: number, now: number): void {
  const id = str(e, 'task_id')
  if (!id) return
  const row = ensureTask(b, id, now)
  const agent = str(e, 'agent') ?? str(e, 'subagent_type')?.replace(/^ai-eos:/, '')
  if (agent) row.agent = agent
  const model = str(e, 'model')
  row.model = model && model !== 'inherit' ? model : row.model
  const w = num(e, 'wave')
  if (w !== null) row.wave = w
  const complexity = str(e, 'complexity')
  if (complexity && COMPLEXITIES.has(complexity)) row.complexity = complexity as TaskRow['complexity']
  const rank = num(e, 'rank')
  row.rank = rank ?? row.rank ?? null
  if (typeof e.critical === 'boolean') row.critical = e.critical
  const scheduling = str(e, 'scheduling')
  if (scheduling === 'rolling' || scheduling === 'waves') b.scheduling = scheduling
  row.reviewed = false
  row.security_reviewed = false
  const estimate = num(e, 'estimate_ms')
  row.estimate_ms = estimate !== null && estimate > 0 ? estimate : null
  const title = titleOf(id, str(e, 'description') ?? str(e, 'title'))
  if (title) row.title = title
  const agentId = str(e, 'agent_id')
  row.agent_id = agentId ?? null
  row.started_at = t
  row.finished_at = null
  row.tool_calls = 0
  row.last_tool = null
  row.last_tool_at = null
  row.last_file = null
  row.live = null
  if (row.state !== 'IN_PROGRESS') { row.state = 'IN_PROGRESS'; row.changed_at = now }
  for (const cid of checkIdsOf(e)) if (!row.checks.some((c) => c.check_id === cid)) row.checks.push({ check_id: cid, verdict: b.check_verdicts?.[cid] ?? null })
  const total = num(e, 'waves') ?? num(e, 'wave_total')
  if (total !== null) b.wave = { current: w ?? b.wave?.current ?? 1, total }
  push(b, { id: `dispatch:${e.seq}:${id}`, kind: 'dispatch', at: now, text: `▶ ${w !== null ? `wave ${w} · ` : ''}${row.critical ? `${CRITICAL_GLYPH} ` : ''}${id} → ${row.agent}${row.model ? ` (${row.model})` : ''}`, detail: [row.title, row.checks.length ? `validation ${row.checks.map((c) => c.check_id).join(', ')}` : 'no validation ids known', ...(row.estimate_ms ? [`est ${fmtMinutes(row.estimate_ms)}`] : [])] })
}

function onLock(b: Board, e: LogEvent, now: number): void {
  const id = str(e, 'task_id')
  if (!id) return
  const row = ensureTask(b, id, now)
  const action = str(e, 'action')
  const agentId = str(e, 'agent_id')
  if (action === 'acquired') row.speculative = e.speculative === true
  else if (action === 'confirmed' || action === 'speculative') row.speculative = false
  if (action === 'bound' && agentId) row.agent_id = agentId
  else if (action === 'acquired' && agentId) row.agent_id = row.agent_id ?? agentId
  else if (action === 'released' || action === 'stale' || action === 'speculative') row.live = null
}

function onReport(b: Board, e: LogEvent, t: number, now: number): void {
  if (e.superseded === true) return
  const id = str(e, 'task_id')
  b.prompt = null
  if (!id) return
  const row = ensureTask(b, id, now)
  const agentId = str(e, 'agent_id')
  if (agentId && !row.agent_id) row.agent_id = agentId
  if (e.valid === false) return
  row.finished_at = t
  const transition = str(e, 'transition')
  const next: TaskState | null = transition && TASK_STATES.has(transition) ? (transition as TaskState) : row.state === 'IN_PROGRESS' ? 'REPORTED' : null
  if (next && next !== row.state) { row.state = next; row.changed_at = now }
}

function onCheck(b: Board, e: LogEvent, now: number): void {
  const cid = str(e, 'check_id')
  const verdict = str(e, 'verdict')
  if (!cid || !verdict) return
  const verdicts = (b.check_verdicts ??= {})
  verdicts[cid] = verdict
  const concurrent = verdict === 'FAIL' && isConcurrent(e)
  const others = (b.concurrent_checks ?? []).filter((c) => c !== cid)
  b.concurrent_checks = concurrent ? [...others, cid] : others
  const explicit = str(e, 'task_id')
  const rows = explicit
    ? [ensureTask(b, explicit, now)]
    : b.tasks.filter((r) => r.checks.some((c) => c.check_id === cid) || cid.includes(r.task_id))
  for (const row of rows) {
    const entry = row.checks.find((c) => c.check_id === cid)
    const next = concurrent ? { check_id: cid, verdict, concurrent: true } : { check_id: cid, verdict }
    if (entry) {
      entry.verdict = verdict
      if (concurrent) entry.concurrent = true
      else delete entry.concurrent
    } else row.checks.push(next)
  }
  b.checks = checkTotals(verdicts, b.concurrent_checks)
}

/** `concurrent: true` on the check event or inside its evidence: a FAIL taken while other tasks ran. */
function isConcurrent(e: LogEvent): boolean {
  if (e.concurrent === true) return true
  const evidence = e.evidence
  return !!evidence && typeof evidence === 'object' && (evidence as { concurrent?: unknown }).concurrent === true
}

/**
 * An incremental review marked these tasks reviewed (a later dispatch re-lists them). `kind` is
 * `code` (the default, also for events written before kinds existed) or `security`.
 */
function onReview(b: Board, e: LogEvent, t: number): void {
  const security = str(e, 'kind') === 'security'
  const ids = Array.isArray(e.task_ids) ? e.task_ids.filter((v): v is string => typeof v === 'string' && v !== '') : []
  const single = str(e, 'task_id')
  if (single) ids.push(single)
  for (const id of ids) {
    const row = b.tasks.find((r) => r.task_id === id)
    if (!row) continue
    if (security) row.security_reviewed = true
    else row.reviewed = true
  }
  const prev = b.review ?? { events: 0, reviewer: null, at: null }
  const securityEvents = (prev.security_events ?? 0) + (security ? 1 : 0)
  b.review = { events: prev.events + 1, reviewer: str(e, 'reviewer') ?? prev.reviewer, at: t, security_events: securityEvents }
}

function onRecovery(b: Board, e: LogEvent, _t: number): void {
  const id = str(e, 'id')
  if (!id) return
  const action = str(e, 'action') ?? 'note'
  let row = b.recoveries.find((r) => r.id === id)
  if (!row) {
    row = { id, check_id: str(e, 'check_id') ?? '', status: action, attempts: 0, max_attempts: 3 }
    b.recoveries.push(row)
  }
  const attempts = num(e, 'attempts')
  if (attempts !== null) row.attempts = attempts
  const max = num(e, 'max_attempts')
  if (max !== null) row.max_attempts = max
  const check = str(e, 'check_id')
  if (check) row.check_id = check
  if (action !== 'note') row.status = action
  if (action === 'attempt' && attempts === null) row.attempts += 1
  if (action === 'opened' || action === 'reopened' || action === 'blocked') {
    const text = action === 'blocked'
      ? `⏸ ${id} blocked after ${row.attempts}/${row.max_attempts} attempts${row.check_id ? ` · ${row.check_id}` : ''}`
      : `✖ ${row.check_id || 'check'} FAIL → ${id} ${action} · correction attempt ${Math.max(1, row.attempts)} of ${row.max_attempts}`
    push(b, { id: `recovery:${e.seq}:${id}`, kind: 'recovery', at: _t, text, detail: [reasonOf(e).replace(/^ · /, '') || 'see checks.md'] })
  }
}

function onPrompt(b: Board, e: LogEvent, t: number): void {
  const summary = str(e, 'summary') ?? ''
  const tool = str(e, 'tool')
  b.prompt = { tool, summary, agent_type: str(e, 'agent_type'), since: t }
  push(b, { id: `prompt:${e.seq}`, kind: 'prompt', at: t, text: `⚑ prompt waiting${tool ? ` · ${tool}` : ''}${summary ? `: ${summary}` : ''}`, detail: ['answer in the prompt below', str(e, 'agent_type') ? `asked by ${str(e, 'agent_type')}` : 'asked by the main loop'] })
}

function onTool(b: Board, e: LogEvent, t: number, now: number): void {
  b.prompt = null
  const tool = str(e, 'tool') ?? 'tool'
  const summary = str(e, 'summary') ?? tool
  const id = str(e, 'task_id')
  const agentId = str(e, 'agent_id')
  const row = id ? ensureTask(b, id, now) : agentId ? b.tasks.find((r) => r.agent_id === agentId) : undefined
  if (!row) return
  if (agentId && !row.agent_id) row.agent_id = agentId
  row.tool_calls += 1
  row.last_tool = summary
  row.last_tool_at = t
  if (WRITE_TOOLS.has(tool)) {
    const path = summary.startsWith(`${tool} `) ? summary.slice(tool.length + 1) : str(e, 'path') ?? summary
    row.last_file = path.trim() || row.last_file
  }
}

function onProgress(b: Board, e: LogEvent, now: number): void {
  const percent = num(e, 'percent')
  if (percent === null) return
  const next = Math.max(0, Math.min(100, percent))
  // `eta_ms` (remaining simulated run time) is kept from the last event that carried the field.
  const hasEta = Object.prototype.hasOwnProperty.call(e, 'eta_ms')
  const eta = hasEta ? etaOf(e.eta_ms) : b.progress.eta_ms ?? null
  const etaAt = hasEta ? now : b.progress.eta_at ?? 0
  b.progress = { percent: next, phase: str(e, 'phase') ?? b.progress.phase, previous: b.progress.percent, changed_at: now, eta_ms: eta, eta_at: etaAt }
}

function onArchive(b: Board, e: LogEvent, t: number, now: number): void {
  const finalState = str(e, 'final_state') ?? b.state ?? '?'
  const workflowId = str(e, 'workflow_id') ?? b.workflow_id ?? '?'
  const fresh = emptyBoard(true, now)
  fresh.pending_cards = [...b.pending_cards, { id: `archive:${e.seq}`, kind: 'archive', at: t, text: `▣ ${workflowId} archived · ${finalState}`, detail: [str(e, 'archive_dir') ?? ''] }]
  fresh.last_event_seq = b.last_event_seq
  Object.assign(b, fresh)
}

function onUsage(b: Board, e: LogEvent): void {
  const scope = str(e, 'scope')
  const delta = usageOf(e)
  if (scope === 'workflow') b.usage.workflow = addUsage(b.usage.workflow, delta)
  else if (scope === 'phase') {
    const phase = str(e, 'id') ?? b.state ?? 'none'
    b.usage.by_phase[phase] = addUsage(b.usage.by_phase[phase] ?? EMPTY_USAGE, delta)
  } else if (scope === 'task') {
    const id = str(e, 'id')
    const row = id ? b.tasks.find((r) => r.task_id === id) : undefined
    if (row) row.usage = addUsage(row.usage, delta)
  }
}

/** Set TaskRow.live from `$.agent.list()`: by agent_id, else by the dispatch description `${task_id}: ${title}`. */
export function mergeAgentStatus(board: Board, agents: AgentSummary[], now: number): Board {
  const b = cloneBoard(board)
  const byId = new Map(agents.map((a) => [a.id, a]))
  const bound = new Set<string>()
  for (const row of b.tasks) {
    let agent = row.agent_id ? byId.get(row.agent_id) : undefined
    if (!agent) {
      agent = agents.find((a) => a.description === row.task_id || a.description.startsWith(`${row.task_id}:`) || a.description.startsWith(`${row.task_id} `))
      if (agent && !row.agent_id) row.agent_id = agent.id
    }
    if (agent) bound.add(agent.id)
    const live = agent ? (agent.status as TaskRow['live']) : row.live
    if (live !== row.live) {
      row.live = live
      if (live === 'running' && row.state !== 'IN_PROGRESS' && row.state !== 'REPORTED') { row.state = 'IN_PROGRESS'; row.changed_at = now }
    }
  }
  b.reviewers_running = agents.filter((a) => !bound.has(a.id) && REVIEWER_TYPE.test(a.type) && (a.status === 'running' || a.status === 'pending')).length
  b.slots = { running: runningCount(b), max: b.slots?.max ?? DEFAULT_MAX_PARALLEL_AGENTS }
  b.updated_at = now
  return b
}

/** Tasks holding a slot: dispatched and not yet reported (their subagent has not ended in failure). */
export function runningCount(board: Board): number {
  return board.tasks.filter((t) => SLOT_STATES.has(t.state) && t.live !== 'failed' && t.live !== 'killed').length
}

/** The board with `slots` set from its running tasks over `max` (max_parallel_agents of the config). */
export function withSlots(board: Board, max: number): Board {
  const slots = { running: runningCount(board), max: max >= 1 ? max : DEFAULT_MAX_PARALLEL_AGENTS }
  const prev = board.slots
  if (prev && prev.running === slots.running && prev.max === slots.max) return board
  return { ...board, slots }
}

/** The lowest and highest wave among running/reported tasks, or null when none has a wave. */
export function waveSpan(board: Board): { from: number; to: number } | null {
  const waves = board.tasks.filter((t) => t.wave !== null && (t.state === 'IN_PROGRESS' || t.state === 'REPORTED')).map((t) => t.wave as number)
  if (!waves.length) return null
  return { from: Math.min(...waves), to: Math.max(...waves) }
}

/** "wave 2–3" while a rolling schedule overlaps waves, else null (waves mode never overlaps). */
export function waveSpanText(board: Board): string | null {
  if (board.scheduling === 'waves') return null
  const span = waveSpan(board)
  return span && span.to > span.from ? `wave ${span.from}–${span.to}` : null
}

/** Tasks marked (code) reviewed, verified tasks still awaiting a code review, and security-reviewed tasks. */
export function reviewCounts(board: Board): { reviewed: number; pending: number; security: number } {
  let reviewed = 0
  let pending = 0
  let security = 0
  for (const t of board.tasks) {
    if (t.reviewed) reviewed += 1
    else if (t.state === 'VERIFIED') pending += 1
    if (t.security_reviewed) security += 1
  }
  return { reviewed, pending, security }
}

/** ms a task has run since its latest dispatch (until it finished), or null before any dispatch. */
export function taskElapsedMs(t: TaskRow, now: number): number | null {
  if (t.started_at === null) return null
  return Math.max(0, (t.finished_at ?? now) - t.started_at)
}

/**
 * A running task (IN_PROGRESS, its subagent not ended) whose time since dispatch exceeds `factor` ×
 * its estimate. Without an estimate (an engine before estimates) nothing is overdue.
 */
export function isOverdue(t: TaskRow, now: number, factor = DEFAULT_OVERDUE_FACTOR): boolean {
  if (t.state !== 'IN_PROGRESS' || t.live === 'completed' || t.live === 'failed' || t.live === 'killed') return false
  const estimate = t.estimate_ms
  if (typeof estimate !== 'number' || !(estimate > 0) || t.started_at === null) return false
  return now - t.started_at > (factor > 0 ? factor : DEFAULT_OVERDUE_FACTOR) * estimate
}

/** The overdue tasks of the board at `now`. */
export function overdueTasks(board: Board, now: number, factor = DEFAULT_OVERDUE_FACTOR): TaskRow[] {
  return board.tasks.filter((t) => isOverdue(t, now, factor))
}

/** Current and total wave from the rows' dispatch waves and states. */
export function wave(board: Board): { current: number; total: number } | null {
  const waves = board.tasks.map((t) => t.wave).filter((w): w is number => w !== null)
  if (!waves.length) return board.wave
  const total = Math.max(board.wave?.total ?? 0, ...waves)
  const active = board.tasks.filter((t) => t.wave !== null && ACTIVE_STATES.has(t.state)).map((t) => t.wave as number)
  const current = active.length ? Math.min(...active) : Math.max(...waves)
  return { current, total }
}

/** The one command to type for the board's state. */
/** Open inbox decisions on the board (0 when the board carries none). */
export function openDecisions(board: Board): number {
  return board.inbox?.length ?? 0
}

/** Open decisions in the other features' checkouts (worktrees, or the main checkout seen from one). */
export function otherDecisions(board: Board): { name: string; count: number }[] {
  return (board.features ?? []).filter(f => (f.decisions ?? 0) > 0).map(f => ({ name: f.name, count: f.decisions ?? 0 }))
}

/**
 * `🛎 2 decisions` while this checkout's inbox items are open; with other features' decisions waiting, every
 * feature's count: `🛎 3 (2 in auth)`. null when nothing waits anywhere.
 */
export function decisionsText(board: Board): string | null {
  const n = openDecisions(board)
  const others = otherDecisions(board)
  if (others.length === 0) return n > 0 ? `🛎 ${n} decision${n === 1 ? '' : 's'}` : null
  const total = n + others.reduce((s, o) => s + o.count, 0)
  return `🛎 ${total} (${others.map(o => `${o.count} in ${o.name}`).join(', ')})`
}

/** Share of the budget spent (0..), or null without a budget. */
export function budgetShare(board: Board): number | null {
  return board.budget_usd !== null && board.budget_usd > 0 ? board.usage.workflow.cost_usd / board.budget_usd : null
}

const money = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(1))

/** `$ 8.1 / 10` once 80 % of the budget is spent, else null. */
export function budgetText(board: Board): string | null {
  const share = budgetShare(board)
  if (share === null || share < 0.8 || board.budget_usd === null) return null
  return `$ ${board.usage.workflow.cost_usd.toFixed(1)} / ${money(board.budget_usd)}`
}

/** `autopilot ✓` (policy valid), `autopilot ✗` (approval needed), or null without a policy. */
export function autopilotText(board: Board): string | null {
  if (board.autopilot === true) return 'autopilot ✓'
  if (board.autopilot === false) return 'autopilot ✗'
  return null
}

/** How to answer one item: `/ai-eos:decide D-001 <option>`. */
export function decideCommand(id: string, option = '<option>'): string {
  return `/ai-eos:decide ${id} ${option}`
}

/** The next command to type, in the 1.8.0 surface (setup, go, decide, status, release). */
export function nextCommand(board: Board): string {
  if (!board.has_workspace) return '/ai-eos:setup'
  if (board.prompt) return 'answer the prompt'
  const first = board.inbox?.[0]
  if (first) return decideCommand(first.id)
  switch (board.state) {
    case 'AWAITING_APPROVAL': return '/ai-eos:decide approve plan'
    case 'BLOCKED': {
      const rec = board.recoveries.find((r) => r.status === 'blocked') ?? board.recoveries.find((r) => r.status !== 'resolved')
      return rec ? `/ai-eos:decide reopen ${rec.id} <reason>` : '/ai-eos:decide unblock <STATE> <reason>'
    }
    case 'COMPLETED': return '/ai-eos:go <request>'
    case 'FAILED': return '/ai-eos:status'
    default: return '/ai-eos:go'
  }
}

/** The footer line that needs the person, or null when nothing does. */
export function attention(board: Board, now: number): string | null {
  const parts: string[] = []
  if (board.prompt) {
    const s = Math.max(0, Math.floor((now - board.prompt.since) / 1000))
    parts.push(`⚠ 1 permission prompt waiting ${s} s${board.prompt.tool ? ` (${board.prompt.tool}${board.prompt.summary ? `: ${board.prompt.summary}` : ''})` : ''}`)
  }
  if (board.state === 'BLOCKED') parts.push('⏸ BLOCKED · the workflow needs you')
  for (const r of board.recoveries) {
    if (r.status === 'resolved') continue
    parts.push(`${r.id} attempt ${r.attempts}/${r.max_attempts}${r.status === 'blocked' ? ' blocked' : ''}`)
  }
  if (board.context_percent !== null && board.context_percent >= 85) parts.push(`ctx ${Math.round(board.context_percent)} % · /compact`)
  if (board.budget_usd !== null && board.budget_usd > 0 && board.usage.workflow.cost_usd >= board.budget_usd * 0.8) {
    parts.push(`cost ${Math.round((board.usage.workflow.cost_usd / board.budget_usd) * 100)} % of budget`)
  }
  return parts.length ? parts.join('   ') : null
}

/** Counts by state, for the "3 verified · 2 running · 1 ready · 0 failed" line. */
export function taskCounts(board: Board): Record<TaskState, number> {
  const out: Record<TaskState, number> = { PENDING: 0, READY: 0, IN_PROGRESS: 0, REPORTED: 0, VERIFIED: 0, BLOCKED: 0, FAILED: 0 }
  for (const t of board.tasks) out[t.state] += 1
  return out
}

/** ms since the workflow state was entered (0 when unknown). */
export function elapsedMs(board: Board, now: number): number {
  return board.state_since ? Math.max(0, now - board.state_since) : 0
}

/** Whether any task's subagent is running or was dispatched and not heard from. */
export function anyRunning(board: Board): boolean {
  return board.tasks.some((t) => t.live === 'running' || t.live === 'pending' || (t.live === null && t.state === 'IN_PROGRESS'))
}

/** Rows that still flash (changed within FLASH_MS). */
export function flashing(board: Board, now: number): TaskRow[] {
  return board.tasks.filter((t) => now - t.changed_at < FLASH_MS)
}

export function addUsage(a: Usage, d: Partial<Usage>): Usage {
  return {
    input_tokens: a.input_tokens + (d.input_tokens ?? 0),
    output_tokens: a.output_tokens + (d.output_tokens ?? 0),
    cache_read_input_tokens: a.cache_read_input_tokens + (d.cache_read_input_tokens ?? 0),
    cache_creation_input_tokens: a.cache_creation_input_tokens + (d.cache_creation_input_tokens ?? 0),
    cost_usd: a.cost_usd + (d.cost_usd ?? 0),
    turns: a.turns + (d.turns ?? 0),
  }
}

// ---- helpers --------------------------------------------------------------------------------

function ensureTask(b: Board, id: string, now: number): TaskRow {
  let row = b.tasks.find((t) => t.task_id === id)
  if (!row) {
    row = newTask(id, now)
    b.tasks.push(row)
  }
  return row
}

function push(b: Board, m: Milestone): void {
  if (!b.pending_cards.some((c) => c.id === m.id)) b.pending_cards.push(m)
}

function checkTotals(verdicts: Record<string, string>, concurrentIds: string[] = []): Board['checks'] {
  const concurrentSet = new Set(concurrentIds)
  let concurrent = 0
  let pass = 0
  let fail = 0
  let total = 0
  for (const v of Object.values(verdicts)) {
    total += 1
    if (v === 'PASS') pass += 1
    else if (v === 'FAIL') fail += 1
  }
  for (const id of concurrentSet) if (verdicts[id] === 'FAIL') concurrent += 1
  return { pass, fail, total, concurrent }
}

function checkIdsOf(e: LogEvent): string[] {
  const raw = e.validation ?? e.check_ids ?? e.checks
  if (!Array.isArray(raw)) return []
  return raw.map((v) => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { check_id?: unknown }).check_id === 'string' ? (v as { check_id: string }).check_id : null)).filter((v): v is string => !!v)
}

/** "TASK: BE-002: Add endpoint" → "Add endpoint"; "BE-002: Add endpoint" → "Add endpoint". */
export function titleOf(taskId: string, description: string | null): string | null {
  if (!description) return null
  let d = description.trim()
  if (d.startsWith('TASK: ')) d = d.slice(6).trim()
  if (d.startsWith(`${taskId}:`)) d = d.slice(taskId.length + 1).trim()
  else if (d.startsWith(`${taskId} `)) d = d.slice(taskId.length + 1).trim()
  return d || null
}

function recoveryLines(b: Board): string[] {
  return b.recoveries.filter((r) => r.status !== 'resolved').map((r) => `${r.id} ${r.status} · attempt ${r.attempts}/${r.max_attempts}`)
}

function firstStart(b: Board): number | null {
  const starts = b.tasks.map((t) => t.started_at).filter((s): s is number => s !== null)
  return starts.length ? Math.min(...starts) : null
}

function reasonOf(e: LogEvent): string {
  const r = str(e, 'reason')
  return r ? ` · ${r}` : ''
}

function usageOf(e: LogEvent): Partial<Usage> {
  return {
    input_tokens: num(e, 'input_tokens') ?? 0,
    output_tokens: num(e, 'output_tokens') ?? 0,
    cache_read_input_tokens: num(e, 'cache_read_input_tokens') ?? 0,
    cache_creation_input_tokens: num(e, 'cache_creation_input_tokens') ?? 0,
    cost_usd: num(e, 'cost_usd') ?? 0,
    turns: num(e, 'turns') ?? 1,
  }
}

function eventTime(e: LogEvent, now: number): number {
  const t = typeof e.ts === 'string' ? Date.parse(e.ts) : NaN
  return Number.isFinite(t) ? t : now
}

/** `eta_ms` of an event or state file: a non-negative number, else null (unknown). */
export function etaOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function str(e: LogEvent, key: string): string | null {
  const v = e[key]
  return typeof v === 'string' && v !== '' ? v : null
}

function num(e: LogEvent, key: string): number | null {
  const v = e[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function mapValues<T, U>(obj: Record<string, T>, f: (v: T) => U): Record<string, U> {
  const out: Record<string, U> = {}
  for (const [k, v] of Object.entries(obj)) out[k] = f(v)
  return out
}

function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
