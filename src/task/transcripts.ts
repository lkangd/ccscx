import { CodexRpcError, type CodexConnection } from '../codex/adapter'
import type { ClientResponses, ServerNotification } from '../codex/protocol'
import type { Clock, Timer } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { TaskDoc, Turn } from '../registry/types'
import type { Connection } from '../supervisor/supervisor'
import type { TranscriptEnd, TranscriptFrame, TranscriptParams, TranscriptPayload } from '../supervisor/transcript-protocol'
import { orderDeliveredSteer, turnNotifies } from './messaging'
import { unknownTask } from './status'
import { appendToSnapshot, askSnapshot, codexNotification, completeSnapshot, notifySnapshot, savedCodexItem, steerSnapshot, turnSnapshot, type TranscriptSnapshot } from './transcript-mapper'
import { type Buffered, frameBytes, itemKey, payload, TRANSCRIPT_QUEUE_LIMIT, TranscriptQueue } from './transcript-queue'

type Steer = Turn['steers'][number]

type Subscription = {
  conn: Connection
  task: string
  seq: number
  backfilling: boolean
  follow: boolean
  queue: TranscriptQueue
  timer?: Timer
  stopDraining: () => void
  failure?: Extract<TranscriptPayload, { type: 'error' }>
  backfilled: Map<string, boolean>
  latestTurn: TranscriptSnapshot | null
}

const DEFAULT_TURNS = 3
const ITEM_PAGE_SIZE = 25
const BATCH_MS = 100

const endReason = (status: TaskDoc['status']): TranscriptEnd['reason'] | null =>
  status === 'cleaned-up' || status === 'failed' ? status : null

const isSideItem = (item: TranscriptSnapshot) => ['ask', 'notify', 'steer'].includes(item.frame.kind)
const acceptsRepeatedSnapshots = (item: TranscriptSnapshot) => item.frame.kind === 'plan' || item.frame.kind === 'fileChange'

function* mergeBackfill(codex: Iterable<TranscriptSnapshot>, side: TranscriptSnapshot[], positions: NonNullable<Turn['transcriptPositions']>) {
  const items = [...codex]
  const offsets = new Map(items.map(({ frame }, index) => [frame.id, index]))
  const precedes = (exchange: TranscriptSnapshot, item: TranscriptSnapshot, offset: number) => {
    const after = positions[exchange.frame.id]
    const anchor = after === null ? -1 : after === undefined ? undefined : offsets.get(after)
    return anchor === undefined ? item.at != null && exchange.at! <= item.at : anchor < offset
  }
  let index = 0
  for (const [offset, item] of items.entries()) {
    while (side[index] && precedes(side[index]!, item, offset)) yield side[index++]!
    yield item
  }
  yield* side.slice(index)
}

function backfillOverlap(queue: TranscriptQueue) {
  const starts = new Set<string>()
  const completedAfterSide = new Set<string>()
  let sideSeen = false
  for (const event of queue.events()) {
    if (!('complete' in event)) continue
    const key = itemKey(event.frame)
    if (!event.complete) starts.add(key)
    if (isSideItem(event)) sideSeen = true
    else if (event.complete && sideSeen) completedAfterSide.add(key)
  }
  return { starts, completedAfterSide }
}

export class Transcripts {
  private subscriptions = new Map<number, Subscription>()
  private partialItems = new Map<string, Map<string, TranscriptSnapshot>>()
  private lastItem = new Map<string, { turn: number; id: string | null }>()
  private pendingSteers = new WeakSet<Steer>()

  constructor(
    private doc: (task: string) => TaskDoc | null,
    private connection: () => Promise<CodexConnection>,
    private clock: Clock,
  ) {}

  async subscribe(params: TranscriptParams, conn: Connection): Promise<void> {
    const { task, turns: range, follow = true } = params
    if (typeof task !== 'string' || !task) throw new CcscxError('bad-params', 'task must be a Task id')
    if (typeof follow !== 'boolean' || (range !== undefined && (!range || !Number.isSafeInteger(range.from)
      || !Number.isSafeInteger(range.to) || range.from < 1 || range.to < range.from))) {
      throw new CcscxError('bad-params', 'turns must be an inclusive range of Turn numbers')
    }
    const doc = this.doc(task)
    if (!doc) throw unknownTask(task)
    if (this.subscriptions.has(conn.id)) throw new CcscxError('already-subscribed', 'this connection already follows a Transcript')

    const selected = range ? doc.turns.filter(({ n }) => n >= range.from && n <= range.to) : doc.turns.slice(-DEFAULT_TURNS)
    const turns = selected.map((record) => {
      const positions = { ...record.transcriptPositions }
      const order = new Map(Object.keys(positions).map((id, index) => [id, index]))
      const side = [
        ...doc.asks.filter((ask) => ask.turn === record.n).map(askSnapshot),
        ...turnNotifies(doc, record).map((note, index) => notifySnapshot(record.n, index, note)),
        ...this.steerSnapshots(record),
      ].sort((first, second) => first.at! - second.at! || (order.get(first.frame.id) ?? -1) - (order.get(second.frame.id) ?? -1))
      return { id: record.codexTurnId, snapshot: turnSnapshot(record), side, positions }
    })
    const partialsAtSubscribe = [...this.partialItems.get(task)?.values() ?? []]
    const reason = endReason(doc.status)
    const latest = doc.turns.at(-1)
    const sub: Subscription = {
      conn, task, seq: 0, backfilling: true, follow, queue: new TranscriptQueue(),
      backfilled: new Map(), latestTurn: latest ? turnSnapshot(latest) : null,
      stopDraining: conn.onDrain(() => this.drain(sub)),
    }
    this.subscriptions.set(conn.id, sub)
    void conn.closed.then(() => this.remove(sub))
    this.send(sub, { type: 'hello', v: 1, task })

    try {
      const ids = new Set(turns.flatMap(({ id }) => id ? [id] : []))
      const threadId = doc.codexSessionId
      const read = threadId && ids.size ? await this.savedReader(sub, threadId, ids) : null
      if (!this.open(sub)) return

      const partialsAtStart = new Set(partialsAtSubscribe.map(({ frame }) => itemKey(frame)))
      for (const { id, snapshot, side, positions } of turns) {
        const items = read && id ? await read(id, snapshot.frame.turn) : new Map<string, TranscriptSnapshot>()
        if (!this.open(sub) || sub.failure) return
        const { starts, completedAfterSide } = backfillOverlap(sub.queue)
        const waiting = this.backfill(sub, snapshot)
        if (waiting) await waiting
        if (!this.open(sub) || sub.failure) return
        for (const partial of partialsAtSubscribe) {
          if (partial.frame.kind !== 'plan' && partial.frame.turn === snapshot.frame.turn && !items.get(partial.frame.id)?.complete) items.set(partial.frame.id, partial)
        }
        for (const item of mergeBackfill(items.values(), side, positions)) {
          const key = itemKey(item.frame)
          if (!partialsAtStart.has(key) && (completedAfterSide.has(key) || (!item.complete && starts.has(key)))) continue
          const waiting = this.backfill(sub, item)
          if (waiting) await waiting
          if (!this.open(sub) || sub.failure) return
        }
      }

      if (!follow) {
        this.remove(sub)
        return
      }
      const waiting = this.sendBackfill(sub, { type: 'live' })
      if (waiting) await waiting
      if (!this.open(sub) || sub.failure) return
      for (const plan of partialsAtSubscribe) {
        if (plan.frame.kind === 'plan' && (!range || plan.frame.turn >= range.from && plan.frame.turn <= range.to)
          && this.partialItems.get(task)?.get(plan.frame.id) === plan) {
          const waiting = this.sendBackfill(sub, plan.frame)
          if (waiting) await waiting
          if (!this.open(sub) || sub.failure) return
        }
      }
      sub.backfilling = false
      if (reason) this.publish(sub, { type: 'end', reason })
      this.drain(sub)
    } catch (error) {
      if (!this.open(sub)) return
      this.fail(sub, {
        type: 'error', code: error instanceof CcscxError ? error.code : 'transcript-backfill',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  notification(task: string, turn: number, notification: ServerNotification): void {
    let event = codexNotification(turn, notification)
    if (!event) return
    const items = this.partialItems.get(task)
    const previous = items?.get(event.frame.id)
    if ('complete' in event) {
      if (previous && !event.complete && !acceptsRepeatedSnapshots(event)) return
      event = completeSnapshot(event, previous)
      if (event.complete) {
        if (items?.delete(event.frame.id) && !items.size) this.partialItems.delete(task)
      } else {
        const partials = items ?? new Map<string, TranscriptSnapshot>()
        if (!items) this.partialItems.set(task, partials)
        partials.set(event.frame.id, { ...event, at: previous?.at ?? event.at })
      }
      if (!previous && event.frame.kind !== 'plan') this.lastItem.set(task, { turn, id: event.frame.id })
    } else {
      if (!items || !previous) return
      const updated = appendToSnapshot(previous, event.frame)
      items.set(event.frame.id, updated)
      if (updated.frame.kind === 'command' && updated.frame.outputBytesCut) {
        event = { frame: { ...event.frame, text: '' }, replacement: updated.frame }
      }
    }
    for (const sub of this.subscriptions.values()) if (sub.task === task) this.publish(sub, event)
  }

  starting(task: string, turn: Turn): void {
    this.lastItem.set(task, { turn: turn.n, id: null })
    for (const item of this.steerSnapshots(turn)) this.locateSideItem(task, turn, item)
  }

  markSteerPending(steer: Steer): void {
    this.pendingSteers.add(steer)
  }

  confirmSteer(task: string, turn: Turn, steer: Steer): TranscriptSnapshot {
    const index = orderDeliveredSteer(turn, steer, this.pendingSteers)
    this.pendingSteers.delete(steer)
    const item = steerSnapshot(turn.n, index, steer)
    this.locateSideItem(task, turn, item)
    return item
  }

  private steerSnapshots(turn: Turn): TranscriptSnapshot[] {
    return turn.steers.flatMap((steer, index) => this.pendingSteers.has(steer) ? [] : [steerSnapshot(turn.n, index, steer)])
  }

  locateSideItem(task: string, turn: Turn, item: TranscriptSnapshot): void {
    const anchor = this.lastItem.get(task)
    if (anchor?.turn === turn.n) (turn.transcriptPositions ??= {})[item.frame.id] = anchor.id
  }

  sideItem(task: string, item: TranscriptSnapshot): void {
    for (const sub of this.subscriptions.values()) if (sub.task === task) this.publish(sub, item)
  }

  written(doc: TaskDoc): void {
    const latest = doc.turns.at(-1)
    const reason = endReason(doc.status)
    if (latest?.endedAt || reason) {
      this.partialItems.delete(doc.id)
      this.lastItem.delete(doc.id)
    }
    for (const sub of this.subscriptions.values()) {
      if (sub.task !== doc.id) continue
      if (latest && (sub.latestTurn?.frame.turn !== latest.n || sub.latestTurn.complete !== !!latest.endedAt)) {
        const starting = !latest.endedAt && sub.latestTurn?.frame.turn !== latest.n
        sub.latestTurn = turnSnapshot(latest)
        this.publish(sub, sub.latestTurn)
        if (starting) for (const item of this.steerSnapshots(latest)) this.publish(sub, item)
      }
      if (reason) this.publish(sub, { type: 'end', reason })
    }
  }

  private async savedReader(sub: Subscription, threadId: string, ids: Set<string>) {
    const conn = await this.connection()
    let cursor: string | null = null
    const selected = new Set<string>()
    try {
      do {
        if (!this.open(sub) || sub.failure) break
        const page: ClientResponses['thread/turns/list'] = await conn.request('thread/turns/list', {
          threadId, cursor, limit: DEFAULT_TURNS, sortDirection: 'desc', itemsView: 'notLoaded',
        })
        for (const turn of page.data) if (ids.has(turn.id)) selected.add(turn.id)
        cursor = page.nextCursor
      } while (cursor && selected.size < ids.size)
    } catch (error) {
      if (!this.missingSavedItems(sub.task, error)) throw error
    }

    return async (turnId: string, turn: number) => {
      const snapshots = new Map<string, TranscriptSnapshot>()
      if (!selected.has(turnId)) return snapshots
      let itemCursor: string | null = null
      try {
        do {
          if (!this.open(sub) || sub.failure) break
          const page: ClientResponses['thread/items/list'] = await conn.request('thread/items/list', {
            threadId, turnId, cursor: itemCursor, limit: ITEM_PAGE_SIZE, sortDirection: 'asc',
          })
          for (const entry of page.data) {
            const snapshot = savedCodexItem(turn, entry)
            if (snapshot && !snapshots.get(snapshot.frame.id)?.complete) snapshots.set(snapshot.frame.id, snapshot)
          }
          itemCursor = page.nextCursor
        } while (itemCursor)
      } catch (error) {
        if (!this.missingSavedItems(sub.task, error)) throw error
      }
      return snapshots
    }
  }

  private missingSavedItems(task: string, error: unknown): boolean {
    const doc = this.doc(task)
    return !!doc && !!endReason(doc.status) && error instanceof CodexRpcError && /no rollout found|thread not loaded/i.test(error.message)
  }

  private publish(sub: Subscription, event: Buffered): void {
    if (!this.open(sub) || !sub.follow || sub.failure) return
    if (!sub.queue.push(event, TRANSCRIPT_QUEUE_LIMIT - sub.conn.bufferedBytes)) return this.fail(sub)
    if (!sub.queue.batching) this.clearTimer(sub)
    else sub.timer ??= this.clock.setTimeout(() => {
      sub.timer = undefined
      sub.queue.flushBatch()
      this.drain(sub)
    }, BATCH_MS)
    this.drain(sub)
  }

  private emit(sub: Subscription, event: Buffered): void {
    if (!('frame' in event)) {
      if (event.type === 'overflow') {
        const ids = new Set<string>()
        for (const [key, id] of event.lost) if (!sub.backfilled.get(key)) ids.add(id)
        if (ids.size) this.send(sub, { type: 'overflow', ids: [...ids] })
        return
      }
      this.send(sub, event)
      if (event.type === 'end') this.remove(sub)
      return
    }
    const key = itemKey(event.frame)
    const previous = sub.backfilled.get(key)
    if (previous || (previous === false && 'complete' in event && !event.complete && !acceptsRepeatedSnapshots(event))) return
    if ('complete' in event) {
      if (previous === false) sub.backfilled.set(key, event.complete)
      if (event.frame.kind === 'turn' && !event.complete) sub.backfilled.clear()
    }
    this.send(sub, payload(event))
  }

  private backfill(sub: Subscription, item: TranscriptSnapshot): Promise<void> | undefined {
    sub.backfilled.set(itemKey(item.frame), item.complete)
    return this.sendBackfill(sub, item.frame)
  }

  private sendBackfill(sub: Subscription, frame: TranscriptPayload): Promise<void> | undefined {
    const send = () => {
      if (!this.open(sub) || sub.failure) return
      if (!sub.queue.empty && !sub.queue.fit(TRANSCRIPT_QUEUE_LIMIT - sub.conn.bufferedBytes - frameBytes(frame))) return this.fail(sub)
      if (!sub.queue.batching) this.clearTimer(sub)
      this.send(sub, frame)
    }
    if (sub.conn.writable) send()
    else return sub.conn.waitWritable().then(send)
  }

  private send(sub: Subscription, frame: TranscriptPayload): void {
    sub.conn.notify('transcript', { ...frame, seq: ++sub.seq } satisfies TranscriptFrame)
  }

  private drain(sub: Subscription): void {
    while (this.open(sub) && sub.conn.writable) {
      const event = sub.backfilling ? undefined : sub.queue.shift()
      if (event) {
        this.emit(sub, event)
        continue
      }
      if (sub.failure) {
        this.send(sub, sub.failure)
        this.remove(sub)
        return
      }
      return
    }
  }

  private fail(sub: Subscription, frame: Subscription['failure'] = {
    type: 'error', code: 'transcript-queue-full', message: 'reliable Transcript frames exceed the subscription buffer',
  }): void {
    sub.failure = frame
    sub.queue.flushBatch()
    this.clearTimer(sub)
    this.drain(sub)
  }

  private clearTimer(sub: Subscription): void {
    if (sub.timer) this.clock.clearTimeout(sub.timer)
    sub.timer = undefined
  }

  private open(sub: Subscription): boolean {
    return this.subscriptions.get(sub.conn.id) === sub
  }

  private remove(sub: Subscription): void {
    if (!this.open(sub)) return
    this.subscriptions.delete(sub.conn.id)
    this.clearTimer(sub)
    sub.stopDraining()
    sub.queue = new TranscriptQueue()
    sub.backfilled.clear()
  }
}
