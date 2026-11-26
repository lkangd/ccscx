// The injected Clock (spec §13.2). Production code takes time and timers only from here,
// so tests can drive them with a manual clock instead of global fake timers.

/** An opaque timer handle. */
export type Timer = { readonly __timer: true }

export interface Clock {
  /** Epoch milliseconds. */
  now(): number
  setTimeout(fn: () => void, ms: number): Timer
  clearTimeout(timer: Timer): void
}

/** Runs `fn` every `ms` on `clock` until the returned function is called. */
export function every(clock: Clock, ms: number, fn: () => void): () => void {
  let stopped = false
  let timer = clock.setTimeout(function tick() {
    if (stopped) return
    fn()
    if (!stopped) timer = clock.setTimeout(tick, ms)
  }, ms)
  return () => {
    stopped = true
    clock.clearTimeout(timer)
  }
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms) as unknown as Timer,
  clearTimeout: (t) => clearTimeout(t as unknown as NodeJS.Timeout),
}
