// Installing the pinned Codex on demand (spec §4.1): download to a temp dir, verify the embedded
// SHA256, extract, rename into $CCSCX_HOME/codex/<version>/, under a file lock shared across repos.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installCodex } from '../../src/codex/install'
import { CODEX_VERSION } from '../../src/codex/pin'
import { makeCodexPackage, type PackageServer, servePackage, testPin } from '../helpers/codex-package'
import { tempDir } from '../helpers/git'

let server: PackageServer | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
})

describe('installCodex', () => {
  it('fails a corrupted download with a hash mismatch and leaves nothing under codex/<version>/', async () => {
    const pkg = makeCodexPackage()
    const corrupted = Buffer.from(pkg.bytes)
    corrupted[corrupted.length - 10]! ^= 0xff
    server = await servePackage(corrupted)
    const home = tempDir()

    const err = await installCodex({ home, pin: testPin(server.url, pkg.sha256) }).catch((e: unknown) => e)

    expect(err).toMatchObject({ code: 'codex-install-failed' })
    expect((err as Error).message).toMatch(/hash mismatch/)
    expect((err as Error).message).toContain(pkg.sha256)
    expect(existsSync(join(home, 'codex', CODEX_VERSION))).toBe(false)
    expect(readdirSync(join(home, 'codex')).filter((f) => !f.endsWith('.lock'))).toEqual([])
  })

  it('installs the verified package and runs it by absolute path', async () => {
    const pkg = makeCodexPackage()
    server = await servePackage(pkg.bytes)
    const home = tempDir()

    const bin = await installCodex({ home, pin: testPin(server.url, pkg.sha256) })

    expect(bin).toBe(join(home, 'codex', CODEX_VERSION, 'bin', 'codex'))
    const out = execFileSync(bin, ['app-server', '--print-startup-config'], { encoding: 'utf8' })
    expect(JSON.parse(out)).toMatchObject({ appServerVersion: CODEX_VERSION })
    expect(readdirSync(join(home, 'codex')).filter((f) => !f.endsWith('.lock'))).toEqual([CODEX_VERSION])

    // Already installed: no second download.
    await installCodex({ home, pin: testPin(server.url, pkg.sha256) })
    expect(server.requests()).toBe(1)
  })

  it('downloads once when two repos install at the same time', async () => {
    const pkg = makeCodexPackage()
    server = await servePackage(Buffer.concat([pkg.bytes]), { chunkDelayMs: 20 })
    const home = tempDir()
    const pin = testPin(server.url, pkg.sha256)

    const [a, b] = await Promise.all([installCodex({ home, pin }), installCodex({ home, pin })])

    expect(a).toBe(b)
    expect(server.requests()).toBe(1)
    expect(existsSync(a)).toBe(true)
  })

  it('refuses a platform the pin has no package for', async () => {
    const home = tempDir()
    const err = await installCodex({ home, pin: { version: CODEX_VERSION, packages: {} } }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'codex-not-installed' })
    expect((err as Error).message).toMatch(/no pinned Codex .* for/)
  })
})
