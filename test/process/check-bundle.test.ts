import { copyFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { bundlePath, runNode } from '../helpers/bundle'
import { tempDir } from '../helpers/git'

const checkBundle = fileURLToPath(new URL('../../scripts/check-bundle.mjs', import.meta.url))
const hooksModule = fileURLToPath(new URL('../../plugin/hooks/register.js', import.meta.url))

describe('check:bundle (the CI staleness check)', () => {
  it('passes for a bundle that matches a fresh build', async () => {
    const copy = join(tempDir(), 'ccscx.js')
    copyFileSync(bundlePath, copy)
    const r = await runNode(checkBundle, [copy])
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
  })

  it('fails for a stale bundle', async () => {
    const copy = join(tempDir(), 'ccscx.js')
    copyFileSync(bundlePath, copy)
    appendFileSync(copy, '// edited\n')
    const r = await runNode(checkBundle, [copy])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('stale')
    expect(r.stderr).toContain('npm run build')
  })

  it('fails when the bundle is missing', async () => {
    const r = await runNode(checkBundle, [join(tempDir(), 'missing.js')])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('missing')
  })

  it('fails for a stale hooks module even when the CLI bundle matches', async () => {
    const copy = join(tempDir(), 'register.js')
    copyFileSync(hooksModule, copy)
    appendFileSync(copy, '// edited\n')
    const result = await runNode(checkBundle, [bundlePath, copy])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('register.js is stale')
  })

  it('fails when the hooks module is missing even when the CLI bundle matches', async () => {
    const result = await runNode(checkBundle, [bundlePath, join(tempDir(), 'register.js')])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('register.js is missing')
  })
})
