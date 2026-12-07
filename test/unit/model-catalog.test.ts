import { expect, it, vi } from 'vitest'
import { ModelCatalog, readModelIds } from '../../src/codex/model-catalog'
import { resolveTimings } from '../../src/core/timings'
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

it('warns on RPC errors and timeouts without caching either failure', async () => {
  const read = vi.fn<() => Promise<string[]>>().mockRejectedValueOnce(new Error('unavailable')).mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(ids)
  const clock = new ManualClock()
  const timings = resolveTimings({ CCSCX_TEST_TIMINGS: '{"modelListTimeoutMs":7}' })
  const catalog = new ModelCatalog(clock, read, timings.modelListTimeoutMs)
  expect(await catalog.check(ids[0])).toEqual([expect.stringContaining('unavailable')])
  const pending = catalog.check(ids[0])
  clock.advance(7)
  expect(await pending).toEqual([expect.stringContaining('timed out')])
  expect(await catalog.check(ids[0])).toEqual([])
})
