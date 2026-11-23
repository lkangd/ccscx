import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { bundleScript, runNode } from '../helpers/bundle'

let script: string
beforeAll(async () => {
  script = await bundleScript(fileURLToPath(new URL('./fixtures/crash-point.ts', import.meta.url)))
})

describe('crashPoint', () => {
  it('is inert when CCSCX_TEST_CRASH_AT is unset', async () => {
    const env = { ...process.env }
    delete env.CCSCX_TEST_CRASH_AT
    const r = await runNode(script, [], { env })
    expect(r).toMatchObject({ code: 0, signal: null, stdout: 'before\nafter\n' })
  })

  it('is inert when CCSCX_TEST_CRASH_AT names another point', async () => {
    const r = await runNode(script, [], { env: { ...process.env, CCSCX_TEST_CRASH_AT: 'other.point' } })
    expect(r).toMatchObject({ code: 0, stdout: 'before\nafter\n' })
  })

  it('SIGKILLs the process at the named point', async () => {
    const r = await runNode(script, [], { env: { ...process.env, CCSCX_TEST_CRASH_AT: 'fixture.middle' } })
    expect(r).toMatchObject({ code: null, signal: 'SIGKILL', stdout: 'before\n' })
  })
})
