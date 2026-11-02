// Reads the engine's workspace files for the live view: the event log tail, the config, and the
// state file's progress for a cold start. Everything goes through `$.fs`; nothing here throws.
import type { EngineInterface } from 'claude-code'
import {
  APPROVALS_FILE, AUTOPILOT_STATUS_FILE, AUTOPILOT_UNHASHED_KEYS, CONFIG_FILE, DEFAULT_LIVE_CONFIG, INBOX_FILE, DEFAULT_MAX_PARALLEL_AGENTS, DEFAULT_OVERDUE_FACTOR, EVENTS_FILE, STATE_FILE, WORKSPACE_DIR, WORKTREE_POINTER_FILE, WORKTREES_FILE,
} from './contract'
import type { FeatureRow, InboxRow, LiveConfig, LogEvent } from './contract'

/** The reader needs only `$.fs`; typed structurally so tests can hand it a stub. */
export type Reader = { fs: Pick<EngineInterface['fs'], 'read' | 'exists'> }

/** `$.fs.read` refuses over 4 MiB; we keep the last 3 MiB of text so one read stays cheap. */
export const TAIL_CHARS = 3 * 1024 * 1024

/**
 * Events with `seq` greater than `sinceSeq`, in file order. Corrupt lines are skipped; a missing
 * file is an empty log. When the file's highest seq is lower than `sinceSeq` the log was rotated or
 * the workspace archived and re-created, so every event is new: all of them are returned.
 */
export async function readNewEvents($: Reader, sinceSeq: number): Promise<LogEvent[]> {
  let text: string
  try {
    text = await $.fs.read(EVENTS_FILE)
  } catch {
    return []
  }
  return parseEvents(text, sinceSeq)
}

/** The parsing half of readNewEvents, for callers that already hold the text. */
export function parseEvents(text: string, sinceSeq: number): LogEvent[] {
  if (text.length > TAIL_CHARS) {
    const tail = text.slice(text.length - TAIL_CHARS)
    const nl = tail.indexOf('\n')
    text = nl >= 0 ? tail.slice(nl + 1) : tail
  }
  const events: LogEvent[] = []
  let maxSeq = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isEvent(parsed)) continue
    if (parsed.seq > maxSeq) maxSeq = parsed.seq
    events.push(parsed)
  }
  if (maxSeq < sinceSeq) return events
  return events.filter((e) => e.seq > sinceSeq)
}

function isEvent(value: unknown): value is LogEvent {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.type === 'string' && typeof v.seq === 'number' && Number.isFinite(v.seq)
}

/** Whether the project has an AI-EOS workspace (the engine's state file exists). */
export async function hasWorkspace($: Reader): Promise<boolean> {
  try {
    return await $.fs.exists(STATE_FILE)
  } catch {
    return false
  }
}

/** The `live` section of engineering/ai-eos.config.json over the defaults; any error gives the defaults. */
export async function readLiveConfig($: Reader): Promise<LiveConfig> {
  try {
    const text = await $.fs.read(CONFIG_FILE)
    const parsed = JSON.parse(text) as { live?: unknown; max_parallel_agents?: unknown; overdue_factor?: unknown; budget_usd?: unknown }
    const out = mergeLiveConfig(parsed?.live)
    // The enforced cap is top-level since 1.9.0; `live.budget_usd` stays as the fallback.
    if (typeof parsed?.budget_usd === 'number' && Number.isFinite(parsed.budget_usd) && parsed.budget_usd > 0) out.budget_usd = parsed.budget_usd
    out.max_parallel_agents = maxParallelAgents(parsed?.max_parallel_agents)
    out.overdue_factor = overdueFactorOf(parsed?.overdue_factor)
    return out
  } catch {
    return { ...DEFAULT_LIVE_CONFIG }
  }
}

/** The top-level `max_parallel_agents` (a positive integer), else the default. */
export function maxParallelAgents(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : DEFAULT_MAX_PARALLEL_AGENTS
}

/** The top-level `overdue_factor` (a positive number), else the default 2. */
export function overdueFactorOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_OVERDUE_FACTOR
}

/** Validate each key of a `live` object; unknown or ill-typed values keep their default. */
export function mergeLiveConfig(live: unknown): LiveConfig {
  const out: LiveConfig = { ...DEFAULT_LIVE_CONFIG }
  if (!live || typeof live !== 'object') return out
  const v = live as Record<string, unknown>
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled
  if (typeof v.auto_open === 'boolean') out.auto_open = v.auto_open
  if (typeof v.notify === 'boolean') out.notify = v.notify
  if (v.motion === 'full' || v.motion === 'reduced' || v.motion === 'off') out.motion = v.motion
  if (v.cards === 'all' || v.cards === 'milestones' || v.cards === 'off') out.cards = v.cards
  if (typeof v.tick_ms === 'number' && Number.isFinite(v.tick_ms) && v.tick_ms >= 100) out.tick_ms = Math.round(v.tick_ms)
  if (v.budget_usd === null) out.budget_usd = null
  else if (typeof v.budget_usd === 'number' && Number.isFinite(v.budget_usd) && v.budget_usd > 0) out.budget_usd = v.budget_usd
  return out
}

/**
 * `progress` from state.json (the engine writes it), for a cold start before any event arrives.
 * `eta_ms` is the remaining simulated run time (null when the file has none: an older engine).
 */
export async function readProgressFromState($: Reader): Promise<{ percent: number; phase: string; eta_ms: number | null } | null> {
  try {
    const text = await $.fs.read(STATE_FILE)
    const parsed = JSON.parse(text) as { state?: unknown; progress?: { percent?: unknown; phase?: unknown; eta_ms?: unknown } }
    const p = parsed?.progress
    if (!p || typeof p.percent !== 'number' || !Number.isFinite(p.percent)) return null
    const phase = typeof p.phase === 'string' ? p.phase : typeof parsed.state === 'string' ? parsed.state : 'none'
    const eta = typeof p.eta_ms === 'number' && Number.isFinite(p.eta_ms) && p.eta_ms >= 0 ? p.eta_ms : null
    return { percent: Math.max(0, Math.min(100, p.percent)), phase, eta_ms: eta }
  } catch {
    return null
  }
}

/** The workflow's id and state from state.json, for a cold start. */
export async function readStateFromFile($: Reader): Promise<{ workflow_id: string | null; state: string | null } | null> {
  try {
    const text = await $.fs.read(STATE_FILE)
    const parsed = JSON.parse(text) as { workflow_id?: unknown; state?: unknown }
    return {
      workflow_id: typeof parsed.workflow_id === 'string' ? parsed.workflow_id : null,
      state: typeof parsed.state === 'string' ? parsed.state : null,
    }
  } catch {
    return null
  }
}

async function readJsonFile($: Reader, file: string): Promise<unknown> {
  try {
    return JSON.parse(await $.fs.read(file)) as unknown
  } catch {
    return null
  }
}

function rec(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** A checkout's workflow as a feature row, or null when it has none (or another workflow than the registered one). */
async function featureOf($: Reader, name: string, checkout: string, workflowId: string | null): Promise<FeatureRow | null> {
  const s = rec(await readJsonFile($, `${checkout.replace(/[\\/]+$/, '')}/${STATE_FILE}`))
  if (!s) return null
  if (workflowId !== null && s.workflow_id !== workflowId) return null
  const state = typeof s.state === 'string' ? s.state : null
  const p = rec(s.progress)
  const percent = p && typeof p.percent === 'number' && Number.isFinite(p.percent) ? Math.max(0, Math.min(100, p.percent)) : 0
  const decisions = openInboxItems(await readJsonFile($, `${checkout.replace(/[\\/]+$/, '')}/${INBOX_FILE}`)).length
  return { name, state, percent, decisions }
}

/**
 * The other features' workflows (plan Q2): the worktrees in the main checkout's registry, read through
 * absolute paths (a worktree sits beside the project, outside it). Seen from a worktree (its pointer names the
 * main checkout), the worktree itself is left out and the main checkout's own running workflow is added as
 * `main`. A missing, archived or unreadable worktree is left out; any error gives an empty list.
 */
export async function readFeatures($: Reader): Promise<FeatureRow[]> {
  try {
    const pointer = rec(await readJsonFile($, WORKTREE_POINTER_FILE))
    const mainRoot = pointer && typeof pointer.main_root === 'string' ? pointer.main_root.replace(/[\\/]+$/, '') : null
    const self = pointer && typeof pointer.name === 'string' ? pointer.name : null
    const registry = rec(await readJsonFile($, mainRoot === null ? WORKTREES_FILE : `${mainRoot}/${WORKSPACE_DIR}/worktrees.json`))
    const entries = Array.isArray(registry?.worktrees) ? registry.worktrees : []
    const rows: FeatureRow[] = []
    if (mainRoot !== null) {
      const main = await featureOf($, 'main', mainRoot, null)
      if (main && main.state !== null && main.state !== 'DRAFT') rows.push(main)
    }
    for (const raw of entries) {
      const w = rec(raw)
      if (!w || typeof w.name !== 'string' || typeof w.path !== 'string' || w.name === self) continue
      const row = await featureOf($, w.name, w.path, typeof w.workflow_id === 'string' ? w.workflow_id : null)
      if (row) rows.push(row)
    }
    return rows
  } catch {
    return []
  }
}

/** The open items of an inbox.json value, oldest first; anything malformed is left out. */
export function openInboxItems(value: unknown): InboxRow[] {
  const items = rec(value)?.items
  if (!Array.isArray(items)) return []
  const rows: InboxRow[] = []
  for (const raw of items) {
    const it = rec(raw)
    if (!it || typeof it.id !== 'string' || (it.status !== undefined && it.status !== 'open')) continue
    const options = Array.isArray(it.options)
      ? it.options.map(o => (typeof o === 'string' ? o : typeof rec(o)?.id === 'string' ? String(rec(o)?.id) : null)).filter((o): o is string => o !== null)
      : []
    rows.push({
      id: it.id,
      kind: typeof it.kind === 'string' ? it.kind : 'decision',
      summary: typeof it.summary === 'string' ? it.summary : '',
      options,
      recommended: typeof it.recommended === 'string' ? it.recommended : null,
      created_at: typeof it.created_at === 'string' ? it.created_at : null,
    })
  }
  return rows
}

/** The open decisions of engineering/.ai-eos/inbox.json; a missing or unreadable file is an empty inbox. */
export async function readInbox($: Reader): Promise<InboxRow[]> {
  return openInboxItems(await readJsonFile($, INBOX_FILE))
}

/**
 * The developer's latest budget raise for this workflow (an answered `budget` item whose answer carries
 * `raise_usd`, recorded by the prompt hook; scripts/lib/budget.mjs), or null. Items of other workflows are left out.
 */
export function raisedBudget(value: unknown, workflowId: string | null): number | null {
  const items = rec(value)?.items
  if (!Array.isArray(items)) return null
  let best: { at: string; usd: number } | null = null
  for (const raw of items) {
    const it = rec(raw)
    if (!it || it.kind !== 'budget' || it.status !== 'answered') continue
    const wf = rec(it.detail)?.workflow_id ?? it.workflow_id ?? null
    if (workflowId !== null && wf !== workflowId) continue
    const answer = rec(it.answer)
    const usd = answer?.raise_usd
    if (answer?.option !== 'raise' || typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) continue
    const at = typeof answer.at === 'string' ? answer.at : ''
    if (best === null || at >= best.at) best = { at, usd }
  }
  return best?.usd ?? null
}

/** The open decisions and the budget raise, from one read of inbox.json. */
export async function readInboxState($: Reader, workflowId: string | null): Promise<{ open: InboxRow[]; raised_usd: number | null }> {
  const value = await readJsonFile($, INBOX_FILE)
  return { open: openInboxItems(value), raised_usd: raisedBudget(value, workflowId) }
}

/** JSON with every object's keys sorted and no whitespace: the form the policy approval hashes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v === undefined ? null : v)).join(',')}]`
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** The `autopilot` block without the keys the approval does not cover. */
export function hashedPolicy(policy: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(policy)) if (!AUTOPILOT_UNHASHED_KEYS.includes(k)) out[k] = v
  return out
}

export type Sha256 = (text: string) => Promise<string>

/** SHA-256 hex through the environment's crypto.subtle. */
export const sha256Hex: Sha256 = async (text) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Whether the autopilot policy is approved and still valid: null when the config has no `autopilot`
 * block (or `enabled: false`), true when the latest active `autopilot` approval's hash matches the
 * block's canonical JSON, false otherwise. When the hash cannot be computed here, the `valid` flag of
 * autopilot-status.json (written by `aieos autopilot status`) stands in.
 */
export async function readAutopilot($: Reader, hash: Sha256 = sha256Hex): Promise<boolean | null> {
  const config = rec(await readJsonFile($, CONFIG_FILE))
  const policy = rec(config?.autopilot)
  if (!policy || policy.enabled === false) return null
  const approvals = rec(await readJsonFile($, APPROVALS_FILE))?.approvals
  const list = Array.isArray(approvals) ? approvals.map(rec) : []
  let approval: Record<string, unknown> | null = null
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i]
    if (a && a.type === 'autopilot' && a.status === 'active') { approval = a; break }
  }
  if (!approval || typeof approval.artifact_sha256 !== 'string') return false
  try {
    return (await hash(canonicalJson(hashedPolicy(policy)))) === approval.artifact_sha256
  } catch {
    const status = rec(await readJsonFile($, AUTOPILOT_STATUS_FILE))
    return status?.valid === true
  }
}
