// Text formatting shared by the pane, the band and the cards. Pure functions; every width counts
// code points (not UTF-16 units), so a glyph such as ✔ or ⠋ is one column like the terminal draws it.

/** 41.2k, 1.3M; under 1000 the plain number. */
export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${trimZero((n / 1000).toFixed(1))}k`
  return `${trimZero((n / 1_000_000).toFixed(1))}M`
}

/** $0.38; under a cent $0.00; over $100 no decimals. */
export function fmtCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00'
  if (usd >= 100) return `$${Math.round(usd)}`
  return `$${usd.toFixed(2)}`
}

/** 04:12 under an hour, 1:02:03 over it. */
export function fmtElapsed(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

/** Percent as the pane prints it: "62 %". */
export function fmtPercent(percent: number): string {
  return `${Math.round(clamp01(percent / 100) * 100)} %`
}

/** Number of code points (columns for width-1 text). */
export function width(text: string): number {
  let n = 0
  for (const _ of text) n++
  return n
}

/** Cut to `width` code points with a trailing ellipsis when cut. */
export function truncate(text: string, max: number): string {
  if (max <= 0) return ''
  const cps = Array.from(text)
  if (cps.length <= max) return text
  if (max === 1) return '…'
  return `${cps.slice(0, max - 1).join('')}…`
}

/** Pad on the right to `max` code points (never cuts). */
export function padEnd(text: string, max: number, fill = ' '): string {
  const w = width(text)
  return w >= max ? text : text + fill.repeat(max - w)
}

/** Pad on the left to `max` code points (never cuts). */
export function padStart(text: string, max: number, fill = ' '): string {
  const w = width(text)
  return w >= max ? text : fill.repeat(max - w) + text
}

/** Truncate then pad: a fixed-width column. */
export function fit(text: string, max: number): string {
  return padEnd(truncate(text, max), max)
}

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0
  return n < 0 ? 0 : n > 1 ? 1 : n
}

function trimZero(s: string): string {
  return s.endsWith('.0') ? s.slice(0, -2) : s
}
