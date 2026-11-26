// The repo FIFO of the Active Turn cap (spec §8.1). It is never stored as such: each waiting Task
// records `slotWait: {reason: 'cap', requestedAt}`, and the FIFO is every such Task ordered by
// `requestedAt`, so it survives a Supervisor restart with no repo-level file (§10). Pure functions;
// the Task service hands out the slots.
import { ACTIVE_TURN_STATUSES, type TaskDoc } from '../registry/types'

/** `limits.maxActiveTurns` when `.ccscx.json` doesn't set it (spec §8.1, §9.1). */
export const DEFAULT_MAX_ACTIVE_TURNS = 4

type SlotWaitView = { status: string; slotWait?: { reason: 'cap' | 'codex-upgrade' } | null }

/** Waiting on the cap, as opposed to an app-server upgrade (spec §4.6), which isn't in the FIFO. */
export const waitsOnCap = (doc: SlotWaitView): boolean => doc.status === 'awaiting-slot' && doc.slotWait?.reason === 'cap'

/** Waiting for an old-version app-server to drain (spec §4.6): `awaiting-slot`, reason `codex-upgrade`, uncapped. */
export const waitsOnDrain = (doc: SlotWaitView): boolean => doc.status === 'awaiting-slot' && doc.slotWait?.reason === 'codex-upgrade'

export const hasActiveTurn = (doc: Pick<TaskDoc, 'status'>): boolean => ACTIVE_TURN_STATUSES.includes(doc.status)

/** The repo FIFO: every Task waiting on the cap, oldest request first (ties by id). */
export function capFifo<D extends Pick<TaskDoc, 'id' | 'status' | 'slotWait'>>(docs: Iterable<D>): D[] {
  return [...docs]
    .filter(waitsOnCap)
    .sort((x, y) => x.slotWait!.requestedAt.localeCompare(y.slotWait!.requestedAt) || x.id.localeCompare(y.id))
}

/**
 * The `requestedAt` of a new request: now, or just after the newest request already waiting, so
 * the FIFO order is the request order even when the clock hasn't moved.
 */
export function requestTime(fifo: Pick<TaskDoc, 'slotWait'>[], now: number): string {
  const last = Math.max(...fifo.map((d) => Date.parse(d.slotWait!.requestedAt)))
  return new Date(Number.isFinite(last) && last >= now ? last + 1 : now).toISOString()
}

/** `1st`, `2nd`, `3rd`, `4th`, … `11th`, `21st`. */
export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13
  const suffix = teen ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'
  return `${n}${suffix}`
}
