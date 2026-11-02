// Step cards: a Placed row of ours draws its milestone's text; another plugin's row is left alone.
import { expect, test } from 'claude-code/testing'

import { EMPTY_BOARD } from './contract'
import type { Board, Milestone } from './contract'

const NOW = 1_700_000_000_000

const CARD: Milestone = {
  id: 'verified:BE-001', kind: 'verified', at: NOW,
  text: 'BE-001 verified in 02:10 · CHK-UNIT PASS (reused) · 9.8k tok',
  detail: ['check CHK-UNIT PASS in 1.2 s (reused)', 'backend-engineer (sonnet) · 9.8k tok · $0.07'],
}

function board(): Board {
  return { ...EMPTY_BOARD, has_workspace: true, state: 'IN_PROGRESS', updated_at: NOW, pending_cards: [CARD] }
}

test('a placed milestone draws its one-row text on every surface', async ($, on) => {
  on('state.get', (_, e) => ({
    value: e.key === 'board' ? { value: { shape: 'board-1', value: board() }, version: 1 } : { value: undefined, version: 0 },
  }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'ai-eos', surface, component: 'Placed', requestId: CARD.id, props: { id: CARD.id, plugin: 'ai-eos' },
      viewport: { columns: 120, rows: 40 },
    })
    const row = await ui.find({ type: 'Text', text: /BE-001 verified/ })
    expect(row?.text).toBe(`✔ ${CARD.text}`)
    expect(row?.props.color).toBe('success')
    expect((await ui.find({ type: 'Text', text: /CHK-UNIT PASS in/ }))?.text).toMatch(/reused/)
    await ui.unmount()

    const other = await $.ui.mount({
      plugin: 'ai-eos', surface, component: 'Placed', requestId: 'x', props: { id: 'x', plugin: 'someone-else' },
    })
    expect((await other.find({ type: 'Text' }))?.text).toBe('engine')
    await other.unmount()
  }
})
