import type { EngineInterface } from 'claude-code'
import type { TranscriptAppend, TranscriptFrame, TranscriptItem, TranscriptRange } from '../supervisor/transcript-protocol'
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
  private readonly evicted = new Map<number, number>()
  private readonly revisions = new Map<number, number>()
  private size = 0

  constructor(readonly task: string) {}

  get evictedItems() {
    return [...this.evicted.values()].reduce((total, count) => total + count, 0)
  }

  earliest() {
    let oldest = Infinity
    for (const turn of this.turns.keys()) oldest = Math.min(oldest, turn)
    if (oldest < Infinity) return oldest
    let evictedThrough = 0
    for (const turn of this.evicted.keys()) evictedThrough = Math.max(evictedThrough, turn)
    return evictedThrough ? evictedThrough + 1 : undefined
  }

  earlierRange(): TranscriptRange | undefined {
    const earliest = this.earliest()
    if (earliest && earliest > 1) return { from: 1, to: earliest - 1 }
  }

  revision(turn: number) {
    return this.revisions.get(turn) ?? 0
  }

  reader(range?: TranscriptRange) {
    let accepted = false
    const loaded = new Set<number>()
    return (line: string) => {
      let frame: TranscriptFrame
      try {
        frame = JSON.parse(line)
      } catch {
        return false
      }
      if (frame?.type === 'hello') {
        if (frame.v !== 1) {
          if (!range) {
            this.refusal = `Unsupported transcript version: ${String(frame.v)}`
            this.loading = false
          }
          return true
        }
        accepted = frame.task === this.task
      } else if (accepted) {
        switch (frame?.type) {
          case 'live': if (!range) this.loading = false; break
          case 'gap': accepted = false; break
          case 'item': {
            if (range) {
              if (frame.turn < range.from || frame.turn > range.to) break
              if (!loaded.has(frame.turn)) {
                loaded.add(frame.turn)
                this.evicted.delete(frame.turn)
              }
            }
            this.replace(frame)
            break
          }
          case 'append': if (!range) this.append(frame); break
          case 'end': return true
        }
      }
      return false
    }
  }

  private replace(item: TranscriptItem) {
    if (this.evicted.has(item.turn)) return
    let turn = this.turns.get(item.turn)
    if (!turn) this.turns.set(item.turn, turn = new Map())
    const previous = turn.get(item.id)
    if (previous?.item.kind === 'command' && previous.item.status !== 'inProgress'
      && item.kind === 'command' && item.status === 'inProgress') return
    const size = bytes(JSON.stringify(item))
    turn.set(item.id, { item, bytes: size })
    this.size += size - (previous?.bytes ?? 0)
    this.revisions.set(item.turn, this.revision(item.turn) + 1)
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
    this.revisions.set(frame.turn, this.revision(frame.turn) + 1)
    this.evict()
  }

  private evict() {
    while (this.size > maxBytes) {
      let oldest = Infinity
      for (const turn of this.turns.keys()) oldest = Math.min(oldest, turn)
      const entries = this.turns.get(oldest)!
      let count = 0
      for (const entry of entries.values()) {
        this.size -= entry.bytes
        if (entry.item.kind !== 'turn') count++
      }
      this.turns.delete(oldest)
      this.evicted.set(oldest, count)
      this.revisions.set(oldest, this.revision(oldest) + 1)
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

async function readStdout(stream: SpawnStream, read: (line: string) => boolean, current: () => boolean, changed?: () => Promise<void>) {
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
        stop = read(pending + text.slice(offset, newline))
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
    if (delivered && changed) await changed().catch(() => undefined)
    if (stop || !current()) break
  }
}

export class TranscriptFollower {
  transcript?: TaskTranscript
  private child?: { stop(): void }
  private earlier?: SpawnStream

  select(task: string | undefined, spawn: Spawn, changed: () => Promise<void>) {
    if (this.transcript?.task === task) return
    this.stopEarlier()
    this.transcript = task ? new TaskTranscript(task) : undefined
    if (this.child) this.child.stop()
    else this.start(spawn, changed)
  }

  stop() {
    this.stopEarlier()
    this.transcript = undefined
    this.child?.stop()
  }

  async loadEarlier(transcript: TaskTranscript, range: TranscriptRange, spawn: Spawn) {
    if (this.transcript !== transcript || this.earlier) return
    const stream = this.earlier = spawn(transcript.task)
    void stream.result.catch(() => undefined)
    try {
      await readStdout(stream, transcript.reader(range), () => this.earlier === stream)
    } finally {
      if (this.earlier === stream) this.earlier = undefined
    }
  }

  private stopEarlier() {
    if (this.earlier) void this.earlier.return({ code: null, signal: 'SIGTERM' }).catch(() => undefined)
    this.earlier = undefined
  }

  private start(spawn: Spawn, changed: () => Promise<void>) {
    const transcript = this.transcript
    if (!transcript) return
    const stream = spawn(transcript.task)
    let stopping: Promise<unknown> | undefined
    this.child = { stop: () => { stopping ??= stream.return({ code: null, signal: 'SIGTERM' }).catch(() => undefined) } }
    const current = () => this.transcript === transcript
    void stream.result.catch(() => undefined)
    void readStdout(stream, transcript.reader(), current, changed).catch(() => undefined).then(async () => {
      await stopping
      this.child = undefined
      if (!current()) this.start(spawn, changed)
    })
  }
}
