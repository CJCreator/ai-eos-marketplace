import { expect, test } from 'claude-code/testing'
import { DEFAULT_LIVE_CONFIG, EMPTY_BOARD, SPINNER_FRAMES } from './contract'
import type { Board, LiveConfig } from './contract'
import { newTask } from './model'
import { barCells, barText, counter, flash, pulse, spinner, tickMs, tween, wantsTimer } from './motion'

const MODES: LiveConfig['motion'][] = ['full', 'reduced', 'off']

function filledCells(bar: string): number {
  let n = 0
  for (const c of bar) if (c !== '▱' && c !== '░') n++
  return n
}

test('tween holds its endpoints and eases between them', async () => {
  expect(tween(0, 100, 1000, 999, 600)).toBe(0)
  expect(tween(0, 100, 1000, 1000, 600)).toBe(0)
  expect(tween(0, 100, 1000, 1600, 600)).toBe(100)
  expect(tween(0, 100, 1000, 5000, 600)).toBe(100)
  const mid = tween(0, 100, 1000, 1300, 600)
  expect(mid).toBeGreaterThan(50)
  expect(mid).toBeLessThan(100)
  expect(tween(20, 10, 0, 300, 600)).toBeLessThan(20)
})

test('barText at 0, 300 and 600 ms under each motion mode: width kept, fill monotone', async () => {
  const width = 12
  for (const motion of MODES) {
    let last = -1
    for (const dt of [0, 300, 600, 900, 1200]) {
      const bar = barText(62, width, { motion, now: 10_000 + dt, changedAt: 10_000, previous: 20 })
      expect(Array.from(bar)).toHaveLength(width)
      const filled = filledCells(bar)
      expect(filled).toBeGreaterThanOrEqual(last)
      last = filled
      if (motion !== 'full') expect(filled).toBe(Math.round(0.62 * width))
    }
    expect(last).toBe(Math.round(0.62 * width))
  }
  const t0 = barText(62, width, { motion: 'full', now: 10_000, changedAt: 10_000, previous: 20 })
  expect(filledCells(t0)).toBe(Math.round(0.2 * width))
  expect(t0.includes('▶')).toBe(true)
  const block = barText(50, 10, { motion: 'off', now: 0, changedAt: 0, previous: 0, style: 'block' })
  expect(block).toBe('█████░░░░░')
})

test('barCells is columns little-endian u32 triplets with block code points', async () => {
  const width = 8
  const raster = barCells(50, width, { motion: 'off', now: 0, changedAt: 0, previous: 0 })
  expect(raster.columns).toBe(width)
  expect(raster.rows).toBe(1)
  expect(raster.key).toBe('ai-eos-bar')
  const bin = atob(raster.cells)
  expect(bin.length).toBe(width * 12)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < width; i++) {
    const cp = view.getUint32(i * 12, true)
    const fg = view.getUint32(i * 12 + 4, true)
    const bg = view.getUint32(i * 12 + 8, true)
    expect(cp).toBe(i < 4 ? 0x2588 : 0x2591)
    expect(bg).toBe(0x01000000)
    if (i < 4) expect(fg).toBe(0x4cc27a)
  }
  const amber = barCells(50, width, { motion: 'off', now: 0, changedAt: 0, previous: 0, overBudget: true })
  expect(new DataView(Uint8Array.from(atob(amber.cells), (c) => c.charCodeAt(0)).buffer).getUint32(4, true)).toBe(0xe0a020)
})

test('spinner, flash, pulse and counter are functions of (state, now)', async () => {
  expect(spinner(0)).toBe(SPINNER_FRAMES[0])
  expect(spinner(SPINNER_FRAMES.length + 3)).toBe(SPINNER_FRAMES[3])
  expect(spinner(-1)).toBe(SPINNER_FRAMES[SPINNER_FRAMES.length - 1])
  expect(flash(1000, 1000)).toBe(1)
  expect(flash(1000, 2000)).toBe(0.5)
  expect(flash(1000, 3000)).toBe(0)
  expect(flash(0, 3000)).toBe(0)
  expect(pulse(0)).toBe(true)
  expect(pulse(500)).toBe(false)
  expect(pulse(1000)).toBe(true)
  expect(counter(1000, 2000, 0, 0)).toBe(1000)
  expect(counter(1000, 2000, 0, 400)).toBe(2000)
  const mid = counter(1000, 2000, 0, 200)
  expect(mid).toBeGreaterThan(1000)
  expect(mid).toBeLessThan(2000)
})

test('wantsTimer is false for an idle COMPLETED board under off, true while an agent runs', async () => {
  const done: Board = {
    ...EMPTY_BOARD, has_workspace: true, state: 'COMPLETED', updated_at: 50_000,
    tasks: [{ ...newTask('BE-001', 1000), state: 'VERIFIED', live: 'completed' }],
  }
  const off: LiveConfig = { ...DEFAULT_LIVE_CONFIG, motion: 'off' }
  expect(wantsTimer(done, off, false)).toBe(false)
  expect(wantsTimer(done, DEFAULT_LIVE_CONFIG, false)).toBe(false)
  expect(tickMs(done, DEFAULT_LIVE_CONFIG, false)).toBe(DEFAULT_LIVE_CONFIG.tick_ms)
  const running: Board = {
    ...done, state: 'IN_PROGRESS',
    tasks: [{ ...newTask('BE-002', 1000), state: 'IN_PROGRESS', live: 'running' }],
  }
  expect(wantsTimer(running, DEFAULT_LIVE_CONFIG, false)).toBe(true)
  expect(tickMs(running, DEFAULT_LIVE_CONFIG, false)).toBe(125)
  expect(tickMs(running, { ...DEFAULT_LIVE_CONFIG, motion: 'reduced' }, false)).toBe(DEFAULT_LIVE_CONFIG.tick_ms)
  expect(wantsTimer(running, off, false)).toBe(false)
  // A tween within 1 s of a change keeps the timer even under 'off'... only when a value moves (never under off).
  const moved: Board = { ...done, progress: { percent: 62, phase: 'IN_PROGRESS', previous: 20, changed_at: 49_800 } }
  expect(wantsTimer(moved, DEFAULT_LIVE_CONFIG, false)).toBe(true)
  expect(wantsTimer(moved, off, false)).toBe(false)
})
