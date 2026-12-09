// Ask, Notify and Steer over a Task document (spec §6.1, §6.3, §6.4): which Ask a reply answers,
// how a Notify is stored, and where a late Steer goes in the queue. Pure functions; the Task
// service applies them and talks to Codex.
import type { DynamicToolCallResponse } from '../codex/protocol'
import { CcscxError, type Hint } from '../core/errors'
import { ACTIVE_TURN_STATUSES, type AskRecord, type QueueItem, type TaskDoc, type Turn } from '../registry/types'

/** Notifies kept per Task, and the cap on each stored message (spec §8.4). */
export const NOTIFIES_KEPT = 50
export const NOTIFY_STORED_MAX = 2_000
const URGENT_KEPT = 3

/** A dynamic tool's answer: text Codex reads as the call's result. */
export function toolText(text: string, success = true): DynamicToolCallResponse {
  return { success, contentItems: [{ type: 'inputText', text }] }
}

export const openAsks = (doc: TaskDoc): AskRecord[] => doc.asks.filter((a) => a.state === 'open')

export function orderDeliveredSteer(turn: Turn, steer: Turn['steers'][number], pending: WeakSet<Turn['steers'][number]>): number {
  const index = turn.steers.findIndex((record) => pending.has(record))
  const sentIndex = turn.steers.indexOf(steer)
  if (index !== sentIndex) {
    turn.steers.splice(sentIndex, 1)
    turn.steers.splice(index, 0, steer)
  }
  return index
}

/**
 * The Ask a `reply` answers: `ask` by id, else the only open one (spec §6.3). Throws
 * `unknown-ask`, `ask-closed`, `no-open-ask` or `ambiguous-ask`, each with the call that gets past it.
 */
export function pickAsk(doc: TaskDoc, ask: string | undefined): AskRecord {
  const open = openAsks(doc)
  if (ask !== undefined) {
    const a = doc.asks.find((x) => x.id === ask)
    if (!a) throw new CcscxError('unknown-ask', `Task ${doc.id} has no Ask ${ask}.`, open.length ? replyHints(doc, open) : undefined)
    if (a.state === 'answered') throw new CcscxError('ask-closed', `Ask ${a.id} is already answered.`, nextHint(doc))
    if (a.state === 'closed') throw new CcscxError('ask-closed', `Ask ${a.id} is closed: its Turn ended before a reply.`, nextHint(doc))
    return a
  }
  if (!open.length) throw new CcscxError('no-open-ask', `Task ${doc.id} has no open Ask.`, nextHint(doc))
  if (open.length > 1) {
    const which = open.map((a) => `${a.id} (${cut(a.question, 60)})`).join(', ')
    throw new CcscxError('ambiguous-ask', `${open.length} Asks are open; say which: ${which}.`, replyHints(doc, open))
  }
  return open[0]!
}

/** `reply(task=x, ask=a, text=…)` for each open Ask. */
function replyHints(doc: TaskDoc, open: AskRecord[]): Hint {
  return open.flatMap((a, i) => [...(i ? [' or '] : []), { call: 'reply', args: { task: doc.id, ask: a.id, text: '…' } }])
}

/** Past a closed Ask: a Steer while a Turn is active, else a new Turn. */
function nextHint(doc: TaskDoc): Hint {
  return ACTIVE_TURN_STATUSES.includes(doc.status)
    ? [{ call: 'steer', args: { task: doc.id, text: '…' } }, ' tells it something mid-Turn']
    : [{ call: 'send', args: { task: doc.id, prompt: '…' } }, ' starts a new Turn']
}

export function turnNotifies(doc: TaskDoc, turn: Turn): NonNullable<Turn['notifies']> {
  return turn.notifies ?? doc.notifies.recent.filter((note) => note.turn === turn.n).map(({ message, at }) => ({ message, at }))
}

/** Records a capped Notify in the Turn and in the bounded status and delivery summaries. */
export function storeNotify(doc: TaskDoc, message: string, turn: Turn, at: string, needsPlanner = false) {
  message = cut(message, NOTIFY_STORED_MAX)
  const notes = (turn.notifies ??= turnNotifies(doc, turn))
  const note = { message, at }
  const index = notes.push(note) - 1
  const urgent = urgentNotifies(doc)
  doc.notifies.urgent = urgent
  if (needsPlanner) {
    urgent.total++
    urgent.last = [...urgent.last, message].slice(-URGENT_KEPT)
  } else {
    (turn.heldNotes ??= []).push(message)
  }
  doc.notifies.total++
  doc.notifies.recent.push({ turn: turn.n, message, at })
  if (doc.notifies.recent.length > NOTIFIES_KEPT) doc.notifies.recent.splice(0, doc.notifies.recent.length - NOTIFIES_KEPT)
  if (doc.progress) doc.progress.notifiesSinceCheck++
  return { note, index }
}

/** Older documents counted every Notify in the standalone delivery watermark. */
export function urgentNotifies(doc: TaskDoc): { total: number; last: string[] } {
  return doc.notifies.urgent ?? { total: doc.notifies.total, last: doc.notifies.recent.slice(-URGENT_KEPT).map((note) => note.message) }
}

/**
 * Puts a Queued Turn in its place (spec §6.2): a hook-fix Turn first, then late Steers in the order
 * they came, then follow-ups FIFO. Returns the item.
 */
export function enqueue(doc: TaskDoc, kind: QueueItem['kind'], prompt: string, by: QueueItem['by'], at: string): QueueItem {
  const item: QueueItem = { id: nextQueueId(doc), kind, prompt, enqueuedAt: at, by }
  const ahead: QueueItem['kind'][] = kind === 'hook-fix' ? ['hook-fix'] : kind === 'late-steer' ? ['hook-fix', 'late-steer'] : ['hook-fix', 'late-steer', 'follow-up']
  let i = 0
  while (i < doc.queue.items.length && ahead.includes(doc.queue.items[i]!.kind)) i++
  doc.queue.items.splice(i, 0, item)
  return item
}

/** A late Steer at the front of the queue, behind any hook-fix Turn and earlier late Steers. */
export function enqueueLateSteer(doc: TaskDoc, prompt: string, by: QueueItem['by'], at: string): QueueItem {
  return enqueue(doc, 'late-steer', prompt, by, at)
}

/** `q<n>`, one past the highest in the queue. */
function nextQueueId(doc: TaskDoc): string {
  const n = Math.max(0, ...doc.queue.items.map((q) => Number(q.id.slice(1)) || 0))
  return `q${n + 1}`
}

export type QueueView = { held: string | null; items: string[] }

const QUEUE_PREVIEW = 50

/** The queue as results show it: `after turn 2 (interrupted)` and `q1 follow-up: "<preview>"` (spec §7.1). */
export function queueView(doc: Pick<TaskDoc, 'queue'>): QueueView {
  return {
    held: doc.queue.held ? `after turn ${doc.queue.held.atTurn} (${doc.queue.held.reason})` : null,
    items: doc.queue.items.map((q) => `${q.id} ${q.kind}: "${preview(q.prompt)}"`),
  }
}

/** `the queue is held after turn N (<reason>); queue(task=x, resume=true) runs it`. */
export function heldText(doc: TaskDoc): string | null {
  const held = doc.queue.held
  return held ? `the queue is held after turn ${held.atTurn} (${held.reason}); queue(task=${doc.id}, resume=true) runs it` : null
}

function preview(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > QUEUE_PREVIEW ? `${one.slice(0, QUEUE_PREVIEW - 1)}…` : one
}

export function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}
