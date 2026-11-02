// The motion engine: every frame is a pure function of (state, now), so the test kit can render
// any instant deterministically and nothing here keeps a timer. The module's clock tick advances
// the Motion atom; the drawings call these with the tick's `now`.
import {
  BAR_TWEEN_MS, COLOR_AMBER, COLOR_AMBER_HEAD, COLOR_DEFAULT, COLOR_FILL, COLOR_FILL_HEAD, COLOR_SHIMMER, COLOR_TRACK_FG,
  COUNTER_TWEEN_MS, FLASH_MS, MOTION_TICK_MS, PROMPT_BLINK_MS, SHIMMER_MS, SPINNER_FRAMES,
} from './contract'
import type { Board, LiveConfig } from './contract'
import { anyRunning } from './model'

export type BarOpts = {
  motion: LiveConfig['motion']
  now: number
  changedAt: number
  previous: number
  /** Draw the fill amber (over 80 % of the budget). */
  overBudget?: boolean
  /** Text glyphs: 'thin' ▰▱ (the band), 'block' █░ (the pane). */
  style?: 'thin' | 'block'
  /** The Raster key for barCells (default 'ai-eos-bar'). */
  key?: string
}

const GLYPHS = {
  thin: { fill: '▰', track: '▱', head: '▶', shimmer: '▬' },
  block: { fill: '█', track: '░', head: '▓', shimmer: '▓' },
} as const

/** The spinner glyph for a frame counter (any integer). */
export function spinner(frame: number): string {
  const n = SPINNER_FRAMES.length
  return SPINNER_FRAMES[((Math.floor(frame) % n) + n) % n]
}

/** Ease-out cubic from `from` to `to` over `durationMs` starting at `startedAt`, clamped at both ends. */
export function tween(from: number, to: number, startedAt: number, now: number, durationMs: number): number {
  if (durationMs <= 0 || now >= startedAt + durationMs) return to
  if (now <= startedAt) return from
  const p = (now - startedAt) / durationMs
  const eased = 1 - Math.pow(1 - p, 3)
  return from + (to - from) * eased
}

/** Whether a tween that started at `startedAt` is still moving at `now`. */
export function tweenLive(startedAt: number, now: number, durationMs = BAR_TWEEN_MS): boolean {
  return startedAt > 0 && now >= startedAt && now < startedAt + durationMs
}

/** The bar's fill percent at `now`: tweened under 'full', the target under 'reduced' and 'off'. */
export function barFill(percent: number, opts: Pick<BarOpts, 'motion' | 'now' | 'changedAt' | 'previous'>): number {
  const target = clampPercent(percent)
  if (opts.motion !== 'full') return target
  return clampPercent(tween(clampPercent(opts.previous), target, opts.changedAt, opts.now, BAR_TWEEN_MS))
}

/** The bar as text: `width` cells, the fill from the left. */
export function barText(percent: number, width: number, opts: BarOpts): string {
  if (width <= 0) return ''
  const g = GLYPHS[opts.style ?? 'thin']
  const fill = barFill(percent, opts)
  const filled = cellsOf(fill, width)
  const cells: string[] = []
  for (let i = 0; i < width; i++) cells.push(i < filled ? g.fill : g.track)
  if (opts.motion === 'full') {
    if (tweenLive(opts.changedAt, opts.now) && filled > 0 && filled < width) cells[filled - 1] = g.head
    const s = shimmerIndex(width, opts)
    if (s !== null && s < filled) cells[s] = g.shimmer
  }
  return cells.join('')
}

/** The bar as a Raster payload (RasterProps): one row of `width` cells, colours by state. */
export function barCells(percent: number, width: number, opts: BarOpts): { key: string; columns: number; rows: 1; cells: string } {
  const columns = Math.max(1, Math.min(512, Math.floor(width)))
  const fill = barFill(percent, opts)
  const filled = cellsOf(fill, columns)
  const fillColor = opts.overBudget ? COLOR_AMBER : COLOR_FILL
  const headColor = opts.overBudget ? COLOR_AMBER_HEAD : COLOR_FILL_HEAD
  const live = opts.motion === 'full' && tweenLive(opts.changedAt, opts.now)
  const shimmer = opts.motion === 'full' ? shimmerIndex(columns, opts) : null
  const bytes = new Uint8Array(columns * 12)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < columns; i++) {
    const isFill = i < filled
    let fg = isFill ? fillColor : COLOR_TRACK_FG
    if (isFill && live && i === filled - 1) fg = headColor
    if (isFill && shimmer === i) fg = COLOR_SHIMMER
    const cp = isFill ? 0x2588 : 0x2591
    view.setUint32(i * 12, cp, true)
    view.setUint32(i * 12 + 4, fg, true)
    view.setUint32(i * 12 + 8, COLOR_DEFAULT, true)
  }
  return { key: opts.key ?? 'ai-eos-bar', columns, rows: 1, cells: base64(bytes) }
}

/** 1 right after a change, fading to 0 over `durationMs`; 0 when nothing changed. */
export function flash(changedAt: number, now: number, durationMs = FLASH_MS): number {
  if (changedAt <= 0 || durationMs <= 0) return 0
  const d = now - changedAt
  if (d < 0) return 1
  if (d >= durationMs) return 0
  return 1 - d / durationMs
}

/** A square wave: true for the first half of every period. */
export function pulse(now: number, periodMs = 1000): boolean {
  if (periodMs <= 0) return true
  const t = ((now % periodMs) + periodMs) % periodMs
  return t < periodMs / 2
}

/** A counter that counts up from `prev` to `next` over 400 ms, rounded. */
export function counter(prev: number, next: number, changedAt: number, now: number): number {
  return Math.round(tween(prev, next, changedAt, now, COUNTER_TWEEN_MS))
}

/** Whether the prompt-waiting footer should blink at `now` (the first 10 s, at 1 Hz), lit afterwards. */
export function promptLit(since: number, now: number, motion: LiveConfig['motion']): boolean {
  if (motion !== 'full' || now - since >= PROMPT_BLINK_MS) return true
  return pulse(now, 1000)
}

/** Whether any value is mid-tween at `now` (bar, rows, counter). */
export function tweening(board: Board, now: number): boolean {
  if (tweenLive(board.progress.changed_at, now, 1000)) return true
  return board.tasks.some((t) => tweenLive(t.changed_at, now, 1000))
}

/**
 * Whether the tick should keep running: an agent runs or is dispatched, a tween is live (within
 * 1 s of any changed_at), a prompt waits for less than 10 s, or a turn is working. Under 'off' only
 * a live tween keeps it, so an idle board costs nothing. `now` defaults to the board's last update.
 */
export function wantsTimer(board: Board, config: LiveConfig, isWorking: boolean, now = board.updated_at): boolean {
  if (!board.has_workspace) return false
  const midTween = config.motion !== 'off' && tweening(board, now)
  if (config.motion === 'off') return midTween
  if (midTween) return true
  if (anyRunning(board)) return true
  if (board.prompt && now - board.prompt.since < PROMPT_BLINK_MS) return true
  return isWorking
}

/** The tick interval: 125 ms under 'full' while a tween or the spinner is live, else the configured tick. */
export function tickMs(board: Board, config: LiveConfig, isWorking: boolean, now = board.updated_at): number {
  if (config.motion === 'full' && (tweening(board, now) || anyRunning(board) || isWorking)) return MOTION_TICK_MS
  return config.tick_ms
}

// ---- helpers --------------------------------------------------------------------------------

function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0
  return n < 0 ? 0 : n > 100 ? 100 : n
}

function cellsOf(percent: number, width: number): number {
  return Math.max(0, Math.min(width, Math.round((percent / 100) * width)))
}

/** The swept cell during the 900 ms after a change, or null. */
function shimmerIndex(width: number, opts: Pick<BarOpts, 'now' | 'changedAt'>): number | null {
  if (!tweenLive(opts.changedAt, opts.now, SHIMMER_MS)) return null
  const p = (opts.now - opts.changedAt) / SHIMMER_MS
  return Math.min(width - 1, Math.floor(p * width))
}

/** Standard padded base64 of bytes, without Buffer (the module has no Node). */
export function base64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}
