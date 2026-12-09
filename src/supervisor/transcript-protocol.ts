import type { Actor, Turn, TurnKind, TurnOutcome } from '../registry/types'

export type TranscriptRange = { from: number; to: number }
export type TranscriptParams = { task: string; follow?: boolean; turns?: TranscriptRange }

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
  | { kind: 'reasoning'; summary: string }
  | { kind: 'fileChange'; changes: { path: string; kind: { type: 'add' | 'delete' } | { type: 'update'; move_path: string | null }; diff: string }[] }
  | { kind: 'plan'; steps: { step: string; status: 'pending' | 'inProgress' | 'completed' }[] }
  | { kind: 'ask'; question: string; reply: string | null; repliedBy: Actor | null }
  | { kind: 'notify'; message: string }
  | { kind: 'steer'; text: string; by: Actor }
  | { kind: 'other'; label: string }
  | {
      kind: 'command'
      command: string
      cwd: string
      status: 'inProgress' | 'completed' | 'failed' | 'declined'
      exitCode: number | null
      output: string
      /** UTF-8 bytes evicted from the front of live output. Backfill preserves Codex's saved
       * middle-truncated output as-is, with both cut counts set to zero. */
      outputBytesCut: number
      /** Newline characters among the evicted bytes; cutting only part of a line adds zero. */
      outputLinesCut: number
    }
)

export type TranscriptAppend = { type: 'append'; id: string; turn: number; field: 'text' | 'summary' | 'output'; text: string }

export function appendItemText(item: TranscriptItem, { field, text }: TranscriptAppend): boolean {
  if (item.kind === 'message' && field === 'text') item.text += text
  else if (item.kind === 'reasoning' && field === 'summary') item.summary += text
  else if (item.kind === 'command' && field === 'output') item.output += text
  else return false
  return true
}

export type TranscriptEnd = { type: 'end'; reason: 'cleaned-up' | 'failed' }

export type TranscriptPayload =
  | TranscriptItem
  | TranscriptAppend
  | TranscriptEnd
  | { type: 'hello'; v: 1; task: string }
  | { type: 'live' }
  | { type: 'gap' }
  | { type: 'overflow'; ids: string[] }
  | { type: 'unavailable'; reason: 'supervisor-outdated' }
  | { type: 'error'; code: string; message: string }

export type TranscriptFrame = TranscriptPayload & { seq: number }
