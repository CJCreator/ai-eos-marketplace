// Pane drawings on the terminal and desktop element tables, each frame a function of the seeded board.
import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { EMPTY_BOARD, EMPTY_USAGE } from './contract'
import type { Board, TaskRow } from './contract'

const NOW = 1_700_000_000_000

const PANE = {
  plugin: 'ai-eos',
  component: 'Pane',
  requestId: 'ai-eos',
  props: {
    title: 'AI-EOS', isFocused: false, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {},
  },
} as const

function task(task_id: string, state: TaskRow['state'], agent_id: string | null, extra: Partial<TaskRow> = {}): TaskRow {
  return {
    task_id, title: `Task ${task_id}`, agent: 'backend-engineer', model: 'sonnet', state, complexity: 'M', wave: 2,
    agent_id, started_at: NOW - 108_000, finished_at: state === 'VERIFIED' ? NOW - 60_000 : null, tool_calls: 7,
    last_tool: 'Bash npm test', last_tool_at: NOW - 1_000, last_file: 'src/server/auth.js', checks: [],
    usage: { ...EMPTY_USAGE, input_tokens: 12_000, output_tokens: 400, cost_usd: 0.09 }, live: state === 'IN_PROGRESS' ? 'running' : null,
    changed_at: NOW - 30_000, ...extra,
  }
}

export function runningBoard(): Board {
  return {
    ...EMPTY_BOARD,
    has_workspace: true, workflow_id: 'WF-001', state: 'IN_PROGRESS', state_since: NOW - 252_000, wave: { current: 2, total: 3 },
    tasks: [
      task('BE-002', 'IN_PROGRESS', 'agent-be-2'),
      task('FE-002', 'IN_PROGRESS', 'agent-fe-2', { agent: 'frontend-engineer', last_file: 'src/frontend/login.js' }),
      task('BE-001', 'VERIFIED', null, { checks: [{ check_id: 'CHK-UNIT', verdict: 'PASS' }] }),
    ],
    prompt: { tool: 'Bash', summary: 'rm -rf dist', agent_type: 'backend-engineer', since: NOW - 4_000 },
    checks: { pass: 4, fail: 0, total: 6 },
    progress: { percent: 62, phase: 'IN_PROGRESS', previous: 55, changed_at: NOW - 5_000 },
    usage: { workflow: { ...EMPTY_USAGE, input_tokens: 40_000, output_tokens: 1_200, cost_usd: 0.38, turns: 9 }, by_phase: {} },
    context_percent: 31, last_event_seq: 42, updated_at: NOW,
  }
}

/** Seeds the plugin's atoms as the engine's store would hold them (each value under its shape tag). */
function seed(on: On, values: Record<string, { shape: string; value: unknown }>): void {
  on('state.get', (_, e) => {
    const stored = values[e.key]
    return { value: stored ? { value: stored, version: 1 } : { value: undefined, version: 0 } }
  })
}

test('an empty board draws the no-workspace line on every surface', async ($, on) => {
  seed(on, {})
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const row = await ui.find({ type: 'Text', text: /No AI-EOS workspace/ })
    expect(row?.text).toBe('No AI-EOS workspace here. Run /ai-eos:analyze.')
    await ui.unmount()
  }
})

test('a running wave shows both agents, the percent and the attention line', async ($, on) => {
  seed(on, { board: { shape: 'board-1', value: runningBoard() } })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface, viewport: { columns: 120, rows: 40 } })
    expect((await ui.find({ type: 'Text', text: /BE-002/ }))?.text).toMatch(/backend-engineer/)
    expect((await ui.find({ type: 'Text', text: /FE-002/ }))?.text).toMatch(/frontend-engineer/)
    expect((await ui.find({ type: 'Text', text: /^62 %$/ }))?.text).toBe('62 %')
    expect((await ui.find({ type: 'Text', text: /permission prompt waiting/ }))?.text).toMatch(/rm -rf dist/)
    expect((await ui.find({ type: 'Text', text: /next: / }))?.text).toBe('next: answer the prompt')
    expect(await ui.find({ type: 'Button', key: 'status' })).toBeDefined()
    await ui.unmount()
  }
})

test('with an agent transcript in view the pane draws that agent alone', async ($, on) => {
  seed(on, { board: { shape: 'board-1', value: runningBoard() } })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, view: { agentId: 'agent-fe-2' } } })
    expect((await ui.find({ type: 'Text', text: /FE-002/ }))?.text).toMatch(/Task FE-002/)
    expect(await ui.find({ type: 'Text', text: /BE-002/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /^file/ }))?.text).toMatch(/login\.js/)
    await ui.unmount()
  }
})
