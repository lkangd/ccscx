// Read-only observer subscriptions (spec §2.3): `ccscx tail --follow` calls `observe`, and from
// then on its connection gets a `progress` notification for each change to a Task it watches:
// the events a Registry write added (taskEvents), and the Progress deltas of a running Turn. MCP
// servers never observe, and observing owns nothing.
import { CcscxError } from '../core/errors'
import type { ProgressSnapshot, TaskDoc } from '../registry/types'
import type { Connection, Supervisor } from '../supervisor/supervisor'
import { eventKeys, newEvents, progressEvents, recentEvents, type TaskEvent } from './events'
import { unknownTask } from './status'

export type ObserveParams = { task?: string }

/** The `progress` notification. The first one per Task after `observe` is its recent history. */
export type ProgressNotification = { task: string; status: TaskDoc['status']; events: TaskEvent[] }

type Observer = { conn: Connection; task: string | null }

export class Observers {
  private observers = new Map<number, Observer>()
  /** Per Task, the events already sent: the baseline of the next write. Kept only while someone observes. */
  private seen = new Map<string, { keys: Set<string>; status: TaskDoc['status'] }>()

  constructor(
    private sup: Supervisor,
    private docs: { doc(id: string): TaskDoc | null; all(): TaskDoc[] },
  ) {}

  /** `observe {task?}`: history now, as notifications, then every change. Without a task, every Task. */
  observe(p: ObserveParams, conn: Connection): { observing: string[] } {
    if (p.task !== undefined && typeof p.task !== 'string') throw new CcscxError('bad-params', 'task must be a Task id')
    const docs = p.task ? [this.docs.doc(p.task) ?? throwUnknown(p.task)] : this.docs.all().filter((d) => d.status !== 'cleaned-up')
    this.observers.set(conn.id, { conn, task: p.task ?? null })
    for (const doc of docs) {
      const seen = this.seen.get(doc.id)
      // A baseline is the last write sent to the others; anything newer goes out to everyone next.
      if (!seen) this.seen.set(doc.id, { keys: eventKeys(doc), status: doc.status })
      conn.notify('progress', { task: doc.id, status: doc.status, events: recentEvents(doc) } satisfies ProgressNotification)
    }
    return { observing: docs.map((d) => d.id) }
  }

  /** After every Registry write of a Task. */
  written(doc: TaskDoc): void {
    if (!this.watching(doc.id)) return
    const seen = this.seen.get(doc.id)
    const events = seen ? newEvents(seen.keys, doc) : recentEvents(doc)
    if (seen && !events.length && seen.status === doc.status) return
    this.seen.set(doc.id, { keys: eventKeys(doc), status: doc.status })
    this.send(doc, events)
  }

  /** After a notification changed a running Turn's Progress. `before` is a copy from just before. */
  progressed(doc: TaskDoc, before: ProgressSnapshot | null, at: string): void {
    if (!doc.progress) return
    const events = progressEvents(doc.id, before, doc.progress, at)
    if (events.length) this.send(doc, events)
  }

  /** Whether anyone watches this Task, so callers can skip the copy `progressed` needs. */
  watching(id: string): boolean {
    this.prune()
    for (const o of this.observers.values()) if (o.task === null || o.task === id) return true
    return false
  }

  private send(doc: TaskDoc, events: TaskEvent[]): void {
    const n: ProgressNotification = { task: doc.id, status: doc.status, events }
    for (const o of this.observers.values()) if (o.task === null || o.task === doc.id) o.conn.notify('progress', n)
  }

  /** Drops observers whose connection has gone. */
  private prune(): void {
    if (!this.observers.size) return
    const up = new Set(this.sup.connections().map((c) => c.id))
    for (const id of this.observers.keys()) if (!up.has(id)) this.observers.delete(id)
    if (!this.observers.size) this.seen.clear()
  }
}

function throwUnknown(id: string): never {
  throw unknownTask(id)
}
