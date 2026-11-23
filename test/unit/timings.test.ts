import { describe, expect, it } from 'vitest'
import { DEFAULT_TIMINGS, resolveTimings } from '../../src/core/timings'

describe('CCSCX_TEST_TIMINGS', () => {
  it('uses the spec durations when unset', () => {
    const t = resolveTimings({})
    expect(t).toEqual(DEFAULT_TIMINGS)
    expect(t.supervisorIdleMs).toBe(10 * 60_000) // §2.4 idle timeout
    expect(t.recoveringHoldMs).toBe(30_000) // §2.4 supervisor-recovering
    expect(t.interruptKillMs).toBe(30_000) // §11 interrupt hang
  })

  it('overrides named durations from a JSON object', () => {
    const t = resolveTimings({ CCSCX_TEST_TIMINGS: '{"supervisorIdleMs":200,"interruptKillMs":50}' })
    expect(t.supervisorIdleMs).toBe(200)
    expect(t.interruptKillMs).toBe(50)
    expect(t.recoveringHoldMs).toBe(30_000)
  })

  it.each([
    ['not json', 'not json'],
    ['an unknown name', '{"supervisorIdelMs":200}'],
    ['a non-number', '{"supervisorIdleMs":"200"}'],
    ['a negative', '{"supervisorIdleMs":-1}'],
    ['an array', '[1]'],
  ])('rejects %s so a test typo fails loudly', (_label, value) => {
    expect(() => resolveTimings({ CCSCX_TEST_TIMINGS: value })).toThrow(/CCSCX_TEST_TIMINGS/)
  })
})
