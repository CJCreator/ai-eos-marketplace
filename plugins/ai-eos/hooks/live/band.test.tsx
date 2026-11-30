// The band above the prompt: full at 160 columns, collapsed to 40 under 80, silent without a workspace.
import { expect, test } from 'claude-code/testing'

import { DEFAULT_MAX_PARALLEL_AGENTS, EMPTY_BOARD, EMPTY_USAGE } from './contract'
import type { Board } from './contract'

const NOW = 1_700_000_000_000

function bandProps(bodyColumns: number) {
  return {
    plugin: 'ai-eos',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 4, bodyColumns, scroll: { offset: 0, bodyRows: 3 }, view: {} },
  } as const
}

function board(): Board {
  const row = {
    title: '', agent: 'backend-engineer', model: 'sonnet', complexity: 'M' as const, wave: 2, agent_id: null, started_at: NOW - 100_000,
    finished_at: null, tool_calls: 3, last_tool: null, last_tool_at: null, last_file: null, checks: [], usage: { ...EMPTY_USAGE }, live: null,
    changed_at: NOW - 30_000,
  }
  return {
    ...EMPTY_BOARD,
    has_workspace: true, state: 'IN_PROGRESS', state_since: NOW - 252_000, wave: { current: 2, total: 3 },
    tasks: [
      { ...row, task_id: 'BE-002', state: 'IN_PROGRESS' },
      { ...row, task_id: 'FE-002', state: 'IN_PROGRESS' },
      { ...row, task_id: 'BE-003', state: 'READY' },
      { ...row, task_id: 'BE-001', state: 'VERIFIED', changed_at: NOW - 500 },
    ],
    progress: { percent: 62, phase: 'IN_PROGRESS', previous: 62, changed_at: NOW - 10_000 },
    usage: { workflow: { ...EMPTY_USAGE, input_tokens: 40_000, output_tokens: 1_200, cost_usd: 0.38, turns: 9 }, by_phase: {} },
    context_percent: 72, updated_at: NOW,
  }
}

test('the band shows the state, the percent, the wave glyphs and the context fill at 160 columns', async ($, on) => {
  on('state.get', (_, e) => ({
    value: e.key === 'board' ? { value: { shape: 'board-1', value: board() }, version: 1 } : { value: undefined, version: 0 },
  }))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...bandProps(160), surface })
    const head = await ui.find({ type: 'Text', text: /IN_PROGRESS/ })
    expect(head?.text).toMatch(/AI-EOS {2}IN_PROGRESS {2}[▰▱▶▬]{10} 62 %/)
    expect((await ui.find({ type: 'Text', text: /BE-002/ }))?.text).toBe('●BE-002')
    expect((await ui.find({ type: 'Text', text: /slots/ }))?.text).toBe(`▶ 2/${DEFAULT_MAX_PARALLEL_AGENTS} slots`)
    expect((await ui.find({ type: 'Text', text: /BE-003/ }))?.text).toBe('○BE-003')
    expect((await ui.find({ type: 'Text', text: /^✔1$/ }))?.props.bold).toBe(true)
    expect((await ui.find({ type: 'Text', text: /tok/ }))?.text).toMatch(/⏱ 04:12 {3}⬡ 41\.2k tok · \$0\.38/)
    const ctx = await ui.find({ type: 'Text', text: /ctx/ })
    expect(ctx?.text).toBe('ctx 72 %')
    expect(ctx?.props.color).toBe('warning')
    await ui.unmount()
  }
})

test('the band collapses to its first 40 columns under 80 and yields without a workspace', async ($, on) => {
  let stored: Board | null = board()
  on('state.get', (_, e) => ({
    value: e.key === 'board' && stored ? { value: { shape: 'board-1', value: stored }, version: 1 } : { value: undefined, version: 0 },
  }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const narrow = await $.ui.mount({ ...bandProps(60), surface })
    // Newer hosts draw the engine's own row beside the band, so count the band's rows only.
    const rows = (await narrow.findAll({ type: 'Text' })).filter(r => r.text !== 'engine')
    expect(rows.length).toBe(1)
    const text = rows[0]?.text ?? ''
    expect([...text].length <= 40).toBe(true)
    expect(text).toMatch(/IN_PROGRESS/)
    expect(await narrow.find({ type: 'Text', text: /tok/ })).toBeUndefined()
    await narrow.unmount()
  }
  stored = null
  for (const surface of ['terminal', 'desktop'] as const) {
    const quiet = await $.ui.mount({ ...bandProps(160), surface })
    expect((await quiet.find({ type: 'Text' }))?.text).toBe('engine')
    await quiet.unmount()
  }
})

test('a collapsed band yields to the engine', async ($, on) => {
  on('state.get', (_, e) => ({
    value: e.key === 'board' ? { value: { shape: 'board-1', value: board() }, version: 1 } : { value: undefined, version: 0 },
  }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const base = bandProps(160)
  const ui = await $.ui.mount({ ...base, props: { ...base.props, isCollapsed: true }, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /IN_PROGRESS/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('in rolling mode the band shows the slots over max and the wave span of the running tasks', async ($, on) => {
  const b = board()
  const rolling: Board = {
    ...b, scheduling: 'rolling', slots: { running: 2, max: 5 },
    tasks: [...b.tasks.map(t => (t.task_id === 'FE-002' ? { ...t, wave: 3, critical: true } : t))],
  }
  on('state.get', (_, e) => ({
    value: e.key === 'board' ? { value: { shape: 'board-1', value: rolling }, version: 1 } : { value: undefined, version: 0 },
  }))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...bandProps(160), surface })
    expect((await ui.find({ type: 'Text', text: /slots/ }))?.text).toBe('▶ 2/5 slots · wave 2–3')
    expect((await ui.find({ type: 'Text', text: /FE-002/ }))?.text).toBe('●◆FE-002')
    expect((await ui.find({ type: 'Text', text: /BE-002/ }))?.text).toBe('●BE-002')
    await ui.unmount()
  }
})

test('the band shows the ETA, done at 100 %, and ⌛ on a task running past twice its estimate', async ($, on) => {
  const b = board()
  const late: Board = {
    ...b,
    progress: { ...b.progress, eta_ms: 38 * 60_000, eta_at: NOW },
    tasks: b.tasks.map(t => (t.task_id === 'BE-002' ? { ...t, critical: true, estimate_ms: 40_000 } : t.task_id === 'FE-002' ? { ...t, estimate_ms: 60_000 } : t)),
  }
  let stored = late
  on('state.get', (_, e) => ({
    value: e.key === 'board' ? { value: { shape: 'board-1', value: stored }, version: 1 } : { value: undefined, version: 0 },
  }))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...bandProps(160), surface })
    expect((await ui.find({ type: 'Text', text: /IN_PROGRESS/ }))?.text).toMatch(/62 % · ~38m left$/)
    expect((await ui.find({ type: 'Text', text: /BE-002/ }))?.text).toBe('●◆BE-002⌛')
    expect((await ui.find({ type: 'Text', text: /FE-002/ }))?.text).toBe('●FE-002')
    await ui.unmount()
  }
  stored = { ...late, state: 'COMPLETED', progress: { ...late.progress, percent: 100, eta_ms: 0 } }
  const done = await $.ui.mount({ ...bandProps(160), surface: 'terminal' })
  expect((await done.find({ type: 'Text', text: /COMPLETED/ }))?.text).toMatch(/100 % · done$/)
  await done.unmount()
  stored = { ...late, progress: { ...late.progress, eta_ms: null } }
  const unknown = await $.ui.mount({ ...bandProps(160), surface: 'terminal' })
  expect((await unknown.find({ type: 'Text', text: /IN_PROGRESS/ }))?.text).toMatch(/62 %$/)
  await unknown.unmount()
})

test('the band shows the other worktrees\' workflows, and nothing for them when there are none', async ($, on) => {
  let stored: Board = { ...board(), features: [{ name: 'auth', state: 'IN_PROGRESS', percent: 64.2 }, { name: 'billing', state: 'PLANNING', percent: 20 }] }
  on('state.get', (_, e) => ({
    value: e.key === 'board' ? { value: { shape: 'board-1', value: stored }, version: 1 } : { value: undefined, version: 0 },
  }))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...bandProps(160), surface })
    expect((await ui.find({ type: 'Text', text: /features/ }))?.text).toBe('+2 features: auth 64% · billing 20%')
    await ui.unmount()
  }
  stored = { ...board(), features: [] }
  const none = await $.ui.mount({ ...bandProps(160), surface: 'terminal' })
  expect(await none.find({ type: 'Text', text: /feature/ })).toBeUndefined()
  await none.unmount()
})
