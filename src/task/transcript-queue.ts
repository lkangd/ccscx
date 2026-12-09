import type { TranscriptEnd, TranscriptPayload } from '../supervisor/transcript-protocol'
import type { TranscriptDelta, TranscriptEvent } from './transcript-mapper'

type Overflow = { type: 'overflow'; lost: Map<string, string> }
export type Buffered = TranscriptEvent | TranscriptEnd | Overflow
type Entry = { event: Buffered; bytes: number }

export const TRANSCRIPT_QUEUE_LIMIT = 1024 * 1024
export const itemKey = (frame: TranscriptEvent['frame']): string => `${frame.turn}:${frame.id}`
const isDelta = (event: Buffered): event is TranscriptDelta => 'frame' in event && !('complete' in event)
const deltaKey = ({ frame }: TranscriptDelta): string => `${itemKey(frame)}:${frame.field}`
const isOverflow = (event: Buffered): event is Overflow => !('frame' in event) && event.type === 'overflow'
export const frameBytes = (frame: TranscriptPayload): number =>
  Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', method: 'transcript', params: { ...frame, seq: Number.MAX_SAFE_INTEGER } })) + 1

export function payload(event: Buffered): TranscriptPayload {
  if (isOverflow(event)) return { type: 'overflow', ids: [...new Set(event.lost.values())] }
  return isDelta(event) ? event.replacement ?? event.frame : 'frame' in event ? event.frame : event
}

export class TranscriptQueue {
  private entries: Entry[] = []
  private batch = new Map<string, Entry>()
  private bytes = 0

  get batching(): boolean { return this.batch.size > 0 }
  get empty(): boolean { return this.entries.length === 0 }

  *events(): Iterable<Buffered> {
    for (const entry of this.entries) yield entry.event
  }

  push(event: Buffered, capacity: number): boolean {
    if (!isDelta(event)) {
      this.flushBatch()
      const bytes = frameBytes(payload(event))
      if (!this.fit(capacity - bytes)) return false
      this.add(event, bytes)
      return true
    }
    if (!event.frame.text && !event.replacement) return true
    const key = deltaKey(event)
    const previous = this.batch.get(key)
    if (!previous) {
      this.batch.set(key, this.add(event, frameBytes(payload(event))))
    } else {
      const prior = previous.event as TranscriptDelta
      const bytes = event.replacement ? frameBytes(event.replacement)
        : previous.bytes + Buffer.byteLength(JSON.stringify(event.frame.text)) - 2
      this.bytes += bytes - previous.bytes
      previous.bytes = bytes
      previous.event = event.replacement ? event : {
        frame: { ...prior.frame, text: prior.frame.text + event.frame.text },
      }
    }
    if (this.fit(capacity)) return true
    this.entries = this.entries.filter((entry) => {
      if (!isOverflow(entry.event)) return true
      this.bytes -= entry.bytes
      return false
    })
    return false
  }

  fit(capacity: number): boolean {
    if (this.bytes <= capacity) return true
    const lost = new Map<string, string>()
    let marker: number | undefined
    const kept: Entry[] = []
    for (const entry of this.entries) {
      const { event } = entry
      if (isDelta(event)) {
        marker ??= kept.length
        lost.set(itemKey(event.frame), event.frame.id)
      } else if (isOverflow(event)) {
        marker ??= kept.length
        for (const [key, id] of event.lost) lost.set(key, id)
      } else {
        kept.push(entry)
        continue
      }
      this.bytes -= entry.bytes
    }
    this.flushBatch()
    this.entries = kept
    if (marker !== undefined) {
      const event: Overflow = { type: 'overflow', lost }
      const bytes = frameBytes(payload(event))
      kept.splice(marker, 0, { event, bytes })
      this.bytes += bytes
    }
    return this.bytes <= capacity
  }

  flushBatch(): void { this.batch.clear() }

  shift(): Buffered | undefined {
    const first = this.entries[0]
    if (!first || (isDelta(first.event) && this.batch.get(deltaKey(first.event)) === first)) return
    this.entries.shift()
    this.bytes -= first.bytes
    return first.event
  }

  private add(event: Buffered, bytes: number): Entry {
    const entry = { event, bytes }
    this.entries.push(entry)
    this.bytes += entry.bytes
    return entry
  }
}
