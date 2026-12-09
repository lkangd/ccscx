import type { ServerNotification, ThreadItem } from '../codex/protocol'
import type { ThreadItemEntry } from '../codex/generated/v2/ThreadItemEntry'
import type { AskRecord, NotifyRecord, Turn } from '../registry/types'
import type { TranscriptAppend, TranscriptItem } from '../supervisor/transcript-protocol'

export type TranscriptSnapshot = { frame: TranscriptItem; complete: boolean; at?: number | null }
type CommandFrame = Extract<TranscriptItem, { kind: 'command' }>
type OutputCut = Pick<CommandFrame, 'outputBytesCut' | 'outputLinesCut'>
export type TranscriptDelta = { frame: TranscriptAppend; replacement?: CommandFrame }
export type TranscriptEvent = TranscriptSnapshot | TranscriptDelta

const COMMAND_OUTPUT_LIMIT = 64 * 1024

function capOutput(output: string, { outputBytesCut, outputLinesCut }: OutputCut = {
  outputBytesCut: 0, outputLinesCut: 0,
}): Pick<CommandFrame, 'output'> & OutputCut {
  const total = Buffer.byteLength(output)
  if (total <= COMMAND_OUTPUT_LIMIT) return { output, outputBytesCut, outputLinesCut }
  const bytes = Buffer.from(output.slice(-COMMAND_OUTPUT_LIMIT - 1))
  let start = bytes.length - COMMAND_OUTPUT_LIMIT
  while ((bytes[start]! & 0xc0) === 0x80) start++
  const retained = bytes.toString('utf8', start)
  const cutAt = output.length - retained.length
  for (let newline = output.indexOf('\n'); newline >= 0 && newline < cutAt; newline = output.indexOf('\n', newline + 1)) outputLinesCut++
  return { output: retained, outputBytesCut: outputBytesCut + total - (bytes.length - start), outputLinesCut }
}

export function completeSnapshot(event: TranscriptSnapshot, previous: TranscriptSnapshot | undefined): TranscriptSnapshot {
  const { frame } = event
  const active = previous?.frame
  if (event.complete && frame.kind === 'command' && active?.kind === 'command' && active.outputBytesCut > frame.outputBytesCut) {
    const { output, outputBytesCut, outputLinesCut } = active
    return { ...event, frame: { ...frame, output, outputBytesCut, outputLinesCut } }
  }
  return event
}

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

export function askSnapshot(ask: AskRecord): TranscriptSnapshot {
  return {
    complete: ask.state !== 'open', at: Date.parse(ask.askedAt),
    frame: { type: 'item', id: `ask:${ask.id}`, turn: ask.turn, kind: 'ask', question: ask.question, reply: ask.reply ?? null, repliedBy: ask.repliedBy ?? null },
  }
}

export function notifySnapshot(turn: number, index: number, note: NotifyRecord): TranscriptSnapshot {
  return {
    complete: true, at: Date.parse(note.at),
    frame: { type: 'item', id: `notify:${turn}:${index}`, turn, kind: 'notify', message: note.message },
  }
}

export function steerSnapshot(turn: number, index: number, steer: Turn['steers'][number]): TranscriptSnapshot {
  return {
    complete: true, at: Date.parse(steer.at),
    frame: { type: 'item', id: `steer:${turn}:${index}`, turn, kind: 'steer', text: steer.text, by: steer.by },
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

function otherLabel(item: ThreadItem): string {
  switch (item.type) {
    case 'webSearch': return `web search: ${JSON.stringify(oneLine(item.query))}`
    case 'contextCompaction': return 'context compacted'
    case 'mcpToolCall': return `MCP tool: ${oneLine(`${item.server}/${item.tool}`)}`
    case 'dynamicToolCall': return `tool: ${oneLine(item.tool)}`
    default: return oneLine(item.type.replace(/([a-z\d])([A-Z])/g, '$1 $2')).toLowerCase()
  }
}

export function codexItem(turn: number, item: ThreadItem, complete?: boolean): TranscriptSnapshot | null {
  const base = { type: 'item' as const, turn, id: item.id }
  switch (item.type) {
    case 'userMessage':
    case 'plan':
      return null
    case 'agentMessage':
      return { frame: { ...base, kind: 'message', text: item.text }, complete: complete ?? true }
    case 'reasoning':
      return { frame: { ...base, kind: 'reasoning', summary: item.summary.join('\n\n') }, complete: complete ?? true }
    case 'commandExecution':
      return {
        frame: {
          ...base, kind: 'command', command: item.command, cwd: item.cwd, status: item.status,
          exitCode: item.exitCode, ...capOutput(item.aggregatedOutput ?? ''),
        },
        complete: complete ?? item.status !== 'inProgress',
      }
    case 'fileChange':
      return { frame: { ...base, kind: 'fileChange', changes: item.changes }, complete: complete ?? item.status !== 'inProgress' }
    case 'dynamicToolCall':
      if (item.tool === 'ask' || item.tool === 'notify') return null
      break
  }
  return { frame: { ...base, kind: 'other', label: otherLabel(item) }, complete: complete ?? true }
}

export function savedCodexItem(turn: number, { item, startedAtMs, completedAtMs }: ThreadItemEntry): TranscriptSnapshot | null {
  const snapshot = codexItem(turn, item)
  return snapshot && { ...snapshot, at: startedAtMs ?? completedAtMs }
}

export function codexNotification(turn: number, notification: ServerNotification): TranscriptEvent | null {
  switch (notification.method) {
    case 'item/started':
    case 'item/completed': {
      const { item } = notification.params
      const snapshot = codexItem(turn, item, notification.method === 'item/completed')
      const at = notification.method === 'item/started' ? notification.params.startedAtMs : item.startedAtMs ?? notification.params.completedAtMs
      return snapshot && { ...snapshot, at }
    }
    case 'item/agentMessage/delta':
    case 'item/commandExecution/outputDelta':
    case 'item/reasoning/summaryTextDelta': {
      const { itemId, delta } = notification.params
      const field = notification.method === 'item/agentMessage/delta' ? 'text'
        : notification.method === 'item/commandExecution/outputDelta' ? 'output' : 'summary'
      return { frame: { type: 'append', id: itemId, turn, field, text: delta } }
    }
    case 'item/reasoning/summaryPartAdded': {
      const { itemId, summaryIndex } = notification.params
      return summaryIndex === 0 ? null : { frame: { type: 'append', id: itemId, turn, field: 'summary', text: '\n\n' } }
    }
    case 'item/fileChange/patchUpdated': {
      const { itemId, changes } = notification.params
      return { frame: { type: 'item', id: itemId, turn, kind: 'fileChange', changes }, complete: false }
    }
    case 'turn/plan/updated':
      return { frame: { type: 'item', id: `plan:${turn}`, turn, kind: 'plan', steps: notification.params.plan }, complete: false }
    default:
      return null
  }
}

export function appendToSnapshot(snapshot: TranscriptSnapshot, append: TranscriptAppend): TranscriptSnapshot {
  const { frame } = snapshot
  if (frame.kind === 'message' && append.field === 'text') return { ...snapshot, frame: { ...frame, text: frame.text + append.text } }
  if (frame.kind === 'reasoning' && append.field === 'summary') return { ...snapshot, frame: { ...frame, summary: frame.summary + append.text } }
  if (frame.kind === 'command' && append.field === 'output') {
    return { ...snapshot, frame: { ...frame, ...capOutput(frame.output + append.text, frame) } }
  }
  return snapshot
}
