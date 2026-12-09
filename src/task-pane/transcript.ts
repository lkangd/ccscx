import type { EngineInterface } from 'claude-code'
import type { TranscriptAppend, TranscriptFrame, TranscriptItem } from '../supervisor/transcript-protocol'
import { TurnDiffs } from './turn-diff'

const maxBytes = 16 * 1024 * 1024

type Entry = { item: TranscriptItem; bytes: number }
type TurnSnapshot = Extract<TranscriptItem, { kind: 'turn' }>
export type OutputItem = Exclude<TranscriptItem, TurnSnapshot>

function bytes(text: string) {
  let count = 0
  for (const character of text) {
    const point = character.codePointAt(0)!
    count += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4
  }
  return count
}

export class TaskTranscript {
  readonly folded = new Set<number>()
  readonly diffs = new TurnDiffs()
  readonly turns = new Map<number, Map<string, Entry>>()
  loading = true
  refusal?: string
  evictedItems = 0
  private evictedThrough = 0
  private size = 0
  private accepted = false

  constructor(readonly task: string) {}

  read(line: string) {
    let frame: TranscriptFrame
    try {
      frame = JSON.parse(line)
    } catch {
      return false
    }
    if (frame?.type === 'hello') {
      if (frame.v !== 1) {
        this.refusal = `Unsupported transcript version: ${String(frame.v)}`
        this.loading = false
        return true
      }
      this.accepted = frame.task === this.task
    } else if (this.accepted) {
      switch (frame?.type) {
        case 'live': this.loading = false; break
        case 'gap': this.accepted = false; break
        case 'item': this.replace(frame); break
        case 'append': this.append(frame); break
        case 'end': return true
      }
    }
    return false
  }

  private replace(item: TranscriptItem) {
    if (item.turn <= this.evictedThrough) return
    let turn = this.turns.get(item.turn)
    if (!turn) this.turns.set(item.turn, turn = new Map())
    const previous = turn.get(item.id)
    if (previous?.item.kind === 'command' && previous.item.status !== 'inProgress'
      && item.kind === 'command' && item.status === 'inProgress') return
    const size = bytes(JSON.stringify(item))
    turn.set(item.id, { item, bytes: size })
    this.size += size - (previous?.bytes ?? 0)
    this.evict()
  }

  private append(frame: TranscriptAppend) {
    const entry = this.turns.get(frame.turn)?.get(frame.id)
    if (!entry) return
    const item = entry.item
    if (item.kind === 'message' && frame.field === 'text') item.text += frame.text
    else if (item.kind === 'reasoning' && frame.field === 'summary') item.summary += frame.text
    else if (item.kind === 'command' && item.status === 'inProgress' && frame.field === 'output') item.output += frame.text
    else return
    const size = bytes(JSON.stringify(frame.text)) - 2
    entry.bytes += size
    this.size += size
    this.evict()
  }

  private evict() {
    while (this.size > maxBytes) {
      let oldest = Infinity
      for (const turn of this.turns.keys()) oldest = Math.min(oldest, turn)
      const entries = this.turns.get(oldest)!
      for (const entry of entries.values()) {
        this.size -= entry.bytes
        if (entry.item.kind !== 'turn') this.evictedItems++
      }
      this.turns.delete(oldest)
      this.evictedThrough = oldest
    }
  }

  items(turn: number) {
    const items: OutputItem[] = []
    let header: TurnSnapshot | undefined
    for (const { item } of this.turns.get(turn)?.values() ?? []) {
      if (item.kind === 'turn') header = item
      else items.push(item)
    }
    return { header, items }
  }
}

type SpawnStream = ReturnType<EngineInterface['process']['spawn']>
type Spawn = (task: string) => SpawnStream

async function readStdout(stream: SpawnStream, transcript: TaskTranscript, changed: () => Promise<void>, current: () => boolean) {
  let pending = ''
  let skipping = false
  for await (const { stream: pipe, text } of stream) {
    if (!current()) break
    if (pipe !== 'stdout') continue
    let stop = false
    let delivered = false
    let offset = 0
    for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n', offset)) {
      if (!skipping && pending.length + newline - offset <= maxBytes) {
        stop = transcript.read(pending + text.slice(offset, newline))
        delivered = true
      }
      pending = ''
      skipping = false
      offset = newline + 1
      if (stop) break
    }
    if (!stop && !skipping && pending.length + text.length - offset <= maxBytes) pending += text.slice(offset)
    else {
      pending = ''
      skipping = true
    }
    if (delivered) await changed().catch(() => undefined)
    if (stop || !current()) break
  }
}

export class TranscriptFollower {
  transcript?: TaskTranscript
  private child?: { stop(): void }

  select(task: string | undefined, spawn: Spawn, changed: () => Promise<void>) {
    if (this.transcript?.task === task) return
    this.transcript = task ? new TaskTranscript(task) : undefined
    if (this.child) this.child.stop()
    else this.start(spawn, changed)
  }

  stop() {
    this.transcript = undefined
    this.child?.stop()
  }

  private start(spawn: Spawn, changed: () => Promise<void>) {
    const transcript = this.transcript
    if (!transcript) return
    const stream = spawn(transcript.task)
    let stopping: Promise<unknown> | undefined
    this.child = { stop: () => { stopping ??= stream.return({ code: null, signal: 'SIGTERM' }).catch(() => undefined) } }
    const current = () => this.transcript === transcript
    void stream.result.catch(() => undefined)
    void readStdout(stream, transcript, changed, current).catch(() => undefined).then(async () => {
      await stopping
      this.child = undefined
      if (!current()) this.start(spawn, changed)
    })
  }
}
