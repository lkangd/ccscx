// The CLI shim (spec §13.1): every MCP server start writes `$CCSCX_HOME/bin/ccscx` atomically,
// unless the shim already there records a newer version.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { shimVersion, writeShim } from '../../src/mcp/shim'
import { tempDir } from '../helpers/git'

describe('the shim', () => {
  it('records the version, bundle and node paths, and runs the bundle with node', () => {
    const home = tempDir()
    const bundle = join(tempDir(), "my bundle's.js")
    writeFileSync(bundle, 'console.log(JSON.stringify(process.argv.slice(2)))\n')
    expect(writeShim({ home, version: '0.2.0', bundlePath: bundle, nodePath: process.execPath })).toBe('written')
    const shim = join(home, 'bin', 'ccscx')
    expect(statSync(shim).mode & 0o777).toBe(0o755)
    expect(shimVersion(readFileSync(shim, 'utf8'))).toBe('0.2.0')
    expect(readFileSync(shim, 'utf8')).toContain(bundle)
    expect(execFileSync(shim, ['list', 'a b'], { encoding: 'utf8' }).trim()).toBe('["list","a b"]')
    expect(readdirSync(join(home, 'bin'))).toEqual(['ccscx']) // no temp file left behind
  })

  it('replaces an older or equal shim, but never a newer one', () => {
    const home = tempDir()
    const w = (version: string, bundlePath: string) => writeShim({ home, version, bundlePath, nodePath: process.execPath })
    expect(w('0.2.0', '/a.js')).toBe('written')
    expect(w('0.2.0', '/b.js')).toBe('written')
    expect(readFileSync(join(home, 'bin', 'ccscx'), 'utf8')).toContain('/b.js')
    expect(w('0.1.9', '/c.js')).toBe('kept-newer')
    expect(readFileSync(join(home, 'bin', 'ccscx'), 'utf8')).toContain('/b.js')
    expect(w('0.10.0', '/d.js')).toBe('written')
    expect(shimVersion(readFileSync(join(home, 'bin', 'ccscx'), 'utf8'))).toBe('0.10.0')
  })

  it('overwrites a file that is not a ccscx shim', () => {
    const home = tempDir()
    expect(writeShim({ home, version: '0.1.0', bundlePath: '/a.js', nodePath: '/n' })).toBe('written')
    writeFileSync(join(home, 'bin', 'ccscx'), 'junk')
    expect(writeShim({ home, version: '0.1.0', bundlePath: '/a.js', nodePath: '/n' })).toBe('written')
    expect(existsSync(join(home, 'bin', 'ccscx'))).toBe(true)
  })
})
