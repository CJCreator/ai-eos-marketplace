// Step cards: one compact row per milestone, placed at the end of the transcript with $.ui.place and
// drawn by the Placed render hook. Display-only: the model and the transcript file never see them.
// `live.cards` = all (every milestone, detail rows always shown) · milestones (dispatch, verified,
// failed, blocked, completed; details on hover) · off.
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { Board, Milestone } from './contract'
import { truncate } from './format'
import { BOARD_SHAPE, INITIAL_BOARD, getConfig } from './state'

// The atoms this file reads, declared here because the validator's scan reads only this file (see state.ts).
const board = atom({ plugin: 'ai-eos', key: 'board' } as const, INITIAL_BOARD, { shape: BOARD_SHAPE })

export const PLUGIN_NAME = 'ai-eos'

/** The kinds `live.cards: milestones` places; `all` places every kind. */
const MILESTONE_KINDS: ReadonlySet<Milestone['kind']> = new Set(['dispatch', 'verified', 'failed', 'blocked', 'completed'])

const KIND_GLYPH: Record<Milestone['kind'], string> = {
  dispatch: '▶', verified: '✔', failed: '✖', blocked: '⏸', completed: '◆', prompt: '⚑', recovery: '↻', archive: '▣',
}

const KIND_COLOR: Partial<Record<Milestone['kind'], 'success' | 'error' | 'warning' | 'suggestion'>> = {
  verified: 'success', completed: 'success', failed: 'error', blocked: 'warning', prompt: 'warning', recovery: 'warning',
}

/** Every milestone placed this session, by id: the Placed hook draws from it (dedupes repeats too). */
const placed = new Map<string, Milestone>()

/** Whether a milestone belongs in the transcript under the current `live.cards` mode. */
export function wantsCard(card: Milestone): boolean {
  const mode = getConfig().cards
  if (mode === 'off') return false
  if (mode === 'all') return true
  return MILESTONE_KINDS.has(card.kind)
}

/**
 * Drains `board.pending_cards`: places one row per milestone not placed before and returns the board
 * with the queue emptied. Never throws: a refused placement is logged once and the card is dropped.
 */
export async function placeCards($: Pick<EngineInterface, 'ui'>, current: Board): Promise<Board> {
  if (current.pending_cards.length === 0) return current
  for (const card of current.pending_cards) {
    if (placed.has(card.id) || !wantsCard(card)) continue
    placed.set(card.id, card)
    try {
      const result = await $.ui.place({ id: card.id })
      if (!result.isPlaced) $.ui.log(`ai-eos: card ${card.id} not placed`, { to: 'debug' })
    } catch (error) {
      $.ui.log(`ai-eos: card ${card.id} failed: ${String(error)}`, { to: 'debug' })
    }
  }
  return { ...current, pending_cards: [] }
}

/** The milestones placed so far, oldest first (for tests and the pane's "Prompts" button). */
export function placedCards(): Milestone[] {
  return [...placed.values()]
}

export function registerCards(on: On): void {
  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    if (e.props.plugin !== PLUGIN_NAME) return next(e)
    const card = placed.get(e.props.id) ?? (await read($, board)).pending_cards.find(one => one.id === e.props.id)
    if (!card) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const width = Math.max(20, (e.viewport?.columns ?? 80) - 2)
    const color = KIND_COLOR[card.kind]
    const expanded = getConfig().cards === 'all'
    const detail = card.detail.map((row, index) => (
      <Text key={`${card.id}:${index}`} dimColor wrap="truncate-end">
        {truncate(`  ${row}`, width)}
      </Text>
    ))

    return (
      <Box key={`card:${card.id}`} flexDirection="column">
        <Text wrap="truncate-end" color={color}>
          {truncate(`${KIND_GLYPH[card.kind]} ${card.text}`, width)}
        </Text>
        {detail.length > 0 && (
          expanded
            ? <Box flexDirection="column">{detail}</Box>
            : <Box flexDirection="column" display="none" hover={{ display: 'flex' }}>{detail}</Box>
        )}
      </Box>
    )
  })
}
