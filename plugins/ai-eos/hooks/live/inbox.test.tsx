// Decisions waiting in engineering/.ai-eos/inbox.json and the autopilot policy: the band's 🛎 count,
// the pane's list (id, summary, recommended option, how to answer) and the reader's validity check.
import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { EMPTY_BOARD } from './contract'
import type { Board } from './contract'
import { autopilotText, budgetText, decisionsText, nextCommand } from './model'
import { canonicalJson, openInboxItems, raisedBudget, readAutopilot, readInbox, readInboxState, readLiveConfig } from './reader'
import type { Reader } from './reader'

const NOW = 1_700_000_000_000

function fsOf(files: Record<string, string>): Reader {
  return {
    fs: {
      read: async (p: string) => {
        const text = files[p]
        if (text === undefined) throw new Error(`ENOENT ${p}`)
        return text
      },
      exists: async (p: string) => p in files,
    },
  } as unknown as Reader
}

const INBOX = JSON.stringify({
  items: [
    { id: 'D-001', kind: 'plan', summary: 'Plan exceeds max_tasks (14 > 12)', options: ['approve', 'replan'], recommended: 'approve', status: 'open', blocks: ['plan'], created_at: '2026-11-01T10:00:00Z' },
    { id: 'D-002', kind: 'ask', summary: 'npm install left-pad', options: ['allow', 'deny'], recommended: 'deny', status: 'answered', blocks: ['BE-002'] },
    { id: 'D-003', kind: 'question', summary: 'Which auth provider?', options: [], recommended: null, status: 'open', blocks: [] },
    { kind: 'broken' },
  ],
})

function boardWith(extra: Partial<Board>): Board {
  return { ...EMPTY_BOARD, has_workspace: true, state: 'IN_PROGRESS', state_since: NOW - 60_000, updated_at: NOW, ...extra }
}

function seed(on: On, b: Board): void {
  on('state.get', (_, e) => ({
    value: e.key === 'board' ? { value: { shape: 'board-1', value: b }, version: 1 } : { value: undefined, version: 0 },
  }))
}

test('the reader keeps open items only, malformed ones left out; a missing inbox is empty', async () => {
  const rows = await readInbox(fsOf({ 'engineering/.ai-eos/inbox.json': INBOX }))
  expect(rows.map(r => r.id)).toEqual(['D-001', 'D-003'])
  expect(rows[0]).toEqual({ id: 'D-001', kind: 'plan', summary: 'Plan exceeds max_tasks (14 > 12)', options: ['approve', 'replan'], recommended: 'approve', created_at: '2026-11-01T10:00:00Z' })
  expect(rows[1]!.recommended).toBe(null)
  expect(await readInbox(fsOf({}))).toEqual([])
  expect(openInboxItems('nonsense')).toEqual([])
})

test('the band shows 🛎 2 decisions while items are open, and nothing without them', async ($, on) => {
  const inbox = openInboxItems(JSON.parse(INBOX))
  expect(decisionsText(boardWith({ inbox }))).toBe('🛎 2 decisions')
  expect(decisionsText(boardWith({ inbox: inbox.slice(0, 1) }))).toBe('🛎 1 decision')
  expect(decisionsText(boardWith({}))).toBe(null)
  expect(nextCommand(boardWith({ inbox }))).toBe('/ai-eos:decide D-001 <option>')

  seed(on, boardWith({ inbox }))
  for (const columns of [160, 60]) {
    const ui = await $.ui.mount({
      plugin: 'ai-eos', component: 'AbovePrompt', surface: 'terminal',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: columns, scroll: { offset: 0, bodyRows: 3 }, view: {} },
    })
    expect((await ui.find({ type: 'Text', text: /🛎/ }))?.text).toBe('🛎 2 decisions')
    await ui.unmount()
  }
})

test('the pane lists each open decision with its recommended option and how to answer it', async ($, on) => {
  seed(on, boardWith({ inbox: openInboxItems(JSON.parse(INBOX)) }))
  const ui = await $.ui.mount({
    plugin: 'ai-eos', component: 'Pane', requestId: 'ai-eos', surface: 'desktop',
    props: { title: 'AI-EOS', isFocused: false, bodyColumns: 120, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
  })
  expect((await ui.find({ type: 'Text', text: /waiting on you/ }))?.text).toBe('🛎 2 decisions waiting on you')
  expect((await ui.find({ type: 'Text', text: /D-001 {2}plan/ }))?.text).toBe('🛎 D-001  plan · Plan exceeds max_tasks (14 > 12)')
  expect((await ui.find({ type: 'Text', text: /decide D-001/ }))?.text).toBe('   recommended: approve · answer with /ai-eos:decide D-001 <option> (approve | replan)')
  expect((await ui.find({ type: 'Text', text: /decide D-003/ }))?.text).toBe('   answer with /ai-eos:decide D-003 <option>')
  expect(await ui.find({ type: 'Text', text: /D-002/ })).toBe(undefined)
  await ui.unmount()
})

const POLICY = { allowed_paths: ['src/**'], forbidden_paths: ['.github/**'], max_tasks: 12, proposed_from: 'abc', summary: ['why'] }
const fakeHash = async (text: string): Promise<string> => `h:${text}`
const approvals = (sha: string, status = 'active') => JSON.stringify({ approvals: [{ id: 'APR-001', type: 'autopilot', artifact_sha256: sha, status }] })

test('autopilot ✓ when the approval matches the policy (proposed_from and summary excluded), ✗ otherwise, null without one', async () => {
  const hashed = canonicalJson({ allowed_paths: ['src/**'], forbidden_paths: ['.github/**'], max_tasks: 12 })
  expect(hashed).toBe('{"allowed_paths":["src/**"],"forbidden_paths":[".github/**"],"max_tasks":12}')
  const config = JSON.stringify({ autopilot: POLICY })
  const files = { 'engineering/ai-eos.config.json': config, 'engineering/.ai-eos/approvals.json': approvals(`h:${hashed}`) }
  expect(await readAutopilot(fsOf(files), fakeHash)).toBe(true)
  // Only proposed_from / summary changed: still valid.
  expect(await readAutopilot(fsOf({ ...files, 'engineering/ai-eos.config.json': JSON.stringify({ autopilot: { ...POLICY, summary: ['other'], proposed_from: 'def' } }) }), fakeHash)).toBe(true)
  // The envelope changed: void.
  expect(await readAutopilot(fsOf({ ...files, 'engineering/ai-eos.config.json': JSON.stringify({ autopilot: { ...POLICY, max_tasks: 30 } }) }), fakeHash)).toBe(false)
  expect(await readAutopilot(fsOf({ ...files, 'engineering/.ai-eos/approvals.json': approvals(`h:${hashed}`, 'superseded') }), fakeHash)).toBe(false)
  expect(await readAutopilot(fsOf({ 'engineering/ai-eos.config.json': config }), fakeHash)).toBe(false)
  expect(await readAutopilot(fsOf({ 'engineering/ai-eos.config.json': '{}' }), fakeHash)).toBe(null)
  expect(await readAutopilot(fsOf({}), fakeHash)).toBe(null)
  // No hash available here: autopilot-status.json stands in.
  const failing = async (): Promise<string> => { throw new Error('no crypto') }
  expect(await readAutopilot(fsOf({ ...files, 'engineering/.ai-eos/autopilot-status.json': '{"valid":true}' }), failing)).toBe(true)
  expect(await readAutopilot(fsOf(files), failing)).toBe(false)

  expect(autopilotText(boardWith({ autopilot: true }))).toBe('autopilot ✓')
  expect(autopilotText(boardWith({ autopilot: false }))).toBe('autopilot ✗')
  expect(autopilotText(boardWith({}))).toBe(null)
})

test('every feature\'s decisions: 🛎 3 (2 in auth), this checkout\'s count alone without other features', () => {
  const inbox = openInboxItems(JSON.parse(INBOX)).slice(0, 1)
  const auth = { name: 'auth', state: 'IN_PROGRESS', percent: 40, decisions: 2 }
  const billing = { name: 'billing', state: 'PLANNING', percent: 10, decisions: 0 }
  expect(decisionsText(boardWith({ inbox, features: [auth, billing] }))).toBe('🛎 3 (2 in auth)')
  expect(decisionsText(boardWith({ features: [auth, { ...billing, decisions: 1 }] }))).toBe('🛎 3 (2 in auth, 1 in billing)')
  expect(decisionsText(boardWith({ inbox, features: [billing] }))).toBe('🛎 1 decision')
  expect(decisionsText(boardWith({ features: [billing] }))).toBe(null)
})

test('the band\'s budget: $ 8.1 / 10 from 80 %, nothing below it or without a budget', () => {
  const usage = (cost: number) => ({ workflow: { ...EMPTY_BOARD.usage.workflow, cost_usd: cost }, by_phase: {} })
  expect(budgetText(boardWith({ budget_usd: 10, usage: usage(8.13) }))).toBe('$ 8.1 / 10')
  expect(budgetText(boardWith({ budget_usd: 12.5, usage: usage(13) }))).toBe('$ 13.0 / 12.5')
  expect(budgetText(boardWith({ budget_usd: 10, usage: usage(7.9) }))).toBe(null)
  expect(budgetText(boardWith({ budget_usd: null, usage: usage(100) }))).toBe(null)
})

test('the cap: top-level budget_usd over live.budget_usd, and the developer\'s raise for this workflow wins', async () => {
  const config = (c: unknown) => fsOf({ 'engineering/ai-eos.config.json': JSON.stringify(c) })
  expect((await readLiveConfig(config({ schema_version: 1, budget_usd: 10, live: { budget_usd: 5 } }))).budget_usd).toBe(10)
  expect((await readLiveConfig(config({ schema_version: 1, live: { budget_usd: 5 } }))).budget_usd).toBe(5)
  const inbox = { items: [
    { id: 'D-001', kind: 'budget', status: 'answered', detail: { workflow_id: 'WF-1' }, answer: { option: 'raise', raise_usd: 15, at: '2026-11-01T10:00:00Z' } },
    { id: 'D-002', kind: 'budget', status: 'answered', detail: { workflow_id: 'WF-1' }, answer: { option: 'raise', raise_usd: 20, at: '2026-11-01T11:00:00Z' } },
    { id: 'D-003', kind: 'budget', status: 'answered', detail: { workflow_id: 'WF-0' }, answer: { option: 'raise', raise_usd: 99, at: '2026-11-01T12:00:00Z' } },
    { id: 'D-004', kind: 'budget', status: 'answered', detail: { workflow_id: 'WF-1' }, answer: { option: 'stop', at: '2026-11-01T13:00:00Z' } },
  ] }
  expect(raisedBudget(inbox, 'WF-1')).toBe(20)
  expect(raisedBudget(inbox, 'WF-2')).toBe(null)
  const state = await readInboxState(fsOf({ 'engineering/.ai-eos/inbox.json': JSON.stringify(inbox) }), 'WF-1')
  expect(state).toEqual({ open: [], raised_usd: 20 })
})
