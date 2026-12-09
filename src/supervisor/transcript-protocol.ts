import type { Turn, TurnKind, TurnOutcome } from '../registry/types'

export type TranscriptParams = { task: string }

export type TranscriptItem = { type: 'item'; id: string; turn: number } & (
  | {
      kind: 'turn'
      turnKind: TurnKind
      prompt: string
      startedAt: string
      endedAt: string | null
      outcome: TurnOutcome | null
      interruptCause?: Turn['interruptCause']
      failureCause?: Turn['failureCause']
      failureMessage?: string
      finalMessage: string | null
      preTurnCommit: string | null
      commit: string | null
    }
  | { kind: 'message'; text: string }
  | {
      kind: 'command'
      command: string
      cwd: string
      status: 'inProgress' | 'completed' | 'failed' | 'declined'
      exitCode: number | null
      output: string
    }
)

export type TranscriptAppend = { type: 'append'; id: string; turn: number; field: 'text' | 'output'; text: string }
export type TranscriptEnd = { type: 'end'; reason: 'cleaned-up' | 'failed' }

export type TranscriptPayload =
  | TranscriptItem
  | TranscriptAppend
  | TranscriptEnd
  | { type: 'hello'; v: 1; task: string }
  | { type: 'live' }
  | { type: 'gap' }
  | { type: 'unavailable'; reason: 'supervisor-outdated' }
  | { type: 'error'; code: string; message: string }

export type TranscriptFrame = TranscriptPayload & { seq: number }
