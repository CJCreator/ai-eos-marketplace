import { expect, test } from 'claude-code/testing'
import { EMPTY_BOARD } from './contract'
import type { Board, LogEvent } from './contract'
import { applyEvents, attention, mergeAgentStatus, nextCommand, wave } from './model'

const T0 = Date.parse('2026-11-02T10:00:00.000Z')
const NOW = T0 + 60_000
const ws: Board = { ...EMPTY_BOARD, has_workspace: true }

let seq = 0
function ev(type: LogEvent['type'], fields: Record<string, unknown>, offsetMs = 0): LogEvent {
  return { ts: new Date(T0 + offsetMs).toISOString(), seq: ++seq, type, ...fields }
}

test('dispatch → lock bound → tool → report → VERIFIED yields the row and the milestones', async () => {
  seq = 0
  const events = [
    ev('state', { from: 'READY', to: 'IN_PROGRESS', actor: 'orchestrator' }),
    ev('dispatch', { task_id: 'BE-002', agent: 'backend-engineer', subagent_type: 'ai-eos:backend-engineer', model: 'sonnet', wave: 2, waves: 3, description: 'BE-002: Add refresh-token endpoint', validation: ['CHK-UNIT'] }, 1000),
    ev('lock', { task_id: 'BE-002', action: 'bound', agent_id: 'agent-7' }, 2000),
    ev('tool', { tool: 'Edit', agent_type: 'backend-engineer', agent_id: 'agent-7', task_id: 'BE-002', summary: 'Edit src/server/auth.js' }, 3000),
    ev('tool', { tool: 'Bash', agent_type: 'backend-engineer', agent_id: 'agent-7', task_id: null, summary: 'Bash npm test' }, 4000),
    ev('report', { task_id: 'BE-002', agent_id: 'agent-7', agent_type: 'backend-engineer', status: 'DONE', valid: true, transition: 'REPORTED', superseded: false }, 5000),
    ev('check', { check_id: 'CHK-UNIT', verdict: 'PASS', reused: false, duration_ms: 1200 }, 6000),
    ev('task', { task_id: 'BE-002', from: 'REPORTED', to: 'VERIFIED', actor: 'orchestrator' }, 7000),
    ev('progress', { percent: 62, phase: 'IN_PROGRESS' }, 7000),
  ]
  const board = applyEvents(ws, events, NOW)
  expect(board.state).toBe('IN_PROGRESS')
  expect(board.state_since).toBe(T0)
  expect(board.last_event_seq).toBe(9)
  expect(board.tasks).toHaveLength(1)
  const row = board.tasks[0]
  expect(row.task_id).toBe('BE-002')
  expect(row.title).toBe('Add refresh-token endpoint')
  expect(row.agent).toBe('backend-engineer')
  expect(row.model).toBe('sonnet')
  expect(row.wave).toBe(2)
  expect(row.agent_id).toBe('agent-7')
  expect(row.started_at).toBe(T0 + 1000)
  expect(row.finished_at).toBe(T0 + 7000)
  expect(row.tool_calls).toBe(2)
  expect(row.last_tool).toBe('Bash npm test')
  expect(row.last_file).toBe('src/server/auth.js')
  expect(row.state).toBe('VERIFIED')
  expect(row.changed_at).toBe(NOW)
  expect(row.checks).toEqual([{ check_id: 'CHK-UNIT', verdict: 'PASS' }])
  expect(board.checks).toEqual({ pass: 1, fail: 0, total: 1 })
  expect(board.progress.percent).toBe(62)
  expect(board.progress.previous).toBe(0)
  expect(board.progress.changed_at).toBe(NOW)
  expect(board.wave).toEqual({ current: 2, total: 3 })
  expect(board.pending_cards.map((c) => c.kind)).toEqual(['dispatch', 'verified'])
  expect(board.pending_cards[0].id).toBe('dispatch:2:BE-002')
  expect(board.pending_cards[1].text).toMatch(/BE-002 verified in 00:06 · CHK-UNIT PASS/)
  // The input board is untouched.
  expect(ws.tasks).toHaveLength(0)
})

test('a prompt is set, then cleared by the next tool event', async () => {
  seq = 0
  const withPrompt = applyEvents(ws, [ev('prompt', { tool: 'Bash', summary: 'rm -rf dist', agent_type: 'backend-engineer' }, 500)], NOW)
  expect(withPrompt.prompt).toEqual({ tool: 'Bash', summary: 'rm -rf dist', agent_type: 'backend-engineer', since: T0 + 500 })
  expect(withPrompt.pending_cards.map((c) => c.kind)).toEqual(['prompt'])
  expect(attention(withPrompt, T0 + 4500)).toMatch(/^⚠ 1 permission prompt waiting 4 s \(Bash: rm -rf dist\)/)
  expect(nextCommand(withPrompt)).toBe('answer the prompt')
  const cleared = applyEvents(withPrompt, [ev('tool', { tool: 'Bash', agent_id: 'a1', task_id: 'BE-001', summary: 'Bash rm -rf dist' }, 900)], NOW)
  expect(cleared.prompt).toBeNull()
  expect(attention(cleared, NOW)).toBeNull()
})

test('archive resets the board but keeps the workspace', async () => {
  seq = 0
  const running = applyEvents(ws, [
    ev('state', { from: 'READY', to: 'IN_PROGRESS' }),
    ev('dispatch', { task_id: 'FE-001', agent: 'frontend-engineer', model: 'sonnet', wave: 1, description: 'FE-001: Login form' }),
  ], NOW)
  expect(running.tasks).toHaveLength(1)
  const after = applyEvents(running, [ev('archive', { workflow_id: 'wf-1', archive_dir: 'engineering/archive/wf-1', final_state: 'COMPLETED' })], NOW + 1)
  expect(after.has_workspace).toBe(true)
  expect(after.state).toBeNull()
  expect(after.tasks).toHaveLength(0)
  expect(after.progress.percent).toBe(0)
  expect(after.last_event_seq).toBe(3)
  const kinds = after.pending_cards.map((c) => c.kind)
  expect(kinds[kinds.length - 1]).toBe('archive')
})

test('BLOCKED names the recovery to reopen; agent status merges by id and by description', async () => {
  seq = 0
  const board = applyEvents(ws, [
    ev('dispatch', { task_id: 'BE-001', agent: 'backend-engineer', model: 'opus', wave: 1, description: 'BE-001: Migrations' }),
    ev('dispatch', { task_id: 'BE-002', agent: 'backend-engineer', model: 'sonnet', wave: 1, description: 'BE-002: Endpoint' }),
    ev('lock', { task_id: 'BE-001', action: 'bound', agent_id: 'agent-1' }),
    ev('recovery', { id: 'REC-001', check_id: 'CHK-LINT', action: 'opened', attempts: 1, max_attempts: 3 }),
    ev('recovery', { id: 'REC-001', check_id: 'CHK-LINT', action: 'blocked', attempts: 3, max_attempts: 3 }),
    ev('state', { from: 'RECOVERING', to: 'BLOCKED', reason: 'REC-001 exhausted' }),
  ], NOW)
  expect(nextCommand(board)).toBe('/ai-eos:verify reopen REC-001 <reason>')
  expect(attention(board, NOW)).toMatch(/BLOCKED/)
  expect(attention(board, NOW)).toMatch(/REC-001 attempt 3\/3 blocked/)
  const merged = mergeAgentStatus(board, [
    { id: 'agent-1', type: 'ai-eos:backend-engineer', description: 'BE-001: Migrations', status: 'completed' },
    { id: 'agent-2', type: 'ai-eos:backend-engineer', description: 'BE-002: Endpoint', status: 'running' },
  ], NOW)
  expect(merged.tasks[0].live).toBe('completed')
  expect(merged.tasks[1].live).toBe('running')
  expect(merged.tasks[1].agent_id).toBe('agent-2')
  expect(wave(merged)).toEqual({ current: 1, total: 1 })
  expect(nextCommand({ ...ws, state: 'AWAITING_APPROVAL' })).toBe('/ai-eos:plan approve')
  expect(nextCommand({ ...ws, state: 'READY' })).toBe('/ai-eos:ship')
  expect(nextCommand({ ...ws, state: 'COMPLETED' })).toBe('/ai-eos:analyze')
})
