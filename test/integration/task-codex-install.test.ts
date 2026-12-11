// A Task's `starting` installs the pinned Codex when it isn't there yet (spec §3.1, §3.5, §4.1).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CODEX_VERSION } from '../../src/codex/pin'
import { makeCodexPackage, type PackageServer, servePackage, testPin } from '../helpers/codex-package'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const WAIT = { timeout: 15_000, interval: 10 }

let h: TaskHarness | undefined
let server: PackageServer | undefined
afterEach(async () => {
  await h?.close()
  await server?.close()
  h = server = undefined
})

describe('installing Codex while starting', () => {
  it('installs once, then runs the Turn and records the Codex version', async () => {
    const pkg = makeCodexPackage()
    server = await servePackage(pkg.bytes)
    h = await taskHarness({ codexPin: testPin(server.url, pkg.sha256), userLogin: true })
    const r = await h.launch({ title: 'Fix login', prompt: 'Fix it.' })
    await vi.waitFor(() => expect(h!.doc(r.task).status).toBe('idle'), WAIT)

    expect(server.requests()).toBe(1)
    expect(existsSync(join(h.fx.home, 'codex', CODEX_VERSION, 'bin', 'codex'))).toBe(true)
    expect(h.doc(r.task).codexVersion).toBe(CODEX_VERSION)
    expect(h.doc(r.task).progress?.installing ?? null).toBeNull()
  })

  it('records `installing codex <version>` in the Registry while the download runs', async () => {
    const pkg = makeCodexPackage()
    server = await servePackage(pkg.bytes, { chunkDelayMs: 300 }) // the response ends 300 ms after its one chunk
    h = await taskHarness({ codexPin: testPin(server.url, pkg.sha256), userLogin: true })
    const r = await h.launch({ title: 'Fix login', prompt: 'Fix it.' })

    await vi.waitFor(() => expect(h!.doc(r.task).progress?.installing).toBe(`installing codex ${CODEX_VERSION}`), WAIT)
    expect(h.doc(r.task).status).toBe('starting')
    expect((await h.status(r.task)).progress?.installing).toBe(`installing codex ${CODEX_VERSION}`)
    await vi.waitFor(() => expect(h!.doc(r.task).status).toBe('idle'), WAIT)
  })

  it('fails the Task at stage codex-install on a hash mismatch', async () => {
    const pkg = makeCodexPackage()
    server = await servePackage(pkg.bytes)
    h = await taskHarness({ codexPin: testPin(server.url, 'f'.repeat(64)), userLogin: true })

    const r = await h.launch({ title: 'Fix login', prompt: 'Fix it.' })

    await vi.waitFor(() => expect(h!.doc(r.task).status).toBe('failed'), WAIT)
    expect(h.doc(r.task).failure).toMatchObject({ stage: 'codex-install', message: expect.stringMatching(/hash mismatch/) })
    expect(existsSync(join(h.fx.home, 'codex', CODEX_VERSION))).toBe(false)
  })

  it('fails the Task at stage codex-install when the installed binary reports another version', async () => {
    const pkg = makeCodexPackage({ version: '0.167.0' })
    server = await servePackage(pkg.bytes)
    h = await taskHarness({ codexPin: testPin(server.url, pkg.sha256), userLogin: true })

    const r = await h.launch({ title: 'Fix login', prompt: 'Fix it.' })

    await vi.waitFor(() => expect(h!.doc(r.task).status).toBe('failed'), WAIT)
    expect(h.doc(r.task).failure).toMatchObject({ stage: 'codex-install', message: expect.stringMatching(/0\.167\.0/) })
  })
})
