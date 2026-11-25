import { mkdtempSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ccscxPaths, registryDir, resolveHome, shortHash } from '../../src/core/paths'

const tmp = () => mkdtempSync(join(tmpdir(), 'ccscx-paths-'))

describe('CCSCX_HOME', () => {
  it('defaults to ~/.ccscx', () => {
    const home = realpathSync(tmp())
    expect(resolveHome({ HOME: home })).toEqual({ home: join(home, '.ccscx'), isDefault: true })
  })

  it('uses CCSCX_HOME when set, canonicalised through symlinks', () => {
    const dir = tmp()
    symlinkSync(dir, join(dir, 'link'))
    const r = resolveHome({ HOME: '/nonexistent', CCSCX_HOME: join(dir, 'link', 'dev-home') })
    expect(r).toEqual({ home: join(realpathSync(dir), 'dev-home'), isDefault: false })
  })

  it('treats CCSCX_HOME pointing at ~/.ccscx as the default', () => {
    const home = realpathSync(tmp())
    expect(resolveHome({ HOME: home, CCSCX_HOME: join(home, '.ccscx') }).isDefault).toBe(true)
  })

  it('ignores an empty CCSCX_HOME', () => {
    const home = realpathSync(tmp())
    expect(resolveHome({ HOME: home, CCSCX_HOME: '' }).home).toBe(join(home, '.ccscx'))
  })
})

describe('shortHash', () => {
  it('is the first 12 hex chars of sha256', () => {
    // sha256("abc") = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
    expect(shortHash('abc')).toBe('ba7816bf8f01')
  })
})

describe('ccscxPaths', () => {
  it('lays out run, logs, worktrees, codex and the shim under the home (spec §2.2)', () => {
    const p = ccscxPaths('/h', 'abc123')
    expect(p).toEqual({
      home: '/h',
      runDir: '/h/run/abc123',
      supervisorSock: '/h/run/abc123/supervisor.sock',
      supervisorLock: '/h/run/abc123/supervisor.lock',
      appServerSock: '/h/run/abc123/app-server.sock',
      appServerPid: '/h/run/abc123/app-server.pid',
      logsDir: '/h/logs/abc123',
      worktreesDir: '/h/worktrees/abc123',
      codexHome: '/h/codex-home',
      usage: '/h/usage.json',
      shim: '/h/bin/ccscx',
    })
  })

  it('keeps socket paths well under the 104-byte macOS limit for a typical home', () => {
    const p = ccscxPaths('/Users/someone-with-a-long-name/.ccscx', shortHash('/Users/x/repo/.git'))
    expect(Buffer.byteLength(p.supervisorSock)).toBeLessThan(104)
    expect(Buffer.byteLength(p.appServerSock)).toBeLessThan(104)
  })
})

describe('registryDir', () => {
  it('is <git-common-dir>/ccscx/registry for the default home', () => {
    expect(registryDir('/r/.git', { home: '/u/.ccscx', isDefault: true })).toBe('/r/.git/ccscx/registry')
  })

  it('is namespaced by a home hash for a non-default home', () => {
    const a = registryDir('/r/.git', { home: '/dev/a', isDefault: false })
    const b = registryDir('/r/.git', { home: '/dev/b', isDefault: false })
    expect(a).toMatch(/^\/r\/\.git\/ccscx-[0-9a-f]{12}\/registry$/)
    expect(b).not.toBe(a)
    expect(registryDir('/r/.git', { home: '/dev/a', isDefault: false })).toBe(a)
  })
})
