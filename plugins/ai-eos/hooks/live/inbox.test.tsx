// Decisions waiting in engineering/.ai-eos/inbox.json and the autopilot policy: the band's 🛎 count,
// the pane's list (id, summary, recommended option, how to answer) and the reader's validity check.
import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { EMPTY_BOARD } from './contract'
import type { Board } from './contract'
import { autopilotText, decisionsText, nextCommand } from './model'
import { canonicalJson, openInboxItems, readAutopilot, readInbox } from './reader'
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
  expect(rows[1].recommended).toBe(null)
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
      props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: columns, scroll: { offset: 0, bodyRows: 3 }, view: {} },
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
