// The AI-EOS pane (plan §1.1): header with the completion bar, one row per task, footer with the
// attention line and the next command, buttons that run the read-only status skill. With an agent
// transcript in view (e.props.view.agentId) it draws that agent's card alone, expanded.
// Every frame is a pure function of (board, motion.now): the test kit renders any frame.
import { atom, read } from 'claude-code'
import type { EngineInterface, On, RenderElement, RenderInput } from 'claude-code'

import {
  CONCURRENT_FAIL_GLYPH, CRITICAL_GLYPH, DEFAULT_OVERDUE_FACTOR, OVERDUE_GLYPH, PANE_ID, REVIEWED_GLYPH, SECURITY_REVIEWED_GLYPH, SPECULATIVE_GLYPH, STATE_GLYPH,
} from './contract'
import type { Board, InboxRow, LiveConfig, TaskRow, TaskState } from './contract'
import { fmtCost, fmtElapsed, fmtMinutes, fmtTokens, truncate } from './format'
import { attention, decideCommand, decisionsText, isOverdue, nextCommand, overdueTasks, reviewCounts, runningCount, taskElapsedMs, waveSpan, waveSpanText } from './model'
import { barCells, barText, flash, pulse, spinner } from './motion'
import { BOARD_SHAPE, INITIAL_BOARD, INITIAL_MOTION, MOTION_SHAPE, getConfig } from './state'

// The atoms this file reads, declared here because the validator's scan reads only this file (see state.ts).
const board = atom({ plugin: 'ai-eos', key: 'board' } as const, INITIAL_BOARD, { shape: BOARD_SHAPE })
const motion = atom({ plugin: 'ai-eos', key: 'motion' } as const, INITIAL_MOTION, { shape: MOTION_SHAPE })

export const NO_WORKSPACE_TEXT = 'No AI-EOS workspace here. Run /ai-eos:setup.'
export const PROMPT_BLINK_MS = 10_000
export const PANE_BAR_WIDTH = 12

/** The states the pane lists, in the order it lists them. */
const ROW_STATES: TaskState[] = ['IN_PROGRESS', 'REPORTED', 'BLOCKED', 'FAILED', 'READY', 'VERIFIED']

/** Rows by state, then critical path first, then scheduling rank, then id. */
export function paneRows(b: Board): TaskRow[] {
  const order = new Map(ROW_STATES.map((state, index) => [state, index] as const))
  return b.tasks
    .filter(t => order.has(t.state))
    .sort((a, z) =>
      (order.get(a.state) ?? 99) - (order.get(z.state) ?? 99)
      || Number(z.critical === true) - Number(a.critical === true)
      || (a.rank ?? Number.MAX_SAFE_INTEGER) - (z.rank ?? Number.MAX_SAFE_INTEGER)
      || a.task_id.localeCompare(z.task_id))
}

type CheckEntry = TaskRow['checks'][number]

/** "CHK-UNIT PASS", "CHK-UNIT ✖ FAIL", or "CHK-UNIT ✖~ re-run" for a FAIL taken while other tasks ran. */
export function checkLabel(c: CheckEntry): string {
  if (c.verdict === 'FAIL' && c.concurrent) return `${c.check_id} ${CONCURRENT_FAIL_GLYPH} re-run`
  if (c.verdict === 'FAIL') return `${c.check_id} ✖ FAIL`
  return `${c.check_id} ${c.verdict ?? 'pending'}`
}

export function countByState(b: Board): Record<TaskState, number> {
  const out: Record<TaskState, number> = { PENDING: 0, READY: 0, IN_PROGRESS: 0, REPORTED: 0, VERIFIED: 0, BLOCKED: 0, FAILED: 0 }
  for (const t of b.tasks) out[t.state] += 1
  return out
}

export function taskTokens(t: TaskRow): number {
  return t.usage.input_tokens + t.usage.output_tokens + t.usage.cache_read_input_tokens + t.usage.cache_creation_input_tokens
}

function isRunning(t: TaskRow): boolean {
  return t.state === 'IN_PROGRESS' && t.live !== 'completed' && t.live !== 'failed' && t.live !== 'killed'
}

/** The glyph of a row: pulses between ● and ◉ while the agent runs (motion on), flashes after a change. */
export function rowGlyph(t: TaskRow, now: number, config: LiveConfig): string {
  if (isRunning(t) && config.motion === 'full' && pulse(now, 1000)) return '◉'
  return STATE_GLYPH[t.state]
}

function rowElapsed(t: TaskRow, now: number): string {
  if (t.state === 'READY' || t.state === 'PENDING') return 'ready'
  if (t.started_at === null) return '--:--'
  const end = t.finished_at ?? now
  return fmtElapsed(Math.max(0, end - t.started_at))
}

/** The row: glyph, ◆ mark, id, agent, model, elapsed, ⌛ (two columns) while overdue, title. */
export function rowText(t: TaskRow, now: number, config: LiveConfig): string {
  const model = t.model ?? '-'
  const mark = t.critical ? CRITICAL_GLYPH : ' '
  const overdue = isOverdue(t, now, config.overdue_factor) ? OVERDUE_GLYPH : '  '
  return `${rowGlyph(t, now, config)} ${mark}${t.task_id.padEnd(7)} ${t.agent.padEnd(18)} ${model.padEnd(7)} ${rowElapsed(t, now).padStart(5)} ${overdue} ${t.speculative ? `${SPECULATIVE_GLYPH} ` : ''}${t.title}`
}

/** "est 20m · 41m elapsed" (with "⌛ overdue" past the limit) for a dispatched task that carries an estimate. */
export function estimateText(t: TaskRow, now: number, overdueFactor = DEFAULT_OVERDUE_FACTOR): string | null {
  const elapsed = taskElapsedMs(t, now)
  if (typeof t.estimate_ms !== 'number' || !(t.estimate_ms > 0) || elapsed === null) return null
  const text = `est ${fmtMinutes(t.estimate_ms)} · ${fmtMinutes(elapsed)} ${t.finished_at === null ? 'elapsed' : 'taken'}`
  return isOverdue(t, now, overdueFactor) ? `${OVERDUE_GLYPH} overdue · ${text}` : text
}

/** The review marks of a task: "☑ reviewed", "⛨ security", both, or none. */
export function reviewMarks(t: TaskRow): string[] {
  const out: string[] = []
  if (t.reviewed) out.push(`${REVIEWED_GLYPH} reviewed`)
  if (t.security_reviewed) out.push(`${SECURITY_REVIEWED_GLYPH} security`)
  return out
}

export function rowDetail(t: TaskRow, now = t.changed_at, overdueFactor = DEFAULT_OVERDUE_FACTOR): string {
  const parts: string[] = []
  if (typeof t.rank === 'number') parts.push(`#${t.rank}${t.critical ? ' critical' : ''}`)
  else if (t.critical) parts.push('critical')
  if (t.state === 'VERIFIED') {
    parts.push(t.reviewed ? `verified ${REVIEWED_GLYPH} reviewed` : 'verified')
    if (t.security_reviewed) parts.push(`${SECURITY_REVIEWED_GLYPH} security`)
    for (const c of t.checks) if (c.verdict) parts.push(checkLabel(c))
  } else {
    const estimate = estimateText(t, now, overdueFactor)
    if (estimate !== null) parts.push(estimate)
    parts.push(...reviewMarks(t))
    for (const c of t.checks) if (c.verdict === 'FAIL') parts.push(checkLabel(c))
    if (t.last_file) parts.push(`editing ${t.last_file}`)
    parts.push(`${t.tool_calls} tool call${t.tool_calls === 1 ? '' : 's'}`)
    if (t.last_tool) parts.push(`last: ${t.last_tool}`)
  }
  parts.push(`${fmtTokens(taskTokens(t))} tok · ${fmtCost(t.usage.cost_usd)}`)
  return `         └ ${parts.join(' · ')}`
}

export function headerText(b: Board, now: number, frame: number, overdueFactor = DEFAULT_OVERDUE_FACTOR): string {
  const anyRunning = b.tasks.some(isRunning)
  const lead = b.prompt ? '◉' : anyRunning ? spinner(frame) : b.state === 'COMPLETED' ? '✔' : '·'
  const span = waveSpanText(b) !== null ? waveSpan(b) : null
  const wave = span ? ` · wave ${span.from}–${span.to} of ${b.wave?.total ?? span.to}` : b.wave ? ` · wave ${b.wave.current} of ${b.wave.total}` : ''
  const slots = b.slots && (b.tasks.length > 0) ? ` · ▶ ${runningCount(b)}/${b.slots.max} slots` : ''
  const elapsed = b.state_since === null ? '' : ` · ${fmtElapsed(Math.max(0, now - b.state_since))}`
  const overdue = overdueTasks(b, now, overdueFactor).length
  return `${lead} AI-EOS · ${b.state ?? 'NO STATE'}${slots}${wave}${elapsed}${overdue > 0 ? ` · ${OVERDUE_GLYPH} ${overdue} overdue` : ''}`
}

export function countersText(b: Board): string {
  const n = countByState(b)
  const tasks = `Tasks  ${n.VERIFIED} verified · ${n.IN_PROGRESS} running · ${n.READY} ready · ${n.FAILED} failed`
  const rerun = b.checks.concurrent ?? 0
  const checks = `checks ${b.checks.pass}/${b.checks.total} PASS${rerun > 0 ? ` · ${rerun} ${CONCURRENT_FAIL_GLYPH} re-run` : ''}`
  const tokens = b.usage.workflow
  const total = tokens.input_tokens + tokens.output_tokens + tokens.cache_read_input_tokens + tokens.cache_creation_input_tokens
  const ctx = b.context_percent === null ? '' : ` · ctx ${Math.round(b.context_percent)} %`
  return `${tasks}   ${checks}   ${fmtTokens(total)} tok · ${fmtCost(tokens.cost_usd)}${ctx}`
}

/** "review  3 ☑ reviewed · 2 awaiting · 1 ⛨ security · last by code-reviewer · 1 reviewer running", or null before any review. */
export function reviewText(b: Board): string | null {
  const events = b.review?.events ?? 0
  const running = b.reviewers_running ?? 0
  if (events === 0 && running === 0) return null
  const { reviewed, pending, security } = reviewCounts(b)
  const parts = [`review  ${reviewed} ${REVIEWED_GLYPH} reviewed`, `${pending} awaiting`]
  if (security > 0 || (b.review?.security_events ?? 0) > 0) parts.push(`${security} ${SECURITY_REVIEWED_GLYPH} security`)
  if (b.review?.reviewer) parts.push(`last by ${b.review.reviewer}`)
  if (running > 0) parts.push(`${running} reviewer${running === 1 ? '' : 's'} running`)
  return parts.join(' · ')
}

/** The pane's rows for one open decision: what it is, then the recommended option and how to answer it. */
export function inboxLines(item: InboxRow): [string, string] {
  const head = `🛎 ${item.id}  ${item.kind}${item.summary ? ` · ${item.summary}` : ''}`
  const options = item.options.length ? ` (${item.options.join(' | ')})` : ''
  const rec = item.recommended ? `recommended: ${item.recommended} · ` : ''
  return [head, `   ${rec}answer with ${decideCommand(item.id)}${options}`]
}

/** How many decisions the pane lists before counting the rest. */
export const INBOX_ROWS = 3

export function budgetNote(b: Board): string | null {
  if (b.budget_usd === null || b.budget_usd <= 0) return null
  const share = b.usage.workflow.cost_usd / b.budget_usd
  if (share < 0.8) return null
  return `budget ${Math.round(share * 100)} % used (${fmtCost(b.usage.workflow.cost_usd)} of ${fmtCost(b.budget_usd)})`
}

export function registerPane(on: On): void {
  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const config = getConfig()
    const b = await read($, board)
    const m = await read($, motion)
    const now = m.now || b.updated_at
    const width = Math.max(20, e.props.bodyColumns)
    const line = (text: string): string => truncate(text, width)

    if (!b.has_workspace) {
      return (
        <Box flexDirection="column">
          <Text dimColor wrap="truncate-end">{NO_WORKSPACE_TEXT}</Text>
        </Box>
      )
    }

    const agentId = e.props.view.agentId
    if (agentId !== undefined) return agentCard($, e, b, now, config, agentId)

    const runStatus = (): void => { void $.command.run({ command: 'ai-eos:status' }).catch(() => undefined) }
    const runTiming = (): void => { void $.command.run({ command: 'ai-eos:status', args: '--timing' }).catch(() => undefined) }
    const runPrompts = (): void => { void $.command.run({ command: 'ai-eos:status', args: '--trace' }).catch(() => undefined) }

    // The completion bar: a Raster on the terminal under full motion, Text blocks elsewhere.
    const overBudget = b.budget_usd !== null && b.budget_usd > 0 && b.usage.workflow.cost_usd / b.budget_usd >= 0.8
    const barOptions = { motion: config.motion, now, changedAt: b.progress.changed_at, previous: b.progress.previous, overBudget, style: 'block' as const, key: 'ai-eos-bar' }
    const percentLabel = `${Math.round(b.progress.percent)} %`
    let bar: RenderElement
    if (e.surface === 'terminal' && config.motion === 'full' && e.viewport) {
      const { Raster } = $.ui.resolve(e)
      bar = <Raster {...barCells(b.progress.percent, PANE_BAR_WIDTH, barOptions)} />
    } else {
      bar = <Text>{barText(b.progress.percent, PANE_BAR_WIDTH, barOptions)}</Text>
    }

    // Rows: as many as the body shows, running ones first; the rest counted.
    const rows = paneRows(b)
    const bodyRows = e.props.scroll?.bodyRows ?? e.viewport?.rows ?? 24
    const inbox = b.inbox ?? []
    const inboxShown = inbox.slice(0, INBOX_ROWS)
    const inboxHidden = inbox.length - inboxShown.length
    const inboxRows = inbox.length === 0 ? 0 : 2 + inboxShown.length * 2 + (inboxHidden > 0 ? 1 : 0)
    const room = Math.max(1, Math.floor((bodyRows - 7 - inboxRows - (reviewText(b) === null ? 0 : 1)) / 2))
    const shown = rows.slice(0, room)
    const hidden = rows.length - shown.length

    const note = attention(b, now)
    const promptSince = b.prompt?.since ?? null
    const blinking = promptSince !== null && now - promptSince < PROMPT_BLINK_MS && config.motion !== 'off'
    const lit = !blinking || pulse(now, 1000)
    const budget = budgetNote(b)
    const review = reviewText(b)
    const recoveries = b.recoveries.filter(r => r.status !== 'resolved' && r.status !== 'closed')
    const rule = '─'.repeat(width)

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text bold wrap="truncate-end">{line(headerText(b, now, m.frame, config.overdue_factor))}</Text>
          <Box gap={1}>{bar}<Text>{percentLabel}</Text></Box>
        </Box>
        <Text dimColor>{rule}</Text>
        <Text wrap="truncate-end">{line(countersText(b))}</Text>
        <Text dimColor>{rule}</Text>
        {inbox.length > 0 && (
          <Box key="inbox" flexDirection="column">
            <Text color="warning" bold wrap="truncate-end">{line(`${decisionsText(b) ?? ''} waiting on you`)}</Text>
            {inboxShown.map(item => {
              const [head, how] = inboxLines(item)
              return (
                <Box key={`inbox:${item.id}`} flexDirection="column">
                  <Text wrap="truncate-end">{line(head)}</Text>
                  <Text dimColor wrap="truncate-end">{line(how)}</Text>
                </Box>
              )
            })}
            {inboxHidden > 0 && <Text dimColor>{`… ${inboxHidden} more decision${inboxHidden === 1 ? '' : 's'} (aieos inbox)`}</Text>}
            <Text dimColor>{rule}</Text>
          </Box>
        )}
        {shown.map(t => {
          const changed = flash(t.changed_at, now, 1500) && config.motion !== 'off'
          const color = t.state === 'FAILED' ? 'error' : t.state === 'BLOCKED' ? 'warning' : t.state === 'VERIFIED' ? 'success' : undefined
          return (
            <Box key={`task:${t.task_id}`} flexDirection="column">
              <Text color={color} bold={changed ? true : undefined} dimColor={t.state === 'VERIFIED' && !changed} wrap="truncate-end">
                {line(rowText(t, now, config))}
              </Text>
              <Text dimColor wrap="truncate-end">{line(rowDetail(t, now, config.overdue_factor))}</Text>
            </Box>
          )
        })}
        {shown.length === 0 && <Text dimColor>No tasks in the plan yet.</Text>}
        {hidden > 0 && <Text dimColor>{`… ${hidden} more task${hidden === 1 ? '' : 's'}`}</Text>}
        {review !== null && <Text dimColor wrap="truncate-end">{line(review)}</Text>}
        <Text dimColor>{rule}</Text>
        {note !== null && (
          <Text color="warning" bold={lit ? true : undefined} dimColor={!lit} wrap="truncate-end">
            {line(note)}
          </Text>
        )}
        {recoveries.length > 0 && (
          <Text color="warning" wrap="truncate-end">
            {line(recoveries.map(r => `${r.id} attempt ${r.attempts}/${r.max_attempts}`).join(' · '))}
          </Text>
        )}
        {budget !== null && <Text color="warning" wrap="truncate-end">{line(`⚠ ${budget}`)}</Text>}
        {b.context_percent !== null && b.context_percent >= 85 && (
          <Text color="error" wrap="truncate-end">{line(`context ${Math.round(b.context_percent)} % full: /compact is worth typing`)}</Text>
        )}
        <Box gap={1}>
          <Text wrap="truncate-end">{`next: ${nextCommand(b)}`}</Text>
          <Text dimColor>·</Text>
          <Button key="status" label="Status" hotkey="s" onPress={runStatus} />
          <Button key="timing" label="Timing" hotkey="t" onPress={runTiming} />
          <Button key="prompts" label="Prompts" hotkey="p" onPress={runPrompts} />
        </Box>
      </Box>
    )
  })
}

/** One agent's card, expanded, for the transcript of that agent in view. */
function agentCard(
  $: Pick<EngineInterface, 'ui'>,
  e: RenderInput<'Pane'>,
  b: Board,
  now: number,
  config: LiveConfig,
  agentId: string,
): RenderElement {
  const { Box, Text } = $.ui.resolve(e)
  const width = Math.max(20, e.props.bodyColumns)
  const line = (text: string): string => truncate(text, width)
  const t = b.tasks.find(one => one.agent_id === agentId)
  if (!t) {
    return (
      <Box flexDirection="column">
        <Text dimColor wrap="truncate-end">{line(`No AI-EOS task is bound to agent ${agentId}.`)}</Text>
      </Box>
    )
  }
  const facts: string[] = [
    `agent    ${t.agent}${t.model ? ` (${t.model})` : ''}${t.live ? ` · ${t.live}` : ''}`,
    `state    ${t.state} · ${rowElapsed(t, now)} · complexity ${t.complexity}${t.wave !== null ? ` · wave ${t.wave}` : ''}${typeof t.rank === 'number' ? ` · rank ${t.rank}` : ''}${t.critical ? ` · ${CRITICAL_GLYPH} critical path` : ''}${reviewMarks(t).map(mark => ` · ${mark}`).join('')}`,
    ...(estimateText(t, now, config.overdue_factor) !== null ? [`time     ${estimateText(t, now, config.overdue_factor)}`] : []),
    `tools    ${t.tool_calls} call${t.tool_calls === 1 ? '' : 's'}${t.last_tool ? ` · last: ${t.last_tool}` : ''}`,
    `file     ${t.last_file ?? '-'}`,
    `tokens   ${fmtTokens(taskTokens(t))} (${fmtTokens(t.usage.input_tokens)} in · ${fmtTokens(t.usage.output_tokens)} out · ${fmtTokens(t.usage.cache_read_input_tokens)} cached) · ${fmtCost(t.usage.cost_usd)} · ${t.usage.turns} turns`,
  ]
  const checks = t.checks.length === 0
    ? ['checks   none']
    : t.checks.map(c => `check    ${checkLabel(c)}`)
  const changed = flash(t.changed_at, now, 1500) && config.motion !== 'off'

  return (
    <Box flexDirection="column">
      <Text bold={changed ? true : undefined} wrap="truncate-end">{line(`${rowGlyph(t, now, config)} ${t.task_id}  ${t.title}`)}</Text>
      {[...facts, ...checks].map((row, index) => (
        <Text key={`fact:${index}`} dimColor={index >= facts.length} wrap="truncate-end">{line(row)}</Text>
      ))}
    </Box>
  )
}
