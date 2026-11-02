// The atoms of the AI-EOS live view: the values every drawing reads (a write redraws the readers).
// Declared in types/index.d.ts under PluginState['ai-eos']; each carries a shape tag so a value an
// earlier version stored is read as the initial after a reload.
//
// `claude plugin validate` reads each `read`/`update` call's source statically and accepts only an
// atom written in a const OF THE SAME FILE, so register.tsx, pane.tsx, band.tsx and cards.tsx each
// declare the atoms they read with `atom(...)` from the shapes and initials exported here (an atom is a
// pure description: two declarations of one key are the same value). The ones below are the canonical
// forms, for tests and for any file that needs no scan.
//
// The live config is a module-level holder: read from disk at session.start, never drawn from directly,
// so a reload losing it costs one re-read, nothing drawn.
import { atom } from 'claude-code'

import { DEFAULT_LIVE_CONFIG, EMPTY_BOARD } from './contract'
import type { AgentUsage, Board, LiveConfig, Motion } from './contract'

export const BOARD_SHAPE = 'board-1'
export const MOTION_SHAPE = 'motion-1'
export const USAGE_SHAPE = 'usage-1'
export const PANE_SHAPE = 'pane-1'

export const INITIAL_BOARD: Board = EMPTY_BOARD
export const INITIAL_MOTION: Motion = { now: 0, frame: 0, running: false }
export const INITIAL_USAGE: Record<string, AgentUsage> = {}
export const INITIAL_PANE_CLOSED = false

/** The whole board: what the pane, band, cards and status line draw. */
export const board = atom({ plugin: 'ai-eos', key: 'board' } as const, INITIAL_BOARD, { shape: BOARD_SHAPE })

/** The frame clock: advanced by the timer in register.tsx only while something moves. */
export const motion = atom({ plugin: 'ai-eos', key: 'motion' } as const, INITIAL_MOTION, { shape: MOTION_SHAPE })

/** Usage per subagent id, accumulated from turn.complete until a task claims it. */
export const agentUsage = atom({ plugin: 'ai-eos', key: 'agentUsage' } as const, INITIAL_USAGE, { shape: USAGE_SHAPE })

/** True once the person closed the pane this session: it is not reopened on the next event. */
export const paneClosed = atom({ plugin: 'ai-eos', key: 'paneClosed' } as const, INITIAL_PANE_CLOSED as boolean, { shape: PANE_SHAPE })

let config: LiveConfig = { ...DEFAULT_LIVE_CONFIG }

export function getConfig(): LiveConfig {
  return config
}

export function setConfig(next: Partial<LiveConfig> | null | undefined): LiveConfig {
  config = { ...DEFAULT_LIVE_CONFIG, ...(next ?? {}) }
  return config
}
