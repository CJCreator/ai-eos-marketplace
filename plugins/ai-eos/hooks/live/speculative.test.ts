// Speculative starts (1.9.0): the lock event marks a row ⚡ until the start is confirmed or cancelled.
import { expect, test } from 'claude-code/testing'
import { DEFAULT_OVERDUE_FACTOR, EMPTY_BOARD, SPECULATIVE_GLYPH } from './contract'
import type { Board, LogEvent } from './contract'
import { bandTaskText } from './band'
import { applyEvents } from './model'

const T0 = Date.parse('2026-11-02T10:00:00.000Z')
const ws: Board = { ...EMPTY_BOARD, has_workspace: true }
const ev = (seq: number, type: string, fields: Record<string, unknown>): LogEvent => ({ ts: new Date(T0 + seq * 1000).toISOString(), seq, type, ...fields }) as LogEvent

test('a speculative lock marks the row ⚡; confirmation or cancellation clears it', () => {
  let b = applyEvents(ws, [
    ev(1, 'lock', { task_id: 'TXT-003', action: 'acquired', agent_id: null, speculative: true, deps: ['TXT-002'] }),
    ev(2, 'dispatch', { task_id: 'TXT-003', agent: 'backend-engineer', model: 'sonnet', description: 'TXT-003: Drop stop words' }),
    ev(3, 'lock', { task_id: 'IO-001', action: 'acquired', agent_id: null }),
  ], T0 + 4000)
  const row = (id: string) => b.tasks.find((t) => t.task_id === id)!
  expect(row('TXT-003').speculative).toBe(true)
  expect(row('IO-001').speculative).toBe(false)
  expect(bandTaskText(row('TXT-003'), T0 + 4000, DEFAULT_OVERDUE_FACTOR)).toContain(`TXT-003${SPECULATIVE_GLYPH}`)
  expect(bandTaskText(row('IO-001'), T0 + 4000, DEFAULT_OVERDUE_FACTOR)).not.toContain(SPECULATIVE_GLYPH)

  b = applyEvents(b, [ev(4, 'lock', { task_id: 'TXT-003', action: 'confirmed', agent_id: null })], T0 + 5000)
  expect(row('TXT-003').speculative).toBe(false)

  b = applyEvents(b, [
    ev(5, 'lock', { task_id: 'TXT-004', action: 'acquired', agent_id: null, speculative: true }),
    ev(6, 'lock', { task_id: 'TXT-004', action: 'speculative', agent_id: null }),
  ], T0 + 7000)
  expect(row('TXT-004').speculative).toBe(false)
})
