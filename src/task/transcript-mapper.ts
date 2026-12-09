import type { ServerNotification, ThreadItem } from '../codex/protocol'
import type { Turn } from '../registry/types'
import type { TranscriptAppend, TranscriptItem } from '../supervisor/transcript-protocol'

export type TranscriptSnapshot = { frame: TranscriptItem; complete: boolean }
export type TranscriptEvent = TranscriptSnapshot | { frame: TranscriptAppend }

export function turnSnapshot(record: Turn): TranscriptSnapshot {
  const complete = record.endedAt !== null
  return {
    complete,
    frame: {
      type: 'item', id: `turn:${record.n}`, turn: record.n, kind: 'turn', turnKind: record.kind,
      prompt: record.prompt, startedAt: record.startedAt, endedAt: record.endedAt,
      outcome: complete ? record.outcome : null,
      ...(complete && record.interruptCause ? { interruptCause: record.interruptCause } : {}),
      ...(complete && record.failureCause ? { failureCause: record.failureCause } : {}),
      ...(complete && record.failureMessage ? { failureMessage: record.failureMessage } : {}),
      finalMessage: complete ? record.finalMessage : null,
      preTurnCommit: record.preTurnCommit, commit: complete ? record.commit : null,
    },
  }
}

export function codexItem(turn: number, item: ThreadItem, complete?: boolean): TranscriptSnapshot | null {
  const base = { type: 'item' as const, turn, id: item.id }
  switch (item.type) {
    case 'agentMessage':
      return { frame: { ...base, kind: 'message', text: item.text }, complete: complete ?? true }
    case 'commandExecution':
      return {
        frame: {
          ...base, kind: 'command', command: item.command, cwd: item.cwd, status: item.status,
          exitCode: item.exitCode, output: item.aggregatedOutput ?? '',
        },
        complete: complete ?? item.status !== 'inProgress',
      }
    default:
      return null
  }
}

export function codexNotification(turn: number, notification: ServerNotification): TranscriptEvent | null {
  switch (notification.method) {
    case 'item/started':
    case 'item/completed':
      return codexItem(turn, notification.params.item, notification.method === 'item/completed')
    case 'item/agentMessage/delta':
    case 'item/commandExecution/outputDelta': {
      const { itemId, delta } = notification.params
      const field = notification.method === 'item/agentMessage/delta' ? 'text' : 'output'
      return { frame: { type: 'append', id: itemId, turn, field, text: delta } }
    }
    default:
      return null
  }
}

export function appendToSnapshot(snapshot: TranscriptSnapshot, append: TranscriptAppend): TranscriptSnapshot {
  const { frame } = snapshot
  if (frame.kind === 'message' && append.field === 'text') return { ...snapshot, frame: { ...frame, text: frame.text + append.text } }
  if (frame.kind === 'command' && append.field === 'output') return { ...snapshot, frame: { ...frame, output: frame.output + append.text } }
  return snapshot
}
