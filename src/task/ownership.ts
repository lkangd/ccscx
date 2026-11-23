// Ownership and catch-up (spec §3.4, §6.6, §7.1): who owns a Task as a caller sees it, the
// `not-owner` guard, and the catch-up an `attach` returns or a reconnecting owner is posted.
// Pure functions over a Task document; the Task service applies them.
import { CcscxError } from '../core/errors'
import { outcomeText, short } from '../push/render'
import type { TaskDoc, Turn } from '../registry/types'
import { subjectOf } from './commit'

/** Who is asking: a Planning session's ownerId, or null for the human CLI. */
export type Caller = { ownerId: string | null }

/** The owner as the caller sees it (spec §7.1 `status()`). */
export type OwnerView = 'you' | 'attached' | 'gone' | 'nobody'

export function ownerView(doc: TaskDoc, caller: Caller, attached: boolean): OwnerView {
  if (!doc.ownerId) return 'nobody'
  if (caller.ownerId && doc.ownerId === caller.ownerId) return 'you'
  return attached ? 'attached' : 'gone'
}

/** `you`, `another Planning session (attached)`, … as a Planning session reads it. */
export function ownerLabel(view: OwnerView): string {
  if (view === 'you' || view === 'nobody') return view
  return `another Planning session (${view})`
}

/**
 * The guard on every Planning-session action but `status`, `attach` and `wait` (spec §3.4). The
 * human CLI (no ownerId) acts on any Task without owning it.
 */
export function requireOwner(doc: TaskDoc, caller: Caller, attached: boolean): void {
  if (!caller.ownerId || doc.ownerId === caller.ownerId) return
  const who = ownerLabel(ownerView(doc, caller, attached))
  throw new CcscxError('not-owner', `Task ${doc.id} belongs to ${who}.`, [{ call: 'attach', args: { task: doc.id } }, ' takes it over first'])
}

export type CatchUp = {
  task: string
  title: string
  status: TaskDoc['status']
  turn: number | null
  openAsks: { ask: string; question: string }[]
  /** Each undelivered ended Turn: `turn 2 completed · commit abc1234 · <one-line summary>`. */
  turnsWhileAway: string[]
  notifies: { new: number; last?: string[] }
  queue: { held: string | null; items: string[] }
  previousOwner?: string
  /** The call that answers what is waiting, when something is. */
  next?: string
  note?: string
}

const LAST_NOTIFIES = 3
const QUEUE_PREVIEW = 50

/** The ended Turns no owner has acked yet. A hook-fix Turn is reported with its root Turn. */
export function undeliveredTurns(doc: TaskDoc): Turn[] {
  return doc.turns.filter((t) => t.endedAt && t.n > doc.delivery.turnsDelivered && t.kind !== 'hook-fix')
}

/** The catch-up shape of spec §7.1. */
export function catchUp(doc: TaskDoc): CatchUp {
  const openAsks = doc.asks.filter((a) => a.state === 'open').map((a) => ({ ask: a.id, question: a.question }))
  const fresh = doc.notifies.total - doc.delivery.notifiesDelivered
  const r: CatchUp = {
    task: doc.id,
    title: doc.title,
    status: doc.status,
    turn: doc.turns.at(-1)?.n ?? null,
    openAsks,
    turnsWhileAway: undeliveredTurns(doc).map((t) => turnLine(t)),
    notifies: fresh > 0 ? { new: fresh, last: doc.notifies.recent.slice(-LAST_NOTIFIES).map((n) => n.message) } : { new: 0 },
    queue: {
      held: doc.queue.held ? `after turn ${doc.queue.held.atTurn} (${doc.queue.held.reason})` : null,
      items: doc.queue.items.map((q) => `${q.id} ${q.kind}: "${preview(q.prompt)}"`),
    },
  }
  if (openAsks.length) r.next = `reply(task=${doc.id}${openAsks.length > 1 ? ', ask=…' : ''}, text=…)`
  return r
}

/** What a reconnecting owner has not seen: undelivered Turns, Asks and Notifies. Null if nothing. */
export type Undelivered = { turns: Turn[]; asks: { ask: string; question: string }[]; notifies: { new: number; last: string[] } }

export function undelivered(doc: TaskDoc): Undelivered | null {
  const turns = undeliveredTurns(doc)
  const asks = doc.asks.filter((a) => a.state === 'open' && !a.delivered).map((a) => ({ ask: a.id, question: a.question }))
  const fresh = Math.max(0, doc.notifies.total - doc.delivery.notifiesDelivered)
  if (!turns.length && !asks.length && !fresh) return null
  return { turns, asks, notifies: { new: fresh, last: fresh ? doc.notifies.recent.slice(-Math.min(fresh, LAST_NOTIFIES)).map((n) => n.message) : [] } }
}

/** `turn N <outcome> · commit <sha> | NOT committed (<error>) | no commit · <one-line summary>`. */
export function turnLine(t: Turn): string {
  const commit = t.commit ? `commit ${short(t.commit)}` : t.commitError ? `NOT committed (${t.commitError})` : 'no commit'
  const summary = (t.finalMessage && subjectOf(t.finalMessage)) || '(no final message)'
  return `turn ${t.n} ${outcomeText(t)} · ${commit} · ${summary}`
}

function preview(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > QUEUE_PREVIEW ? `${one.slice(0, QUEUE_PREVIEW - 1)}…` : one
}
