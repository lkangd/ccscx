import type { EngineInterface } from 'claude-code'
import { appendItemText, type TranscriptAppend, type TranscriptFrame, type TranscriptItem, type TranscriptRange } from '../supervisor/transcript-protocol'
import { TurnDiffs } from './turn-diff'

const maxBytes = 16 * 1024 * 1024

type Entry = { item: TranscriptItem | Gap; bytes: number; skipped?: boolean }
type TurnSnapshot = Extract<TranscriptItem, { kind: 'turn' }>
type Gap = { kind: 'gap' }
export type OutputItem = (Exclude<TranscriptItem, TurnSnapshot> & { skipped?: boolean }) | Gap
type RetryTarget = { kind: 'live' } | { kind: 'earlier'; range: TranscriptRange }
type Problem = { message: string; retry?: RetryTarget }

function bytes(text: string) {
  let count = 0
  for (const character of text) {
    const point = character.codePointAt(0)!
    count += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4
  }
  return count
}

export class TaskTranscript {
  readonly foldOverrides = new Map<number, boolean>()
  latestTurn = 0
  readonly diffs = new TurnDiffs()
  readonly turns = new Map<number, Map<string | symbol, Entry>>()
  loading = true
  problem?: Problem
  private pendingGap = false
  private readonly evicted = new Map<number, number>()
  private readonly pinned = new Set<number>()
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
    let to = (this.earliest() ?? 1) - 1
    for (const turn of this.evicted.keys()) to = Math.max(to, turn)
    if (to) return { from: 1, to }
  }

  releasePins() {
    this.pinned.clear()
    this.evict()
  }

  revision(turn: number) {
    return this.revisions.get(turn) ?? 0
  }

  get gapBeforeOutput() {
    return this.pendingGap
  }

  fail(message: string, retry?: Problem['retry']) {
    this.problem = { message, retry }
    if (retry?.kind !== 'earlier') this.loading = false
  }

  reader(range?: TranscriptRange) {
    let accepted = false
    return (line: string) => {
      let frame: TranscriptFrame
      try {
        frame = JSON.parse(line)
      } catch {
        return false
      }
      if (frame?.type === 'hello') {
        if (frame.v !== 1) {
          this.fail(`Unsupported transcript version: ${String(frame.v)}`)
          return true
        }
        accepted = frame.task === this.task
      } else if (frame?.type === 'error') {
        this.fail(frame.message, range ? { kind: 'earlier', range } : { kind: 'live' })
        return true
      } else if (frame?.type === 'unavailable' && frame.reason === 'supervisor-outdated') {
        this.fail("Transcript available once this repo's Supervisor restarts (after its running Turns end)")
        return true
      } else if (frame?.type === 'gap' && !range) {
        this.markGap()
        accepted = false
      } else if (accepted) {
        switch (frame?.type) {
          case 'live': if (!range) this.loading = false; break
          case 'item': {
            if (range) {
              if (frame.turn < range.from || frame.turn > range.to) break
              this.pinned.add(frame.turn)
              this.evicted.delete(frame.turn)
            }
            this.replace(frame)
            break
          }
          case 'append': if (!range) this.append(frame); break
          case 'overflow': if (!range) this.skipStreams(frame.ids); break
          case 'end':
            if (!range) this.loading = false
            return true
        }
      }
      return false
    }
  }

  private markGap() {
    this.pendingGap = true
    let latest = 0
    for (const turn of this.turns.keys()) latest = Math.max(latest, turn)
    const entries = this.turns.get(latest)
    if (entries) {
      this.insertGaps(entries)
      this.revisions.set(latest, this.revision(latest) + 1)
      this.evict()
    }
  }

  private insertGaps(entries: Map<string | symbol, Entry>) {
    if (!this.pendingGap) return
    const size = 32
    entries.set(Symbol(), { item: { kind: 'gap' }, bytes: size })
    this.size += size
    this.pendingGap = false
  }

  private skipStreams(ids: readonly string[]) {
    const lost = new Set(ids)
    for (const [turn, entries] of this.turns) {
      for (const id of lost) {
        const entry = entries.get(id)
        const kind = entry?.item.kind
        if (!entry || entry.skipped || (kind !== 'message' && kind !== 'reasoning'
          && !(entry.item.kind === 'command' && entry.item.status === 'inProgress'))) continue
        entry.skipped = true
        this.revisions.set(turn, this.revision(turn) + 1)
      }
    }
  }

  private replace(item: TranscriptItem) {
    this.latestTurn = Math.max(this.latestTurn, item.turn)
    if (this.evicted.has(item.turn)) return
    let turn = this.turns.get(item.turn)
    if (!turn) this.turns.set(item.turn, turn = new Map())
    this.insertGaps(turn)
    const previous = turn.get(item.id)
    if (previous?.item.kind === 'command' && previous.item.status !== 'inProgress'
      && item.kind === 'command' && item.status === 'inProgress') return
    const size = bytes(JSON.stringify(item))
    turn.set(item.id, { item, bytes: size, skipped: previous?.skipped && item.kind === 'command' && item.status === 'inProgress' })
    this.size += size - (previous?.bytes ?? 0)
    this.revisions.set(item.turn, this.revision(item.turn) + 1)
    this.evict()
  }

  private append(frame: TranscriptAppend) {
    const entry = this.turns.get(frame.turn)?.get(frame.id)
    if (!entry || entry.skipped) return
    const item = entry.item
    if (item.kind === 'gap' || (item.kind === 'command' && item.status !== 'inProgress') || !appendItemText(item, frame)) return
    const size = bytes(JSON.stringify(frame.text)) - 2
    entry.bytes += size
    this.size += size
    this.revisions.set(frame.turn, this.revision(frame.turn) + 1)
    this.evict()
  }

  private evict() {
    while (this.size > maxBytes) {
      let oldest = Infinity
      for (const turn of this.turns.keys()) if (!this.pinned.has(turn)) oldest = Math.min(oldest, turn)
      if (oldest === Infinity) break
      const entries = this.turns.get(oldest)!
      let count = 0
      for (const entry of entries.values()) {
        this.size -= entry.bytes
        if (entry.item.kind !== 'turn' && entry.item.kind !== 'gap') count++
      }
      this.turns.delete(oldest)
      this.evicted.set(oldest, count)
      this.revisions.set(oldest, this.revision(oldest) + 1)
    }
  }

  items(turn: number) {
    const items: OutputItem[] = []
    let header: TurnSnapshot | undefined
    for (const { item, skipped } of this.turns.get(turn)?.values() ?? []) {
      if (item.kind === 'turn') header = item
      else items.push(skipped && item.kind !== 'gap' ? { ...item, skipped } : item)
    }
    return { header, items }
  }
}

type SpawnStream = ReturnType<EngineInterface['process']['spawn']>
type Spawn = (task: string) => SpawnStream

async function readStdout(stream: SpawnStream, read: (line: string) => boolean, current: () => boolean,
  stderr: (text: string) => void, changed?: () => Promise<void>) {
  let pending = ''
  let skipping = false
  for await (const { stream: pipe, text } of stream) {
    if (!current()) break
    if (pipe !== 'stdout') {
      stderr(text)
      continue
    }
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
    if (stop) return true
    if (delivered && changed) await changed().catch(() => undefined)
    if (!current()) break
  }
  return false
}

async function childFailure(stream: SpawnStream, read: (line: string) => boolean, current: () => boolean,
  follow: boolean, changed?: () => Promise<void>): Promise<string | undefined> {
  let stderr = ''
  void stream.result.catch(() => undefined)
  try {
    if (await readStdout(stream, read, current, (text) => { stderr = (stderr + text).slice(-2048) }, changed) || !current()) return
    const { code, signal } = await stream.result
    if (!follow && code === 0 && !signal) return
    const reason = signal ?? (code === null ? undefined : `exit ${code}`)
    const headline = `Transcript process exited unexpectedly${reason ? ` (${reason})` : ''}`
    return stderr.trim() ? `${headline}\n${stderr.trim()}` : headline
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export class TranscriptFollower {
  transcript?: TaskTranscript
  private frozen = false
  private child?: { stop(): void }
  private earlier?: SpawnStream

  select(task: string | undefined, spawn: Spawn, changed: () => Promise<void>) {
    if (this.transcript?.task === task) return
    this.stopEarlier()
    this.frozen = false
    this.transcript = task ? new TaskTranscript(task) : undefined
    if (this.child) this.child.stop()
    else this.start(spawn, changed)
  }

  stop() {
    this.stopEarlier()
    this.frozen = false
    this.transcript = undefined
    this.child?.stop()
  }

  freeze() {
    this.frozen = true
    this.transcript?.diffs.freeze()
    this.stopEarlier()
    this.child?.stop()
  }

  retry(transcript: TaskTranscript, spawn: Spawn, changed: () => Promise<void>) {
    if (this.frozen || this.transcript !== transcript || transcript.problem?.retry?.kind !== 'live' || this.child) return
    transcript.problem = undefined
    transcript.loading = true
    this.start(spawn, changed)
  }

  async loadEarlier(transcript: TaskTranscript, range: TranscriptRange, spawn: Spawn) {
    if (this.frozen || this.transcript !== transcript || this.earlier) return
    if (transcript.problem?.retry?.kind === 'earlier') transcript.problem = undefined
    const stream = this.earlier = spawn(transcript.task)
    try {
      const failure = await childFailure(stream, transcript.reader(range), () => this.earlier === stream, false)
      if (failure && this.earlier === stream) transcript.fail(failure, { kind: 'earlier', range })
    } finally {
      if (this.earlier === stream) this.earlier = undefined
    }
  }

  leaveFullView() {
    this.stopEarlier()
    this.transcript?.releasePins()
    if (this.transcript?.problem?.retry?.kind === 'earlier') this.transcript.problem = undefined
  }

  private stopEarlier() {
    if (this.earlier) void this.earlier.return({ code: null, signal: 'SIGTERM' }).catch(() => undefined)
    this.earlier = undefined
  }

  private start(spawn: Spawn, changed: () => Promise<void>) {
    const transcript = this.transcript
    if (!transcript || this.frozen) return
    const stream = spawn(transcript.task)
    let stopping: Promise<unknown> | undefined
    this.child = { stop: () => { stopping ??= stream.return({ code: null, signal: 'SIGTERM' }).catch(() => undefined) } }
    const current = () => this.transcript === transcript && !this.frozen
    void childFailure(stream, transcript.reader(), current, true, changed).then(async (failure) => {
      await stopping
      this.child = undefined
      if (!current()) this.start(spawn, changed)
      else {
        if (failure) transcript.fail(failure, { kind: 'live' })
        await changed().catch(() => undefined)
      }
    })
  }
}
