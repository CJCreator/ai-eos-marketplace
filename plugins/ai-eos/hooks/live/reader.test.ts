// The other features' workflows (plan Q2): read from the main checkout's worktree registry through absolute paths.
import { expect, test } from 'claude-code/testing'

import { readFeatures } from './reader'
import type { Reader } from './reader'

const state = (workflow_id: string, s: string, percent: number) => JSON.stringify({ workflow_id, state: s, progress: { percent } })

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

const registry = JSON.stringify({
  worktrees: [
    { name: 'auth', path: '/w/repo-aieos-auth', workflow_id: 'WF-1-auth' },
    { name: 'billing', path: 'C:/w/repo-aieos-billing', workflow_id: 'WF-1-billing' },
    { name: 'gone', path: '/w/repo-aieos-gone', workflow_id: 'WF-1-gone' },
    { name: 'archived', path: '/w/repo-aieos-archived', workflow_id: 'WF-1-archived' },
  ],
})

test('from the main checkout: every registered worktree with a live workflow, missing and archived ones left out', async () => {
  const rows = await readFeatures(fsOf({
    'engineering/.ai-eos/worktrees.json': registry,
    '/w/repo-aieos-auth/engineering/.ai-eos/state.json': state('WF-1-auth', 'IN_PROGRESS', 64.4),
    'C:/w/repo-aieos-billing/engineering/.ai-eos/state.json': state('WF-1-billing', 'PLANNING', 20),
    // Archived in a worktree: the live state went back to the base's (another workflow id).
    '/w/repo-aieos-archived/engineering/.ai-eos/state.json': state('WF-main', 'DRAFT', 0),
    // Each feature's open decisions are counted from its own inbox (answered ones left out).
    '/w/repo-aieos-auth/engineering/.ai-eos/inbox.json': JSON.stringify({ items: [
      { id: 'D-001', kind: 'permission', summary: 'npm install x', status: 'open' },
      { id: 'D-002', kind: 'plan', summary: 'plan', status: 'open' },
      { id: 'D-003', kind: 'plan', summary: 'old', status: 'answered' },
    ] }),
  }))
  expect(rows).toEqual([
    { name: 'auth', state: 'IN_PROGRESS', percent: 64.4, decisions: 2 },
    { name: 'billing', state: 'PLANNING', percent: 20, decisions: 0 },
  ])
})

test('from a worktree: itself left out, the main checkout\'s running workflow added as main', async () => {
  const files = {
    'engineering/.ai-eos/worktree.json': JSON.stringify({ name: 'auth', main_root: '/w/repo/' }),
    '/w/repo/engineering/.ai-eos/worktrees.json': registry,
    '/w/repo/engineering/.ai-eos/state.json': state('WF-main', 'VERIFYING', 90),
    '/w/repo-aieos-auth/engineering/.ai-eos/state.json': state('WF-1-auth', 'IN_PROGRESS', 64),
    'C:/w/repo-aieos-billing/engineering/.ai-eos/state.json': state('WF-1-billing', 'PLANNING', 20),
  }
  expect(await readFeatures(fsOf(files))).toEqual([
    { name: 'main', state: 'VERIFYING', percent: 90, decisions: 0 },
    { name: 'billing', state: 'PLANNING', percent: 20, decisions: 0 },
  ])
  files['/w/repo/engineering/.ai-eos/state.json'] = state('WF-main', 'DRAFT', 0)
  expect((await readFeatures(fsOf(files))).map(r => r.name)).toEqual(['billing'])
})

test('no registry, or a corrupt one, is no features', async () => {
  expect(await readFeatures(fsOf({}))).toEqual([])
  expect(await readFeatures(fsOf({ 'engineering/.ai-eos/worktrees.json': 'not json' }))).toEqual([])
  expect(await readFeatures(fsOf({ 'engineering/.ai-eos/worktrees.json': '{"worktrees":[{"name":1}]}' }))).toEqual([])
})
