import { CodexRpcError, type CodexConnection } from '../codex/adapter'
import type { ClientResponses, ServerNotification } from '../codex/protocol'
import { CcscxError } from '../core/errors'
import type { TaskDoc } from '../registry/types'
import type { Connection } from '../supervisor/supervisor'
import type { TranscriptEnd, TranscriptFrame, TranscriptParams, TranscriptPayload } from '../supervisor/transcript-protocol'
import { unknownTask } from './status'
import { appendToSnapshot, codexItem, codexNotification, turnSnapshot, type TranscriptEvent, type TranscriptSnapshot } from './transcript-mapper'

type Buffered = TranscriptEvent | TranscriptEnd

type Subscription = {
  conn: Connection
  task: string
  seq: number
  pending: Buffered[] | null
  backfilled: Map<string, boolean>
  latestTurn: TranscriptSnapshot | null
}

const DEFAULT_TURNS = 3
const ITEM_PAGE_SIZE = 25

const endReason = (status: TaskDoc['status']): TranscriptEnd['reason'] | null =>
  status === 'cleaned-up' || status === 'failed' ? status : null

const itemKey = (frame: TranscriptEvent['frame']): string => `${frame.turn}:${frame.id}`

export class Transcripts {
  private subscriptions = new Map<number, Subscription>()
  private activeItems = new Map<string, Map<string, TranscriptSnapshot>>()

  constructor(
    private doc: (task: string) => TaskDoc | null,
    private connection: () => Promise<CodexConnection>,
  ) {}

  async subscribe(params: TranscriptParams, conn: Connection): Promise<void> {
    const { task } = params
    if (typeof task !== 'string' || !task) throw new CcscxError('bad-params', 'task must be a Task id')
    const doc = this.doc(task)
    if (!doc) throw unknownTask(task)
    if (this.subscriptions.has(conn.id)) throw new CcscxError('already-subscribed', 'this connection already follows a Transcript')

    const turns = doc.turns.slice(-DEFAULT_TURNS).map((record) => ({ id: record.codexTurnId, snapshot: turnSnapshot(record) }))
    const activeAtSubscribe = [...this.activeItems.get(task)?.values() ?? []]
    const reason = endReason(doc.status)
    const sub: Subscription = { conn, task, seq: 0, pending: [], backfilled: new Map(), latestTurn: turns.at(-1)?.snapshot ?? null }
    this.subscriptions.set(conn.id, sub)
    void conn.closed.then(() => this.remove(sub))
    this.send(sub, { type: 'hello', v: 1, task })

    try {
      const ids = new Map(turns.flatMap(({ id, snapshot }) => id ? [[id, snapshot.frame.turn] as const] : []))
      const saved = await this.savedItems(sub, doc.codexSessionId, ids)
      if (!this.open(sub)) return

      const pending = sub.pending!
      const startsDuringBackfill = new Set(pending.flatMap((event) => 'complete' in event && !event.complete ? [itemKey(event.frame)] : []))
      for (const { snapshot } of turns) {
        this.backfill(sub, snapshot)
        const items = saved.get(snapshot.frame.turn) ?? new Map<string, TranscriptSnapshot>()
        for (const active of activeAtSubscribe) {
          if (active.frame.turn === snapshot.frame.turn && !items.get(active.frame.id)?.complete) items.set(active.frame.id, active)
        }
        for (const item of items.values()) {
          if (!item.complete && startsDuringBackfill.has(itemKey(item.frame))) continue
          this.backfill(sub, item)
        }
      }

      this.send(sub, { type: 'live' })
      sub.pending = null
      for (const event of pending) {
        this.publish(sub, event)
        if (!this.open(sub)) return
      }
      if (reason) this.end(sub, { type: 'end', reason })
    } catch (error) {
      if (!this.open(sub)) return
      this.send(sub, {
        type: 'error', code: error instanceof CcscxError ? error.code : 'transcript-backfill',
        message: error instanceof Error ? error.message : String(error),
      })
      this.remove(sub)
    }
  }

  notification(task: string, turn: number, notification: ServerNotification): void {
    const event = codexNotification(turn, notification)
    if (!event) return
    let items = this.activeItems.get(task)
    if (!items) this.activeItems.set(task, (items = new Map()))
    const previous = items.get(event.frame.id)
    if (previous?.complete) return
    if ('complete' in event) {
      if (previous && !event.complete) return
      items.set(event.frame.id, event)
    } else {
      if (!previous) return
      items.set(event.frame.id, appendToSnapshot(previous, event.frame))
    }
    for (const sub of this.subscriptions.values()) if (sub.task === task) this.publish(sub, event)
  }

  written(doc: TaskDoc): void {
    const latest = doc.turns.at(-1)
    const reason = endReason(doc.status)
    if (latest?.endedAt || reason) this.activeItems.delete(doc.id)
    for (const sub of this.subscriptions.values()) {
      if (sub.task !== doc.id) continue
      if (latest && (sub.latestTurn?.frame.turn !== latest.n || sub.latestTurn.complete !== !!latest.endedAt)) {
        sub.latestTurn = turnSnapshot(latest)
        this.publish(sub, sub.latestTurn)
      }
      if (reason) this.publish(sub, { type: 'end', reason })
    }
  }

  private async savedItems(sub: Subscription, threadId: string | null, ids: Map<string, number>) {
    const items = new Map<number, Map<string, TranscriptSnapshot>>()
    if (!threadId || !ids.size) return items
    const conn = await this.connection()
    let cursor: string | null = null
    try {
      const selected = new Set<string>()
      do {
        if (!this.open(sub)) return items
        const page: ClientResponses['thread/turns/list'] = await conn.request('thread/turns/list', {
          threadId, cursor, limit: DEFAULT_TURNS, sortDirection: 'desc', itemsView: 'notLoaded',
        })
        for (const turn of page.data) if (ids.has(turn.id)) selected.add(turn.id)
        cursor = page.nextCursor
      } while (cursor && selected.size < ids.size)

      for (const [turnId, turn] of ids) {
        if (!selected.has(turnId)) continue
        const snapshots = new Map<string, TranscriptSnapshot>()
        items.set(turn, snapshots)
        let itemCursor: string | null = null
        do {
          if (!this.open(sub)) return items
          const page: ClientResponses['thread/items/list'] = await conn.request('thread/items/list', {
            threadId, turnId, cursor: itemCursor, limit: ITEM_PAGE_SIZE, sortDirection: 'asc',
          })
          for (const { item } of page.data) {
            const snapshot = codexItem(turn, item)
            if (snapshot && !snapshots.get(item.id)?.complete) snapshots.set(item.id, snapshot)
          }
          itemCursor = page.nextCursor
        } while (itemCursor)
      }
    } catch (error) {
      const doc = this.doc(sub.task)
      if (!(doc && endReason(doc.status) && error instanceof CodexRpcError && /no rollout found|thread not loaded/i.test(error.message))) throw error
    }
    return items
  }

  private publish(sub: Subscription, event: Buffered): void {
    if (sub.pending) {
      sub.pending.push(event)
      return
    }
    if (!('frame' in event)) return this.end(sub, event)
    const key = itemKey(event.frame)
    const previous = sub.backfilled.get(key)
    if (previous || (previous === false && 'complete' in event && !event.complete)) return
    if ('complete' in event) {
      if (previous === false) sub.backfilled.set(key, event.complete)
      if (event.frame.kind === 'turn' && !event.complete) sub.backfilled.clear()
    }
    this.send(sub, event.frame)
  }

  private backfill(sub: Subscription, item: TranscriptSnapshot): void {
    sub.backfilled.set(itemKey(item.frame), item.complete)
    this.send(sub, item.frame)
  }

  private send(sub: Subscription, frame: TranscriptPayload): void {
    sub.conn.notify('transcript', { ...frame, seq: ++sub.seq } satisfies TranscriptFrame)
  }

  private end(sub: Subscription, event: TranscriptEnd): void {
    this.send(sub, event)
    this.remove(sub)
  }

  private open(sub: Subscription): boolean {
    return this.subscriptions.get(sub.conn.id) === sub
  }

  private remove(sub: Subscription): void {
    if (!this.open(sub)) return
    this.subscriptions.delete(sub.conn.id)
    sub.pending = null
    sub.backfilled.clear()
  }
}
