// Codex usage (spec §4.7, §8.3): windows labelled by duration, sparse updates merged, the header,
// and the result warnings.
import { describe, expect, it } from 'vitest'
import type { RateLimitSnapshot } from '../../src/codex/generated/v2/RateLimitSnapshot'
import { mergeSnapshot, usageHeader, usageWarnings } from '../../src/codex/usage'

const NOW = new Date(2026, 0, 5, 10, 0).getTime() // a Monday, 10:00 local
const at = (d: Date) => Math.floor(d.getTime() / 1000)
const IN_4H = at(new Date(2026, 0, 5, 14, 5))
const NEXT_WEEK = at(new Date(2026, 0, 12, 9, 0)) // the next Monday

function snap(primary: RateLimitSnapshot['primary'], secondary: RateLimitSnapshot['secondary'] = null, limitId: string | null = 'codex'): RateLimitSnapshot {
  return {
    limitId,
    limitName: null,
    normalModelSlug: null,
    primary,
    secondary,
    credits: null,
    individualLimit: null,
    spendControlReached: null,
    planType: null,
    rateLimitReachedType: null,
  }
}

const iso = new Date(NOW).toISOString()

describe('usage', () => {
  it('labels windows by duration, not slot, in the header', () => {
    // Pro: one weekly window, reported as primary.
    const pro = mergeSnapshot(null, snap({ usedPercent: 31, windowDurationMins: 10_080, resetsAt: NEXT_WEEK }), iso)
    expect(usageHeader(pro, NOW)).toBe('codex usage: weekly 31% (resets Mon)')
    const plus = mergeSnapshot(
      null,
      snap({ usedPercent: 31, windowDurationMins: 10_080, resetsAt: NEXT_WEEK }, { usedPercent: 62.4, windowDurationMins: 300, resetsAt: IN_4H }),
      iso,
    )
    expect(usageHeader(plus, NOW)).toBe('codex usage: 5h 62% (resets 14:05) · weekly 31% (resets Mon)')
  })

  it('merges a sparse update into what it knew: a missing window clears nothing', () => {
    let s = mergeSnapshot(null, snap({ usedPercent: 31, windowDurationMins: 10_080, resetsAt: NEXT_WEEK }, { usedPercent: 60, windowDurationMins: 300, resetsAt: IN_4H }), iso)
    s = mergeSnapshot(s, snap({ usedPercent: 64, windowDurationMins: 300, resetsAt: IN_4H }), iso)
    expect(usageHeader(s, NOW)).toBe('codex usage: 5h 64% (resets 14:05) · weekly 31% (resets Mon)')
    // A model's own bucket doesn't show in the header.
    s = mergeSnapshot(s, snap({ usedPercent: 99, windowDurationMins: 300, resetsAt: IN_4H }, null, 'gpt-luna'), iso)
    expect(usageHeader(s, NOW)).toBe('codex usage: 5h 64% (resets 14:05) · weekly 31% (resets Mon)')
  })

  it('shows nothing under API-key auth, before any read, or once every window has reset', () => {
    expect(usageHeader({ auth: 'api-key', updatedAt: iso }, NOW)).toBeNull()
    expect(usageHeader(null, NOW)).toBeNull()
    const s = mergeSnapshot(null, snap({ usedPercent: 80, windowDurationMins: 300, resetsAt: IN_4H }), iso)
    expect(usageHeader(s, IN_4H * 1000 + 1)).toBeNull()
  })

  it('warns at 90% on launch only, and about an exhausted limit everywhere', () => {
    const near = mergeSnapshot(null, snap({ usedPercent: 92, windowDurationMins: 300, resetsAt: IN_4H }), iso)
    expect(usageWarnings(near, NOW, { nearLimit: true })).toEqual(['codex usage at 92% of the 5h window (resets 14:05)'])
    expect(usageWarnings(near, NOW)).toEqual([])
    const out = mergeSnapshot(near, snap({ usedPercent: 100, windowDurationMins: 300, resetsAt: IN_4H }), iso)
    expect(usageWarnings(out, NOW, { nearLimit: true })).toEqual(['codex usage limit reached until 14:05'])
    expect(usageWarnings(out, NOW)).toEqual(['codex usage limit reached until 14:05'])
    expect(usageWarnings({ auth: 'api-key', updatedAt: iso }, NOW, { nearLimit: true })).toEqual([])
  })
})
