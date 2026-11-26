// test:live is opt-in and refuses to start without a login (spec §13.3): it spends real Codex
// quota, so it must say why it won't run before it does anything.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CODEX_VERSION } from '../../src/codex/pin'
import { tempDir } from '../helpers/git'
import { liveSetup } from '../live/setup'

function homes() {
  const ccscxHome = tempDir('ccscx-live-home-')
  const userHome = tempDir('ccscx-live-user-')
  return { ccscxHome, userHome, env: { CCSCX_HOME: ccscxHome, HOME: userHome, CCSCX_LIVE: '1' } as NodeJS.ProcessEnv }
}

describe('liveSetup', () => {
  it('refuses without CCSCX_LIVE=1, naming the cost and the command', () => {
    const { env } = homes()
    delete env.CCSCX_LIVE
    expect(() => liveSetup(env)).toThrow(/opt-in.*spends your Codex quota[\s\S]*CCSCX_LIVE=1 npm run test:live/)
  })

  it('refuses without a login, with the login command for the ccscx Codex home', () => {
    const { env, ccscxHome } = homes()
    const bin = join(ccscxHome, 'codex', CODEX_VERSION, 'bin', 'codex')
    expect(() => liveSetup(env)).toThrow(`not logged in to Codex: no ${join(ccscxHome, 'codex-home', 'auth.json')}`)
    expect(() => liveSetup(env)).toThrow(`CODEX_HOME=${join(ccscxHome, 'codex-home')} ${bin} login`)
  })

  it("uses the ccscx Codex home's login first, then ~/.codex's, and the cheapest model at low reasoning", () => {
    const { env, ccscxHome, userHome } = homes()
    mkdirSync(join(userHome, '.codex'))
    writeFileSync(join(userHome, '.codex', 'auth.json'), '{}')
    expect(liveSetup(env)).toMatchObject({ login: join(userHome, '.codex', 'auth.json'), model: 'gpt-5.4-mini', reasoning: 'low' })
    mkdirSync(join(ccscxHome, 'codex-home'))
    writeFileSync(join(ccscxHome, 'codex-home', 'auth.json'), '{}')
    expect(liveSetup(env).login).toBe(join(ccscxHome, 'codex-home', 'auth.json'))
    expect(liveSetup({ ...env, CCSCX_LIVE_MODEL: 'gpt-x', CCSCX_LIVE_REASONING: 'minimal' })).toMatchObject({ model: 'gpt-x', reasoning: 'minimal' })
  })

  it('takes the pinned binary from CCSCX_CODEX_PATH or the ccscx install, else installs it there', () => {
    const { env, ccscxHome } = homes()
    mkdirSync(join(ccscxHome, 'codex-home'))
    writeFileSync(join(ccscxHome, 'codex-home', 'auth.json'), '{}')
    expect(liveSetup(env)).toMatchObject({ bin: null, installHome: ccscxHome })
    const bin = join(ccscxHome, 'codex', CODEX_VERSION, 'bin', 'codex')
    mkdirSync(join(ccscxHome, 'codex', CODEX_VERSION, 'bin'), { recursive: true })
    writeFileSync(bin, '')
    expect(liveSetup(env).bin).toBe(bin)
    expect(() => liveSetup({ ...env, CCSCX_CODEX_PATH: '/nope/codex' })).toThrow('CCSCX_CODEX_PATH does not exist: /nope/codex')
  })
})
