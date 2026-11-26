// Durations on the command line (`prune --older-than 30d`, `logs --since 2h`): a number and one
// of s, m, h, d, w.
import { CcscxError } from './errors'

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

/** Milliseconds, or a `bad-duration` error. */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)([smhdw])$/.exec(text.trim())
  if (!m) throw new CcscxError('bad-duration', `not a duration: ${JSON.stringify(text)} (use e.g. 90s, 30m, 12h, 7d, 2w)`)
  return Number(m[1]) * UNIT_MS[m[2]!]!
}
