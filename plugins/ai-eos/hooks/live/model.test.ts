import { expect, test } from 'claude-code/testing'
import { DEFAULT_MAX_PARALLEL_AGENTS, EMPTY_BOARD } from './contract'
import type { Board, LogEvent } from './contract'
import { readLiveConfig, readProgressFromState } from './reader'
import type { Reader } from './reader'
import { applyEvents, attention, isOverdue, mergeAgentStatus, nextCommand, overdueTasks, reviewCounts, wave, waveSpan, waveSpanText, withSlots } from './model'
import { fmtEta, fmtMinutes } from './format'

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
  const row = board.tasks[0]!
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
  expect(board.checks).toEqual({ pass: 1, fail: 0, total: 1, concurrent: 0 })
  expect(board.progress.percent).toBe(62)
  expect(board.progress.previous).toBe(0)
  expect(board.progress.changed_at).toBe(NOW)
  expect(board.wave).toEqual({ current: 2, total: 3 })
  expect(board.pending_cards.map((c) => c.kind)).toEqual(['dispatch', 'verified'])
  expect(board.pending_cards[0]!.id).toBe('dispatch:2:BE-002')
  expect(board.pending_cards[1]!.text).toMatch(/BE-002 verified in 00:06 · CHK-UNIT PASS/)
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
  expect(nextCommand(board)).toBe('/ai-eos:decide reopen REC-001 <reason>')
  expect(attention(board, NOW)).toMatch(/BLOCKED/)
  expect(attention(board, NOW)).toMatch(/REC-001 attempt 3\/3 blocked/)
  const merged = mergeAgentStatus(board, [
    { id: 'agent-1', type: 'ai-eos:backend-engineer', description: 'BE-001: Migrations', status: 'completed' },
    { id: 'agent-2', type: 'ai-eos:backend-engineer', description: 'BE-002: Endpoint', status: 'running' },
  ], NOW)
  expect(merged.tasks[0]!.live).toBe('completed')
  expect(merged.tasks[1]!.live).toBe('running')
  expect(merged.tasks[1]!.agent_id).toBe('agent-2')
  expect(wave(merged)).toEqual({ current: 1, total: 1 })
  expect(nextCommand({ ...ws, state: 'AWAITING_APPROVAL' })).toBe('/ai-eos:decide approve plan')
  expect(nextCommand({ ...ws, state: 'READY' })).toBe('/ai-eos:go')
  expect(nextCommand({ ...ws, state: 'COMPLETED' })).toBe('/ai-eos:go <request>')
})

test('rolling dispatch: rank, critical path, slots and a wave span', async () => {
  seq = 0
  const board = applyEvents(ws, [
    ev('dispatch', { task_id: 'BE-001', agent: 'backend-engineer', wave: 1, rank: 2, critical: false, scheduling: 'rolling', description: 'BE-001: A' }),
    ev('dispatch', { task_id: 'BE-002', agent: 'backend-engineer', wave: 2, rank: 1, critical: true, scheduling: 'rolling', description: 'BE-002: B' }),
    ev('dispatch', { task_id: 'FE-001', agent: 'frontend-engineer', wave: 1, rank: 3, scheduling: 'rolling', description: 'FE-001: C' }),
    ev('report', { task_id: 'FE-001', valid: true, transition: 'REPORTED' }),
  ], NOW)
  expect(board.scheduling).toBe('rolling')
  const be2 = board.tasks.find((t) => t.task_id === 'BE-002')
  expect(be2?.critical).toBe(true)
  expect(be2?.rank).toBe(1)
  expect(board.tasks.find((t) => t.task_id === 'FE-001')?.critical).toBe(false)
  expect(board.slots).toEqual({ running: 2, max: DEFAULT_MAX_PARALLEL_AGENTS })
  expect(withSlots(board, 5).slots).toEqual({ running: 2, max: 5 })
  expect(waveSpan(board)).toEqual({ from: 1, to: 2 })
  expect(waveSpanText(board)).toBe('wave 1–2')
  expect(waveSpanText({ ...board, scheduling: 'waves' })).toBeNull()
  expect(board.pending_cards.find((c) => c.id.endsWith(':BE-002'))?.text).toMatch(/◆ BE-002/)
})

test('a concurrent FAIL counts as a fail, is marked, and clears on the next verdict', async () => {
  seq = 0
  const failed = applyEvents(ws, [
    ev('dispatch', { task_id: 'BE-001', agent: 'backend-engineer', wave: 1, validation: ['CHK-UNIT', 'CHK-LINT'] }),
    ev('check', { check_id: 'CHK-UNIT', verdict: 'FAIL', concurrent: true }),
    ev('check', { check_id: 'CHK-LINT', verdict: 'FAIL', evidence: { concurrent: false } }),
  ], NOW)
  expect(failed.checks).toEqual({ pass: 0, fail: 2, total: 2, concurrent: 1 })
  expect(failed.concurrent_checks).toEqual(['CHK-UNIT'])
  expect(failed.tasks[0]!.checks).toEqual([
    { check_id: 'CHK-UNIT', verdict: 'FAIL', concurrent: true },
    { check_id: 'CHK-LINT', verdict: 'FAIL' },
  ])
  const rerun = applyEvents(failed, [ev('check', { check_id: 'CHK-UNIT', verdict: 'PASS' })], NOW)
  expect(rerun.checks).toEqual({ pass: 1, fail: 1, total: 2, concurrent: 0 })
  expect(rerun.tasks[0]!.checks[0]).toEqual({ check_id: 'CHK-UNIT', verdict: 'PASS' })
})

test('a review event marks tasks reviewed until their next dispatch; reviewer agents are counted', async () => {
  seq = 0
  const board = applyEvents(ws, [
    ev('dispatch', { task_id: 'BE-001', agent: 'backend-engineer', wave: 1 }),
    ev('dispatch', { task_id: 'BE-002', agent: 'backend-engineer', wave: 1 }),
    ev('task', { task_id: 'BE-001', to: 'VERIFIED' }),
    ev('task', { task_id: 'BE-002', to: 'VERIFIED' }),
    ev('review', { task_ids: ['BE-001', 'XX-404'], reviewer: 'code-reviewer' }, 9000),
  ], NOW)
  expect(board.tasks.map((t) => t.reviewed)).toEqual([true, false])
  expect(board.tasks).toHaveLength(2)
  expect(board.review).toEqual({ events: 1, reviewer: 'code-reviewer', at: T0 + 9000, security_events: 0 })
  expect(reviewCounts(board)).toEqual({ reviewed: 1, pending: 1, security: 0 })
  const again = applyEvents(board, [ev('dispatch', { task_id: 'BE-001', agent: 'backend-engineer', wave: 1 })], NOW)
  expect(again.tasks[0]!.reviewed).toBe(false)
  const merged = mergeAgentStatus(again, [
    { id: 'r-1', type: 'ai-eos:code-reviewer', description: 'incremental review', status: 'running' },
    { id: 'x-1', type: 'ai-eos:backend-engineer', description: 'other', status: 'running' },
  ], NOW)
  expect(merged.reviewers_running).toBe(1)
})

test('a board stored before 1.6.0 (no slots, review or scheduling) still folds', async () => {
  seq = 0
  const old = { ...ws } as Board
  delete old.slots
  delete old.review
  delete old.scheduling
  delete old.concurrent_checks
  const board = applyEvents(old, [ev('review', { task_ids: [], reviewer: 'code-reviewer' })], NOW)
  expect(board.review?.events).toBe(1)
  expect(board.slots).toEqual({ running: 0, max: DEFAULT_MAX_PARALLEL_AGENTS })
})

test('max_parallel_agents is read from the top level of the config, defaulting to 50', async () => {
  const fsWith = (text: string) => ({ fs: { read: async () => text, exists: async () => true } }) as unknown as Reader
  expect((await readLiveConfig(fsWith('{"max_parallel_agents": 4, "live": {"motion": "off"}}'))).max_parallel_agents).toBe(4)
  expect((await readLiveConfig(fsWith('{"max_parallel_agents": 0}'))).max_parallel_agents).toBe(50)
  expect((await readLiveConfig(fsWith('not json'))).max_parallel_agents).toBe(50)
})

test('progress events carry eta_ms; an event without the field keeps the last one; the state file seeds it', async () => {
  seq = 0
  const b = applyEvents(ws, [ev('progress', { percent: 40, phase: 'IN_PROGRESS', eta_ms: 38 * 60_000 })], NOW)
  expect(b.progress.eta_ms).toBe(38 * 60_000)
  expect(b.progress.eta_at).toBe(NOW)
  const kept = applyEvents(b, [ev('progress', { percent: 45 })], NOW + 1000)
  expect(kept.progress.eta_ms).toBe(38 * 60_000)
  expect(kept.progress.eta_at).toBe(NOW)
  const unknown = applyEvents(kept, [ev('progress', { percent: 50, eta_ms: null })], NOW + 2000)
  expect(unknown.progress.eta_ms).toBeNull()
  const fsWith = (text: string) => ({ fs: { read: async () => text, exists: async () => true } }) as unknown as Reader
  expect(await readProgressFromState(fsWith('{"state":"IN_PROGRESS","progress":{"percent":40,"phase":"IN_PROGRESS","eta_ms":120000}}')))
    .toEqual({ percent: 40, phase: 'IN_PROGRESS', eta_ms: 120_000 })
  expect((await readProgressFromState(fsWith('{"progress":{"percent":40}}')))?.eta_ms).toBeNull()
})

test('ETA and duration formatting: h/m, counted down from eta_at, done at 100 %, hidden when unknown', async () => {
  expect(fmtMinutes(38 * 60_000)).toBe('38m')
  expect(fmtMinutes(37 * 60_000 + 1)).toBe('38m')
  expect(fmtMinutes(70 * 60_000)).toBe('1h10m')
  expect(fmtMinutes(125 * 60_000)).toBe('2h05m')
  expect(fmtMinutes(120 * 60_000)).toBe('2h')
  expect(fmtMinutes(20_000)).toBe('<1m')
  expect(fmtMinutes(0)).toBe('0m')
  expect(fmtEta({ percent: 40, eta_ms: 38 * 60_000, eta_at: NOW }, NOW)).toBe('~38m left')
  expect(fmtEta({ percent: 40, eta_ms: 38 * 60_000, eta_at: NOW }, NOW + 8 * 60_000)).toBe('~30m left')
  expect(fmtEta({ percent: 99, eta_ms: 60_000, eta_at: NOW }, NOW + 10 * 60_000)).toBe('~<1m left')
  expect(fmtEta({ percent: 40, eta_ms: null }, NOW)).toBeNull()
  expect(fmtEta({ percent: 40 }, NOW)).toBeNull()
  expect(fmtEta({ percent: 100, eta_ms: 0 }, NOW)).toBe('done')
})

test('a running task past overdue_factor × estimate_ms is overdue; security reviews are tracked apart', async () => {
  seq = 0
  const b = applyEvents(ws, [
    ev('dispatch', { task_id: 'BE-001', agent: 'backend-engineer', wave: 1, estimate_ms: 20 * 60_000 }),
    ev('dispatch', { task_id: 'BE-002', agent: 'backend-engineer', wave: 1 }),
    ev('dispatch', { task_id: 'BE-003', agent: 'backend-engineer', wave: 1, estimate_ms: 20 * 60_000 }),
    ev('task', { task_id: 'BE-003', to: 'VERIFIED' }),
  ], NOW)
  expect(b.tasks.map((t) => t.estimate_ms)).toEqual([20 * 60_000, null, 20 * 60_000])
  expect(b.pending_cards[0]!.detail).toContain('est 20m')
  const late = T0 + 41 * 60_000
  expect(isOverdue(b.tasks[0]!, T0 + 39 * 60_000)).toBe(false)
  expect(isOverdue(b.tasks[0]!, late)).toBe(true)
  expect(isOverdue(b.tasks[0]!, late, 3)).toBe(false)
  expect(isOverdue(b.tasks[1]!, late)).toBe(false)
  expect(isOverdue(b.tasks[2]!, late)).toBe(false)
  expect(overdueTasks(b, late).map((t) => t.task_id)).toEqual(['BE-001'])
  expect(isOverdue({ ...b.tasks[0]!, live: 'completed' }, late)).toBe(false)

  const reviewed = applyEvents(b, [
    ev('review', { task_ids: ['BE-003'], reviewer: 'code-reviewer' }),
    ev('review', { task_ids: ['BE-003', 'BE-001'], reviewer: 'security-engineer', kind: 'security' }),
  ], NOW)
  expect(reviewed.tasks.map((t) => [t.reviewed, t.security_reviewed])).toEqual([[false, true], [false, false], [true, true]])
  expect(reviewed.review).toEqual({ events: 2, reviewer: 'security-engineer', at: T0, security_events: 1 })
  expect(reviewCounts(reviewed)).toEqual({ reviewed: 1, pending: 0, security: 2 })
  const again = applyEvents(reviewed, [ev('dispatch', { task_id: 'BE-001', agent: 'backend-engineer', wave: 1 })], NOW)
  expect(again.tasks[0]!.security_reviewed).toBe(false)
  expect(again.tasks[0]!.estimate_ms).toBeNull()
})

test('overdue_factor is read from the top level of the config, defaulting to 2', async () => {
  const fsWith = (text: string) => ({ fs: { read: async () => text, exists: async () => true } }) as unknown as Reader
  expect((await readLiveConfig(fsWith('{"overdue_factor": 3}'))).overdue_factor).toBe(3)
  expect((await readLiveConfig(fsWith('{"overdue_factor": 0}'))).overdue_factor).toBe(2)
  expect((await readLiveConfig(fsWith('{}'))).overdue_factor).toBe(2)
  expect((await readLiveConfig(fsWith('not json'))).overdue_factor).toBe(2)
})
