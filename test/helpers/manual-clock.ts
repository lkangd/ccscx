import type { Clock, Timer } from '../../src/core/clock'

type Entry = { id: number; due: number; fn: () => void }

/** A Clock that moves only when a test advances it. */
export class ManualClock implements Clock {
  private t: number
  private seq = 0
  private timers = new Map<number, Entry>()

  constructor(start = Date.parse('2026-01-01T00:00:00Z')) {
    this.t = start
  }

  now(): number {
    return this.t
  }

  setTimeout(fn: () => void, ms: number): Timer {
    const id = ++this.seq
    this.timers.set(id, { id, due: this.t + Math.max(0, ms), fn })
    return { __timer: true, id } as unknown as Timer
  }

  clearTimeout(timer: Timer): void {
    this.timers.delete((timer as unknown as { id: number }).id)
  }

  /** Number of timers not yet fired or cleared. */
  pending(): number {
    return this.timers.size
  }

  /** Moves time forward by `ms`, firing every timer that falls due, in order, synchronously. */
  advance(ms: number): void {
    const target = this.t + ms
    for (let next = this.nextDue(target); next; next = this.nextDue(target)) this.fire(next)
    this.t = target
  }

  /**
   * Like `advance`, but lets pending promise callbacks and I/O callbacks run before and after each
   * timer, so async code can schedule its next timer before time moves on.
   */
  async advanceAsync(ms: number): Promise<void> {
    const target = this.t + ms
    await flush()
    for (let next = this.nextDue(target); next; next = this.nextDue(target)) {
      this.fire(next)
      await flush()
    }
    this.t = target
  }

  private nextDue(target: number): Entry | undefined {
    let best: Entry | undefined
    for (const e of this.timers.values()) if (e.due <= target && (!best || e.due < best.due)) best = e
    return best
  }

  private fire(e: Entry): void {
    this.timers.delete(e.id)
    this.t = e.due
    e.fn()
  }
}

const flush = () => new Promise<void>((r) => setImmediate(r))
