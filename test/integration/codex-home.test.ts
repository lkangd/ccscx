// The ccscx Codex home (spec §4.2): `$CCSCX_HOME/codex-home/`, with the user's `~/.codex/auth.json`
// symlinked in when it exists, else the home's own login.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { prepareCodexHome } from '../../src/codex/home'
import { tempDir } from '../helpers/git'

function setup() {
  const userHome = tempDir('ccscx-user-')
  const codexHome = join(tempDir('ccscx-home-'), 'codex-home')
  const userAuth = join(userHome, '.codex', 'auth.json')
  const homeAuth = join(codexHome, 'auth.json')
  const userLogin = () => {
    mkdirSync(join(userHome, '.codex'), { recursive: true })
    writeFileSync(userAuth, '{"user":true}')
  }
  return { userHome, codexHome, userAuth, homeAuth, userLogin }
}

describe('prepareCodexHome', () => {
  it("creates the home and symlinks the user's auth.json into it", () => {
    const s = setup()
    s.userLogin()

    expect(prepareCodexHome({ codexHome: s.codexHome, userHome: s.userHome })).toBe('linked')

    expect(lstatSync(s.homeAuth).isSymbolicLink()).toBe(true)
    expect(readlinkSync(s.homeAuth)).toBe(s.userAuth)
    expect(readFileSync(s.homeAuth, 'utf8')).toBe('{"user":true}')
    // Idempotent.
    expect(prepareCodexHome({ codexHome: s.codexHome, userHome: s.userHome })).toBe('linked')
  })

  it('uses the home’s own auth.json when the user has none', () => {
    const s = setup()
    mkdirSync(s.codexHome, { recursive: true })
    writeFileSync(s.homeAuth, '{"own":true}')

    expect(prepareCodexHome({ codexHome: s.codexHome, userHome: s.userHome })).toBe('own')
  })

  it('keeps a login made under the ccscx home even once the user logs in too', () => {
    const s = setup()
    mkdirSync(s.codexHome, { recursive: true })
    writeFileSync(s.homeAuth, '{"own":true}')
    s.userLogin()

    expect(prepareCodexHome({ codexHome: s.codexHome, userHome: s.userHome })).toBe('own')
    expect(readFileSync(s.homeAuth, 'utf8')).toBe('{"own":true}')
  })

  it('reports missing with neither, and drops a dangling link so Codex never writes into ~/.codex', () => {
    const s = setup()
    mkdirSync(s.codexHome, { recursive: true })
    symlinkSync(s.userAuth, s.homeAuth) // the user logged out since

    expect(prepareCodexHome({ codexHome: s.codexHome, userHome: s.userHome })).toBe('missing')
    expect(existsSync(s.homeAuth) || lstatSafe(s.homeAuth)).toBe(false)
  })

  it('repoints a link to somewhere else at the user’s auth.json', () => {
    const s = setup()
    s.userLogin()
    mkdirSync(s.codexHome, { recursive: true })
    symlinkSync(join(s.userHome, 'elsewhere.json'), s.homeAuth)

    expect(prepareCodexHome({ codexHome: s.codexHome, userHome: s.userHome })).toBe('linked')
    expect(readlinkSync(s.homeAuth)).toBe(s.userAuth)
  })
})

function lstatSafe(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}
