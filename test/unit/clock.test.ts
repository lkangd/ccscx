import { describe, expect, it } from 'vitest'
import { systemClock } from '../../src/core/clock'
import { ManualClock } from '../helpers/manual-clock'

describe('ManualClock', () => {
  it('starts at the given time and only moves when advanced', () => {
    const c = new ManualClock(Date.parse('2026-01-01T00:00:00Z'))
    expect(new Date(c.now()).toISOString()).toBe('2026-01-01T00:00:00.000Z')
    c.advance(1500)
    expect(new Date(c.now()).toISOString()).toBe('2026-01-01T00:00:01.500Z')
  })

  it('fires due timers in time order, with now set to each due time', () => {
    const c = new ManualClock(0)
    const fired: string[] = []
    c.setTimeout(() => fired.push(`b@${c.now()}`), 200)
    c.setTimeout(() => fired.push(`a@${c.now()}`), 100)
    c.setTimeout(() => fired.push(`c@${c.now()}`), 300)
    c.advance(250)
    expect(fired).toEqual(['a@100', 'b@200'])
    expect(c.now()).toBe(250)
    c.advance(50)
    expect(fired).toEqual(['a@100', 'b@200', 'c@300'])
  })

  it('fires timers scheduled by a firing timer when they fall due within the advance', () => {
    const c = new ManualClock(0)
    const fired: number[] = []
    c.setTimeout(() => {
      fired.push(c.now())
      c.setTimeout(() => fired.push(c.now()), 10)
    }, 10)
    c.advance(25)
    expect(fired).toEqual([10, 20])
  })

  it('does not fire cleared timers', () => {
    const c = new ManualClock(0)
    let fired = false
    const t = c.setTimeout(() => (fired = true), 10)
    c.clearTimeout(t)
    c.advance(100)
    expect(fired).toBe(false)
    expect(c.pending()).toBe(0)
  })

  it('advanceAsync lets awaited code schedule its next timer before moving on', async () => {
    const c = new ManualClock(0)
    const fired: number[] = []
    const loop = async () => {
      for (let i = 0; i < 3; i++) {
        await new Promise<void>((r) => c.setTimeout(r, 10))
        fired.push(c.now())
      }
    }
    const done = loop()
    await c.advanceAsync(30)
    await done
    expect(fired).toEqual([10, 20, 30])
  })
})

describe('systemClock', () => {
  it('tracks wall time and runs real timers', async () => {
    expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(50)
    await new Promise<void>((r) => systemClock.setTimeout(r, 5))
    let fired = false
    systemClock.clearTimeout(systemClock.setTimeout(() => (fired = true), 1))
    await new Promise((r) => setTimeout(r, 10))
    expect(fired).toBe(false)
  })
})
