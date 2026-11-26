// The Active Turn cap and the repo FIFO (spec §8.1), for the Task service: how many Turns are
// active or granted a slot, whether a Turn may start now, and the hand-out of freed slots to the
// Tasks waiting in `awaiting-slot`, reason `cap`, oldest request first. A Task's place in the FIFO
// is its persisted `slotWait`; its in-memory `waiter` starts its Turn when the slot comes.
import type { Clock } from '../core/clock'
import type { Logger } from '../core/log'
import type { TaskDoc } from '../registry/types'
import type { Live } from './live'
import { capFifo, DEFAULT_MAX_ACTIVE_TURNS, hasActiveTurn, requestTime, waitsOnDrain } from './slots'

/** What the gate needs from the Task service. */
export type SlotGateHost = {
  /** Every readable Task document, the live copy where this Supervisor runs the Task. */
  docs(): TaskDoc[]
  live(id: string): Live | undefined
  save(live: Live): void
  log(live: Live): Logger
  appLog: Logger
  /** Tells the Supervisor its keep-alive conditions may have changed. */
  kick(): void
  /** A stopping Supervisor hands out no more slots. */
  closing(): boolean
  clock: Clock
}

export class SlotGate {
  /** `limits.maxActiveTurns`, re-read at startup and at every `launch` (spec §8.1). */
  cap = DEFAULT_MAX_ACTIVE_TURNS
  /** Tasks handed a slot whose Turn hasn't started yet: they count as Active Turns. */
  readonly granted = new Set<string>()

  constructor(private h: SlotGateHost) {}

  /** The latest valid value applies; lowering it never interrupts anything. */
  setCap(cap: number): void {
    if (cap === this.cap) return
    this.h.appLog.info('limits.changed', { maxActiveTurns: cap, previous: this.cap })
    this.cap = cap
  }

  /** The repo's Active Turns, plus slots granted to Turns that haven't started yet. `except` leaves one Task out. */
  activeTurns(except?: string): number {
    const active = this.h.docs().filter((d) => d.id !== except && hasActiveTurn(d)).length
    return active + [...this.granted].filter((id) => id !== except).length
  }

  /** Tasks other than `except` that will want a slot once they are through `starting`. */
  startingTasks(except: string): number {
    return this.h.docs().filter((d) => d.id !== except && (d.status === 'starting' || waitsOnDrain(d)))
      .length
  }

  /** Whether `live` may start a Turn now: a slot is free and no earlier request in the FIFO can take it. */
  slotFree(live: Live): boolean {
    if (this.activeTurns(live.doc.id) >= this.cap) return false
    return !capFifo(this.h.docs()).some((d) => d.id !== live.doc.id && this.h.live(d.id)?.waiter)
  }

  /** 1-based, or 0 when the Task isn't waiting on the cap. */
  fifoPosition(id: string): number {
    return capFifo(this.h.docs()).findIndex((d) => d.id === id) + 1
  }

  /** Puts the Task at the tail of the repo FIFO, `awaiting-slot` with reason `cap`. The caller saves. */
  awaitSlot(live: Live, grant: () => void, cancel: () => void = () => {}): void {
    const { doc } = live
    const requestedAt = requestTime(capFifo(this.h.docs()), this.h.clock.now())
    doc.status = 'awaiting-slot'
    doc.slotWait = { reason: 'cap', requestedAt }
    live.waiter = { grant, cancel }
    this.h.log(live).info('task.awaiting-slot', { reason: 'cap', position: this.fifoPosition(doc.id), active: this.activeTurns(), cap: this.cap })
    this.h.kick()
  }

  /** The first Turn's slot: at once when one is free, else once it reaches the FIFO head. False if the wait was dropped. */
  takeSlot(live: Live): Promise<boolean> {
    if (this.slotFree(live)) {
      this.granted.add(live.doc.id)
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      this.awaitSlot(
        live,
        () => resolve(true),
        () => resolve(false),
      )
      this.h.save(live)
    })
  }

  /** Hands free slots to the FIFO, oldest request first, while the cap allows. */
  dispatch(): void {
    if (this.h.closing()) return
    for (const doc of capFifo(this.h.docs())) {
      if (this.activeTurns() >= this.cap) return
      const live = this.h.live(doc.id)
      const waiter = live?.waiter
      // A Task that waited under an earlier Supervisor keeps its place but can't start here (ticket 15 resumes it).
      if (!live || !waiter) continue
      live.waiter = null
      doc.slotWait = null
      this.granted.add(doc.id)
      this.h.save(live)
      this.h.log(live).info('slot.granted', { active: this.activeTurns(), cap: this.cap })
      waiter.grant()
    }
  }

  /** Takes the Task out of the FIFO: its waiting Turn was dropped (spec §7.1 `queue`). The caller saves. */
  leaveFifo(live: Live): void {
    const waiter = live.waiter
    live.waiter = null
    live.doc.slotWait = null
    live.doc.status = 'idle'
    this.h.log(live).info('slot.wait-dropped', {})
    waiter?.cancel()
  }

  /** `awaitingSlot: true, slotPosition: 2, active: "4/4"` for a result (spec §7.1). */
  slotFacts(doc: TaskDoc): { awaitingSlot: true; slotPosition?: number; active: string } {
    const position = this.fifoPosition(doc.id)
    return { awaitingSlot: true, ...(position ? { slotPosition: position } : {}), active: `${this.activeTurns()}/${this.cap}` }
  }
}
