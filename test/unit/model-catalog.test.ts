import { expect, it, vi } from 'vitest'
import { ModelCatalog, readModelIds } from '../../src/codex/model-catalog'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import { ManualClock } from '../helpers/manual-clock'

const ids = ['gpt-6.2-astra', 'gpt-6.2-sol']

it('requests the first page with a null cursor and follows nextCursor until null', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce({ data: [{ id: ids[0] }], nextCursor: 'page-2' })
    .mockResolvedValueOnce({ data: [{ id: ids[1] }], nextCursor: null })
  expect(await readModelIds({ request })).toEqual(ids)
  expect(request.mock.calls).toStrictEqual([
    ['model/list', { cursor: null, limit: null, includeHidden: true }],
    ['model/list', { cursor: 'page-2', limit: null, includeHidden: true }],
  ])
})

it.each(['sol-6.2', 'sol 6.2'])('suggests the nearest token set for %s and lists every ID', async (model) => {
  const catalog = new ModelCatalog(new ManualClock(), async () => ids)
  await expect(catalog.check(model)).rejects.toMatchObject({ code: 'model-unknown', message: expect.stringContaining(ids.join(', ')), hint: [expect.stringContaining('gpt-6.2-sol')] })
})

it('reuses a successful list for minutes and skips absent models', async () => {
  const read = vi.fn(async () => ids)
  const clock = new ManualClock()
  const catalog = new ModelCatalog(clock, read)
  expect(await catalog.check(null)).toEqual([])
  expect(read).not.toHaveBeenCalled()
  for (const model of ids) expect(await catalog.check(model)).toEqual([])
  expect(read).toHaveBeenCalledTimes(1)
  clock.advance(6 * 60_000)
  await catalog.check(ids[0])
  expect(read).toHaveBeenCalledTimes(2)
})

it('shares a timeout across checks and retries when the back-off from failure expires', async () => {
  let finishLate!: (ids: string[]) => void
  const read = vi.fn<() => Promise<string[]>>()
    .mockImplementationOnce(() => new Promise(resolve => { finishLate = resolve }))
    .mockResolvedValue(ids)
  const clock = new ManualClock(Date.parse('2026-01-01T12:34:58Z'))
  const catalog = new ModelCatalog(clock, read)
  const warning = (model: string) => [`Model '${model}' not checked: model/list failed at 12:35 UTC (request timed out); launching anyway`]

  const first = catalog.check(ids[0])
  const concurrent = catalog.check(ids[1])
  expect(read).toHaveBeenCalledTimes(1)
  clock.advance(DEFAULT_TIMINGS.modelListTimeoutMs)
  expect(await first).toEqual(warning(ids[0]!))
  expect(await concurrent).toEqual(warning(ids[1]!))

  finishLate([])
  await Promise.resolve()
  clock.advance(DEFAULT_TIMINGS.modelListBackoffMs - 1)
  expect(await catalog.check('other')).toEqual(warning('other'))
  expect(await catalog.check(null)).toEqual([])
  expect(read).toHaveBeenCalledTimes(1)

  clock.advance(1)
  expect(await catalog.check(ids[0])).toEqual([])
  await expect(catalog.check('other')).rejects.toMatchObject({ code: 'model-unknown' })
  expect(read).toHaveBeenCalledTimes(2)
})

it('backs off on an RPC error and preserves the reason until the retry', async () => {
  const clock = new ManualClock()
  const read = vi.fn<() => Promise<string[]>>().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(ids)
  const catalog = new ModelCatalog(clock, read, { modelListTimeoutMs: 5, modelListBackoffMs: 10 })
  const warning = ["Model 'unknown' not checked: model/list failed at 00:00 UTC (unavailable); launching anyway"]
  expect(await catalog.check('unknown')).toEqual(warning)
  clock.advance(9)
  expect(await catalog.check('unknown')).toEqual(warning)
  expect(read).toHaveBeenCalledTimes(1)
  clock.advance(1)
  expect(await catalog.check(ids[0])).toEqual([])
  expect(read).toHaveBeenCalledTimes(2)
})
