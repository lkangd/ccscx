// Ownership and catch-up (spec §3.4, §6.6, §7.1): who owns a Task as a caller sees it, the
// `not-owner` guard, and the catch-up an `attach` returns or a reconnecting owner is posted.
// Pure functions over a Task document; the Task service applies them.
import { CcscxError } from '../core/errors'
import { notesText, outcomeText, short } from '../push/render'
import type { TaskDoc, Turn } from '../registry/types'
import { subjectOf } from './commit'
import { type QueueView, queueView, urgentNotifies } from './messaging'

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
  queue: QueueView
  previousOwner?: string
  /** The call that answers what is waiting, when something is. */
  next?: string
  note?: string
}

export function acknowledgeTurns(doc: TaskDoc, ends: number[]): boolean {
  const delivery = doc.delivery
  const ahead = new Set(delivery.turnsDeliveredAhead)
  const previousSize = ahead.size
  for (const end of ends) {
    if (end > delivery.turnsDelivered && doc.turns[end - 1]?.endedAt) ahead.add(end)
  }
  if (ahead.size === previousSize) return false
  let next = doc.turns[delivery.turnsDelivered]
  while (next) {
    const end = chainEnd(doc, next).n
    if (!ahead.delete(end)) break
    delivery.turnsDelivered = end
    next = doc.turns[end]
  }
  if (ahead.size) delivery.turnsDeliveredAhead = [...ahead]
  else delete delivery.turnsDeliveredAhead
  return true
}

/** The ended Turns no owner has acked yet. A hook-fix Turn is reported with its root Turn. */
export function undeliveredTurns(doc: TaskDoc): Turn[] {
  const ahead = new Set(doc.delivery.turnsDeliveredAhead)
  return doc.turns.filter((t) => t.endedAt && t.n > doc.delivery.turnsDelivered && t.kind !== 'hook-fix' && !chainRunning(doc, t) && (!ahead.size || !ahead.has(chainEnd(doc, t).n)))
}

/** A root Turn whose hook-fix chain hasn't ended: it is reported once the chain ends (spec §5.4 step 6). */
function chainRunning(doc: TaskDoc, t: Turn): boolean {
  if (doc.status === 'failed' || t.hookFixResult) return false
  return doc.turns[t.n]?.kind === 'hook-fix' || (t.n === doc.turns.length && doc.queue.items[0]?.kind === 'hook-fix')
}

/** The last Turn of the hook-fix chain rooted at `t`, or `t` itself. */
export function chainEnd(doc: TaskDoc, t: Turn): Turn {
  return doc.turns.findLast((x) => x.hookFix?.rootTurn === t.n) ?? t
}

/** The root of the hook-fix chain an ended Turn belongs to, or the Turn itself. */
export function chainRoot(doc: TaskDoc, t: Turn): Turn {
  return (t.hookFix && doc.turns[t.hookFix.rootTurn - 1]) || t
}

/**
 * Whether a fix-up Turn follows this ended Turn in its hook-fix chain (spec §5.4), from the Turn
 * records alone: once the chain has ended, every Turn of it but the last; while it runs, a
 * completed Turn whose hooks failed with fix-ups left. Its outcome isn't final until the chain ends.
 */
export function chainGoesOn(doc: TaskDoc, t: Turn): boolean {
  const root = chainRoot(doc, t)
  if (root.hookFixResult) return chainEnd(doc, root) !== t
  return t.outcome === 'completed' && t.commitError === 'hook-failed' && (t.hookFix?.attempt ?? 0) < doc.config.commit.hookFixAttempts
}

/** The catch-up shape of spec §7.1. */
export function catchUp(doc: TaskDoc): CatchUp {
  const openAsks = doc.asks.filter((a) => a.state === 'open').map((a) => ({ ask: a.id, question: a.question }))
  const notifies = pendingNotifies(doc)
  const r: CatchUp = {
    task: doc.id,
    title: doc.title,
    status: doc.status,
    turn: doc.turns.at(-1)?.n ?? null,
    openAsks,
    turnsWhileAway: undeliveredTurns(doc).map((t) => catchUpTurn(t, doc).line),
    notifies: notifies.new ? notifies : { new: 0 },
    queue: queueView(doc),
  }
  if (openAsks.length) r.next = `reply(task=${doc.id}${openAsks.length > 1 ? ', ask=…' : ''}, text=…)`
  return r
}

/** What a reconnecting owner has not seen: undelivered Turns, Asks and Notifies. Null if nothing. */
export type Undelivered = { turns: Turn[]; asks: { ask: string; question: string }[]; notifies: { new: number; last: string[] } }

export function undelivered(doc: TaskDoc): Undelivered | null {
  const turns = undeliveredTurns(doc)
  const asks = doc.asks.filter((a) => a.state === 'open' && !a.delivered).map((a) => ({ ask: a.id, question: a.question }))
  const notifies = pendingNotifies(doc)
  return turns.length || asks.length || notifies.new ? { turns, asks, notifies } : null
}

function pendingNotifies(doc: TaskDoc): Undelivered['notifies'] {
  const { total, last } = urgentNotifies(doc)
  const fresh = Math.max(0, total - doc.delivery.notifiesDelivered)
  return { new: fresh, last: fresh ? last.slice(-fresh) : [] }
}

export function chainNotes(doc: TaskDoc, root: Turn, last: Turn): string[] {
  return doc.turns.slice(root.n - 1, last.n).flatMap((turn) => turn.heldNotes ?? [])
}

export function terminalTurnNotes(doc: TaskDoc) {
  const last = doc.turns.at(-1)
  if (!last?.endedWithTask || last.n <= doc.delivery.turnsDelivered || doc.delivery.turnsDeliveredAhead?.includes(last.n)) return undefined
  const messages = chainNotes(doc, chainRoot(doc, last), last)
  return messages.length ? { turn: last.n, messages } : undefined
}

export function catchUpTurn(turn: Turn, doc: TaskDoc) {
  const end = chainEnd(doc, turn)
  const [heading, ...items] = notesText(chainNotes(doc, turn, end))
  let line = turnLine(turn, doc)
  const noteOffsets: number[] = []
  if (heading) {
    line += `\n${heading}`
    for (const item of items) {
      noteOffsets.push(line.length)
      line += `\n${item}`
    }
  }
  return { n: end.n, endedAt: end.endedAt, line, ...(noteOffsets.length ? { noteOffsets } : {}) }
}

/** `turn N <outcome> · commit <sha> | NOT committed (<error>) | no commit · <one-line summary>`. */
export function turnLine(t: Turn, doc?: TaskDoc, summaryOverride?: string): string {
  // A hook-fix chain reads as one line: the root's summary, the last fix-up's outcome and commit.
  const last = doc ? chainEnd(doc, t) : t
  const label = last.n === t.n ? `turn ${t.n}` : `turn ${t.n} + fix-up turn${last.n > t.n + 1 ? `s ${t.n + 1}–${last.n}` : ` ${last.n}`}`
  const commit = last.commit ? `commit ${short(last.commit)}` : last.commitError ? `NOT committed (${last.commitError})` : 'no commit'
  const summary = summaryOverride || (t.finalMessage && subjectOf(t.finalMessage)) || last.failureMessage || '(no final message)'
  return `${label} ${outcomeText(last)} · ${commit} · ${summary}`
}
