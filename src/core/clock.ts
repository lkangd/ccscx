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

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms) as unknown as Timer,
  clearTimeout: (t) => clearTimeout(t as unknown as NodeJS.Timeout),
}
