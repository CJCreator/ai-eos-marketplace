import { expect, test } from 'claude-code/testing'
import { EMPTY_BOARD } from './contract'
import type { AgentUsage, Board } from './contract'
import { newTask } from './model'
import { addTurnUsage, attributeUsage, usageFileText } from './usage'

test('addTurnUsage sums per agent and keys the main loop as main', async () => {
  let record: Record<string, AgentUsage> = {}
  record = addTurnUsage(record, 'agent-1', { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 50 }, 'claude-sonnet-4-5')
  record = addTurnUsage(record, 'agent-1', { input_tokens: 500, output_tokens: 100, cache_creation_input_tokens: 25 }, null)
  record = addTurnUsage(record, null, { input_tokens: 300, output_tokens: 30 }, 'claude-opus-4-1')
  expect(record['agent-1']).toEqual({
    input_tokens: 1500, output_tokens: 300, cache_read_input_tokens: 50, cache_creation_input_tokens: 25,
    cost_usd: 0, turns: 2, model: 'claude-sonnet-4-5',
  })
  expect(record.main!.turns).toBe(1)
  expect(record.main!.model).toBe('claude-opus-4-1')
})

test('attributeUsage distributes the session cost by token share and books the delta to the phase', async () => {
  const board: Board = {
    ...EMPTY_BOARD, has_workspace: true, state: 'IN_PROGRESS', updated_at: 1_700_000_000_000,
    tasks: [
      { ...newTask('BE-001', 0), agent_id: 'agent-1' },
      { ...newTask('FE-001', 0), agent_id: 'agent-2' },
      { ...newTask('DB-001', 0) },
    ],
  }
  const record: Record<string, AgentUsage> = {
    'agent-1': { input_tokens: 3000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: 0, turns: 2, model: 'sonnet' },
    'agent-2': { input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: 0, turns: 1, model: 'sonnet' },
    main: { input_tokens: 0, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: 0, turns: 3, model: 'opus' },
  }
  const out = attributeUsage(board, record, {
    costUsd: 1.0, contextPercent: 31, rateLimits: [{ name: 'five_hour', usedPercent: 12, resetsAt: null }],
  })
  expect(out.usage.workflow.input_tokens).toBe(4000)
  expect(out.usage.workflow.output_tokens).toBe(1000)
  expect(out.usage.workflow.turns).toBe(6)
  expect(out.usage.workflow.cost_usd).toBe(1.0)
  expect(out.tasks[0]!.usage.input_tokens).toBe(3000)
  expect(out.tasks[0]!.usage.cost_usd).toBe(0.6)
  expect(out.tasks[1]!.usage.cost_usd).toBe(0.2)
  expect(out.tasks[2]!.usage.cost_usd).toBe(0)
  expect(out.usage.by_phase.IN_PROGRESS!.input_tokens).toBe(4000)
  expect(out.usage.by_phase.IN_PROGRESS!.cost_usd).toBe(1.0)
  expect(out.context_percent).toBe(31)
  expect(out.rate_limits).toEqual([{ name: 'five_hour', used_percent: 12, resets_at: null }])

  // A later attribution in another phase books only the delta there.
  const more = addTurnUsage(record, 'agent-2', { input_tokens: 1000, output_tokens: 0 }, null)
  const later = attributeUsage({ ...out, state: 'VERIFYING' }, more, { costUsd: 1.5, contextPercent: 40, rateLimits: [] })
  expect(later.usage.by_phase.IN_PROGRESS!.input_tokens).toBe(4000)
  expect(later.usage.by_phase.VERIFYING!.input_tokens).toBe(1000)
  expect(later.usage.by_phase.VERIFYING!.cost_usd).toBe(0.5)
  expect(later.usage.workflow.input_tokens).toBe(5000)

  const file = JSON.parse(usageFileText(later, more)) as { workflow: { input_tokens: number }; by_task: Record<string, { input_tokens: number }>; by_agent: Record<string, unknown>; by_phase: Record<string, unknown>; updated_at: string }
  expect(file.workflow.input_tokens).toBe(5000)
  expect(file.by_task['FE-001']!.input_tokens).toBe(2000)
  expect(Object.keys(file.by_agent).sort()).toEqual(['agent-1', 'agent-2', 'main'])
  expect(Object.keys(file.by_phase).sort()).toEqual(['IN_PROGRESS', 'VERIFYING'])
  expect(file.updated_at).toBe('2023-11-14T22:13:20.000Z')
})
