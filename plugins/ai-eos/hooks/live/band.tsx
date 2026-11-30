// The always-visible band above the prompt (plan §1.4): one row that never leaves the screen, pane
// open or not. Yields (draws nothing) outside a workspace, under `live.enabled: false` and while the
// engine's own survey holds the band. Collapses to its first 40 columns under 80 body columns.
import { atom, read } from 'claude-code'
import type { On } from 'claude-code'

import { CRITICAL_GLYPH, OVERDUE_GLYPH, SPECULATIVE_GLYPH, STATE_GLYPH } from './contract'
import type { Board, TaskRow } from './contract'
import { fmtCost, fmtElapsed, fmtEta, fmtTokens, truncate } from './format'
import { budgetShare, budgetText, decisionsText, isOverdue, runningCount, waveSpan, waveSpanText } from './model'
import { barText, flash, spinner } from './motion'
import { BOARD_SHAPE, INITIAL_BOARD, INITIAL_MOTION, MOTION_SHAPE, getConfig } from './state'

// The atoms this file reads, declared here because the validator's scan reads only this file (see state.ts).
const board = atom({ plugin: 'ai-eos', key: 'board' } as const, INITIAL_BOARD, { shape: BOARD_SHAPE })
const motion = atom({ plugin: 'ai-eos', key: 'motion' } as const, INITIAL_MOTION, { shape: MOTION_SHAPE })

export const BAND_BAR_WIDTH = 10
export const NARROW_COLUMNS = 80
export const COLLAPSED_COLUMNS = 40

/** The context-window colour: amber from 70 %, red from 85 % (where /compact is worth typing). */
export function contextColor(percent: number | null): 'warning' | 'error' | undefined {
  if (percent === null) return undefined
  if (percent >= 85) return 'error'
  if (percent >= 70) return 'warning'
  return undefined
}

/** The spinner cell: turning while anything runs, ◉ while a prompt waits, ✔ at COMPLETED, ◌ idle. */
export function bandGlyph(b: Board, frame: number, isWorking: boolean): string {
  if (b.prompt) return '◉'
  if (b.state === 'COMPLETED') return '✔'
  if (b.state === 'FAILED') return '✖'
  const running = isWorking || b.tasks.some(t => t.state === 'IN_PROGRESS' || t.live === 'running')
  return running ? spinner(frame) : '◌'
}

/**
 * The tasks of the current wave (every non-pending task when the wave is unknown); under a rolling
 * schedule whose running tasks span several waves, the tasks of every wave in that span.
 */
export function waveTasks(b: Board): TaskRow[] {
  const span = waveSpanText(b) !== null ? waveSpan(b) : null
  const current = b.wave?.current ?? null
  const inWave = span !== null
    ? b.tasks.filter(t => t.wave !== null && t.wave >= span.from && t.wave <= span.to)
    : current === null ? b.tasks : b.tasks.filter(t => t.wave === current)
  return inWave.filter(t => t.state !== 'PENDING')
}

/** "▶ 5/7 slots", plus " · wave 2–3" while a rolling schedule overlaps waves. */
export function slotsText(b: Board, maxFallback: number): string {
  const running = runningCount(b)
  const max = b.slots?.max ?? maxFallback
  const span = waveSpanText(b)
  return `▶ ${running}/${max} slots${span ? ` · ${span}` : ''}`
}

/** "●◆BE-002⌛": state glyph, critical mark, id, and ⌛ while the task runs past its overdue limit. */
export function bandTaskText(t: TaskRow, now: number, overdueFactor: number): string {
  return `${STATE_GLYPH[t.state]}${t.critical ? CRITICAL_GLYPH : ''}${t.task_id}${t.speculative ? SPECULATIVE_GLYPH : ''}${isOverdue(t, now, overdueFactor) ? OVERDUE_GLYPH : ''}`
}

/** The head of the band: glyph, state, bar, percent, and the ETA (`~38m left`, `done`) when known. */
export function bandHead(b: Board, glyph: string, bar: string, now: number): string {
  const eta = b.state === null ? null : fmtEta(b.progress, now)
  return `${glyph} AI-EOS  ${b.state ?? 'NO STATE'}  ${bar} ${Math.round(b.progress.percent)} %${eta ? ` · ${eta}` : ''}`
}

export function totalTokens(b: Board): number {
  const u = b.usage.workflow
  return u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
}

/** `+2 features: auth 64% · billing 20%`: the other worktrees' workflows (plan Q2), or null when there are none. */
export function featuresText(b: Board): string | null {
  const rows = b.features ?? []
  if (rows.length === 0) return null
  return `+${rows.length} feature${rows.length === 1 ? '' : 's'}: ${rows.map(f => `${f.name} ${Math.round(f.percent)}%`).join(' · ')}`
}

export function elapsedSince(b: Board, now: number): number {
  return b.state_since === null ? 0 : Math.max(0, now - b.state_since)
}

export function registerBand(on: On): void {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const config = getConfig()
    // A collapsed band is not drawn by the host (Claude Code 2.1.332+), so there is nothing to build.
    if (!config.enabled || e.props.hasSurvey || e.props.isCollapsed) return next(e)
    const b = await read($, board)
    if (!b.has_workspace) return next(e)
    const m = await read($, motion)
    const now = m.now || b.updated_at

    const { Box, Text } = $.ui.resolve(e)
    const bar = barText(b.progress.percent, BAND_BAR_WIDTH, {
      motion: config.motion, now, changedAt: b.progress.changed_at, previous: b.progress.previous, style: 'thin',
    })
    const head = bandHead(b, bandGlyph(b, m.frame, e.props.isWorking), bar, now)

    const decisions = decisionsText(b)

    if (e.props.bodyColumns < NARROW_COLUMNS) {
      return (
        <Box gap={1}>
          <Text wrap="truncate-end">{truncate(head, Math.min(COLLAPSED_COLUMNS, e.props.bodyColumns))}</Text>
          {decisions !== null && <Text key="decisions" color="warning" bold wrap="truncate-end">{decisions}</Text>}
        </Box>
      )
    }

    const wave = waveTasks(b)
    const verified = wave.filter(t => t.state === 'VERIFIED')
    const open = wave.filter(t => t.state !== 'VERIFIED')
    const freshVerified = verified.filter(t => flash(t.changed_at, now, 2000))
    const ctx = b.context_percent
    const others = featuresText(b)
    const budget = budgetText(b)
    const right = `⏱ ${fmtElapsed(elapsedSince(b, now))}   ⬡ ${fmtTokens(totalTokens(b))} tok · ${fmtCost(b.usage.workflow.cost_usd)}`

    return (
      <Box gap={1}>
        <Text wrap="truncate-end">{head}</Text>
        {decisions !== null && <Text key="decisions" color="warning" bold wrap="truncate-end">{decisions}</Text>}
        <Box gap={1}>
          <Text key="wave:slots" wrap="truncate-end">{slotsText(b, config.max_parallel_agents)}</Text>
          {open.map(t => (
            <Text key={`wave:${t.task_id}`} wrap="truncate-end" bold={flash(t.changed_at, now, 2000) ? true : undefined}>
              {bandTaskText(t, now, config.overdue_factor)}
            </Text>
          ))}
          {verified.length > 0 && (
            <Text key="wave:verified" color="success" bold={freshVerified.length > 0 ? true : undefined} dimColor={freshVerified.length === 0}>
              ✔{verified.length}
            </Text>
          )}
        </Box>
        <Text dimColor wrap="truncate-end">{right}</Text>
        {budget !== null && <Text key="budget" color={(budgetShare(b) ?? 0) >= 1 ? 'error' : 'warning'} bold wrap="truncate-end">{budget}</Text>}
        {others !== null && <Text dimColor wrap="truncate-end">{others}</Text>}
        {ctx !== null && (
          <Text color={contextColor(ctx)} dimColor={contextColor(ctx) === undefined} wrap="truncate-end">
            ctx {Math.round(ctx)} %
          </Text>
        )}
      </Box>
    )
  })
}
