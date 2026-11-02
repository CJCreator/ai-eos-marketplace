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

/** A coarse duration in whole minutes, rounded up: 38m, 1h10m, 2h; under a minute <1m; 0 is 0m. */
export function fmtMinutes(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  if (ms < 60_000) return '<1m'
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, '0')}m`
}

/**
 * The band's ETA: `done` at 100 %, `~38m left` while the engine's remaining time is known (counted
 * down from `eta_at` to `now`, never below "<1m" before 100 %), null when it is unknown.
 */
export function fmtEta(progress: { percent: number; eta_ms?: number | null; eta_at?: number }, now: number): string | null {
  if (progress.percent >= 100) return 'done'
  const eta = progress.eta_ms
  if (typeof eta !== 'number' || !Number.isFinite(eta) || eta < 0) return null
  const since = progress.eta_at && progress.eta_at > 0 && now > progress.eta_at ? now - progress.eta_at : 0
  const left = Math.max(1, eta - since)
  return `~${fmtMinutes(left)} left`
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
