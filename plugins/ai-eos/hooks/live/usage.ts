// Tokens and cost: accumulate `turn.complete` usage per subagent, attribute it to tasks through
// their agent_id, total the workflow and its phases, and serialise usage.json for the engine
// (`aieos report timing --tokens` and the archive read it). Pure functions; the module writes the file.
import { EMPTY_USAGE } from './contract'
import type { AgentUsage, Board, Usage } from './contract'
import { addUsage, cloneBoard } from './model'

export type TurnUsageInput = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type SessionSnapshot = {
  costUsd: number | null
  contextPercent: number | null
  rateLimits: { name: string; usedPercent: number; resetsAt: number | null }[]
}

/** The key the main loop's turns accumulate under. */
export const MAIN_AGENT = 'main'

/** A new record with one turn's usage added under its agent (`main` for the main loop). */
export function addTurnUsage(record: Record<string, AgentUsage>, agentId: string | null, usage: TurnUsageInput, model: string | null): Record<string, AgentUsage> {
  const key = agentId || MAIN_AGENT
  const prev = record[key] ?? { ...EMPTY_USAGE, model: null }
  const next: AgentUsage = {
    ...addUsage(prev, {
      input_tokens: n(usage.input_tokens),
      output_tokens: n(usage.output_tokens),
      cache_read_input_tokens: n(usage.cache_read_input_tokens),
      cache_creation_input_tokens: n(usage.cache_creation_input_tokens),
      cost_usd: 0,
      turns: 1,
    }),
    model: model ?? prev.model,
  }
  return { ...record, [key]: next }
}

/** All tokens of a usage, the share a task's cost estimate is proportional to. */
export function totalTokens(u: Usage): number {
  return u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
}

/**
 * Distribute the record over the board. Per task: the usage of its agent_id. Workflow: the sum of
 * every record. Cost: the session's `/cost` total is authoritative for the workflow; a task's cost
 * is an estimate, the workflow cost times that task's share of all tokens (the API prices models
 * and cache tiers differently, so the split is proportional, not exact). The workflow delta since
 * the last attribution is booked to the phase the board is in. Context fill and rate limits are
 * copied from the session snapshot.
 */
export function attributeUsage(board: Board, record: Record<string, AgentUsage>, session: SessionSnapshot): Board {
  const b = cloneBoard(board)
  let workflow: Usage = { ...EMPTY_USAGE }
  for (const u of Object.values(record)) workflow = addUsage(workflow, u)
  const cost = session.costUsd !== null && Number.isFinite(session.costUsd) ? Math.max(0, session.costUsd) : b.usage.workflow.cost_usd
  workflow.cost_usd = cost
  const all = totalTokens(workflow)
  for (const row of b.tasks) {
    const u = row.agent_id ? record[row.agent_id] : undefined
    if (!u) { row.usage = { ...EMPTY_USAGE }; continue }
    const share = all > 0 ? totalTokens(u) / all : 0
    row.usage = {
      input_tokens: u.input_tokens, output_tokens: u.output_tokens,
      cache_read_input_tokens: u.cache_read_input_tokens, cache_creation_input_tokens: u.cache_creation_input_tokens,
      cost_usd: round6(cost * share), turns: u.turns,
    }
  }
  const prev = b.usage.workflow
  const delta: Usage = {
    input_tokens: Math.max(0, workflow.input_tokens - prev.input_tokens),
    output_tokens: Math.max(0, workflow.output_tokens - prev.output_tokens),
    cache_read_input_tokens: Math.max(0, workflow.cache_read_input_tokens - prev.cache_read_input_tokens),
    cache_creation_input_tokens: Math.max(0, workflow.cache_creation_input_tokens - prev.cache_creation_input_tokens),
    cost_usd: Math.max(0, workflow.cost_usd - prev.cost_usd),
    turns: Math.max(0, workflow.turns - prev.turns),
  }
  if (totalTokens(delta) > 0 || delta.cost_usd > 0 || delta.turns > 0) {
    const phase = b.state ?? 'none'
    b.usage.by_phase[phase] = addUsage(b.usage.by_phase[phase] ?? EMPTY_USAGE, delta)
  }
  b.usage.workflow = workflow
  b.context_percent = session.contextPercent !== null && Number.isFinite(session.contextPercent) ? session.contextPercent : b.context_percent
  b.rate_limits = session.rateLimits.map((r) => ({ name: r.name, used_percent: r.usedPercent, resets_at: r.resetsAt }))
  return b
}

/** The text of engineering/.ai-eos/usage.json: what `aieos report timing --tokens` reads. */
export function usageFileText(board: Board, record: Record<string, AgentUsage>): string {
  const by_task: Record<string, Usage> = {}
  for (const t of board.tasks) by_task[t.task_id] = t.usage
  const by_agent: Record<string, AgentUsage> = {}
  for (const k of Object.keys(record).sort()) {
    const usage = record[k]
    if (usage !== undefined) by_agent[k] = usage
  }
  return `${JSON.stringify({
    workflow: board.usage.workflow,
    by_phase: board.usage.by_phase,
    by_task,
    by_agent,
    updated_at: new Date(board.updated_at || 0).toISOString(),
  }, null, 2)}\n`
}

function n(v: number | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6
}
