import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import { git } from '../helpers/git'
import { taskHarness, type TaskHarness } from '../helpers/tasks'

let harness: TaskHarness
afterEach(async () => { await harness?.close() })

const launch = (model?: string) => harness.launch({ title: 'Model check', prompt: 'x', model })
const ids = ['gpt-6.2-sol', 'gpt-6.2-astra']

it.each(['explicit', 'repo default'])('rejects an unknown %s model before creating anything', async (source) => {
  harness = await taskHarness()
  if (source === 'repo default') writeFileSync(join(harness.fx.repoDir, '.ccscx.json'), JSON.stringify({ defaults: { model: 'sol 6.2' } }))
  await expect(launch(source === 'explicit' ? 'sol-6.2' : undefined)).rejects.toMatchObject({
    code: 'model-unknown', message: expect.stringMatching(/gpt-6\.2-sol.*gpt-6\.2-astra/), hint: [expect.stringContaining('gpt-6.2-sol')],
  })
  const dir = harness.sup.paths.worktreesDir
  expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([])
  expect(git(harness.fx.repoDir, 'branch', '--list', 'ccscx/*')).toBe('')
  expect(harness.sup.registry.list()).toEqual([])
})

it('warns and launches after a model/list error, then retries after back-off', async () => {
  const modelIds = vi.fn<() => string[]>().mockImplementationOnce(() => { throw new Error('catalog unavailable') }).mockReturnValue(ids)
  harness = await taskHarness({ fake: { modelIds } })
  const first = await launch(ids[0])
  expect(first.warnings).toEqual([expect.stringContaining("Model 'gpt-6.2-sol' not checked")])
  expect((await launch(ids[0])).warnings).toEqual(first.warnings)
  expect(modelIds).toHaveBeenCalledTimes(1)
  harness.clock.advance(DEFAULT_TIMINGS.modelListBackoffMs)
  expect((await launch(ids[0])).warnings).toBeUndefined()
  expect(modelIds).toHaveBeenCalledTimes(2)
})

it('skips an unrequested catalog and reuses a successful list across launches until expiry', async () => {
  const modelIds = vi.fn(() => ids)
  harness = await taskHarness({ fake: { modelIds } })
  await launch()
  expect(modelIds).not.toHaveBeenCalled()
  for (const model of ids) expect((await launch(model)).warnings).toBeUndefined()
  expect(modelIds).toHaveBeenCalledTimes(1)
  harness.clock.advance(6 * 60_000)
  await launch(ids[0])
  expect(modelIds).toHaveBeenCalledTimes(2)
})

it('warns and launches when model/list never answers', async () => {
  const modelIds = vi.fn(() => new Promise<string[]>(() => {}))
  harness = await taskHarness({ fake: { modelIds } })
  const result = launch(ids[0])
  await vi.waitFor(() => expect(modelIds).toHaveBeenCalled(), { timeout: 15_000 })
  harness.clock.advance(10_000)
  expect((await result).warnings).toEqual([expect.stringContaining('timed out')])
})
