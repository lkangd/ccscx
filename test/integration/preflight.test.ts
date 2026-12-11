// Preflight (spec §7.2): the first `launch` in a Supervisor's lifetime checks the pinned binary, its
// version and config, the login and the Codex home, and caches the result.
import { lstatSync, mkdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mcpHarness } from '../helpers/mcp'
import { CODEX_VERSION } from '../../src/codex/pin'
import { toolHint } from '../../src/commands/hint'
import { CcscxError } from '../../src/core/errors'
import { type TaskHarness, type TaskHarnessOptions, taskHarness } from '../helpers/tasks'

const WAIT = { timeout: 15_000, interval: 10 }

let h: TaskHarness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

async function harness(opts: TaskHarnessOptions = {}) {
  h = await taskHarness(opts)
  return h
}

const launch = (t: TaskHarness) => t.launch({ title: 'Fix login', prompt: 'Fix it.' })

describe('preflight', () => {
  it('uses the launching MCP session’s settings rather than the Supervisor’s', async () => {
    const t = await harness()
    const dir = join(t.fx.repoDir, 'planner-settings')
    mkdirSync(dir)
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ crossSessionInbound: 'refuse' }))
    const planner = await mcpHarness(t, { claudeConfigDir: dir })
    try {
      const result = await planner.call<{ warnings: string[] }>('launch', { title: 'Feature', prompt: 'Add it.' })
      expect(result.warnings).toContainEqual(expect.stringContaining('crossSessionInbound is refuse'))
    } finally { await planner.close() }
  })

  it('uses Supervisor settings only when the launch omits the config directory', async () => {
    const t = await harness()
    const dir = join(t.fx.repoDir, 'supervisor-settings')
    mkdirSync(dir)
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ crossSessionInbound: 'hold' }))
    t.fx.env.CLAUDE_CONFIG_DIR = dir
    expect((await launch(t)).warnings).toContainEqual(expect.stringContaining('crossSessionInbound is hold'))
    const result = await t.launch({ title: 'Other planner', prompt: 'Continue.', claudeConfigDir: null })
    expect(result.warnings ?? []).not.toContainEqual(expect.stringContaining('crossSessionInbound is hold'))
  })

  it.each(['hold', 'refuse'])('launch warns but succeeds when inbound is %s', async (value) => {
    const t = await harness()
    mkdirSync(join(t.fx.repoDir, '.claude'))
    writeFileSync(join(t.fx.repoDir, '.claude/settings.local.json'), JSON.stringify({ crossSessionInbound: value }))
    const result = await launch(t)
    expect(result.warnings).toContainEqual(expect.stringMatching(new RegExp(`crossSessionInbound.*${value}.*accept.*unset`)))
  })

  it('fails launch with codex-version-mismatch when --print-startup-config reports another version', async () => {
    const t = await harness({ codexVersion: '0.167.0' })

    const err = await launch(t).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(CcscxError)
    expect(err).toMatchObject({ code: 'codex-version-mismatch' })
    expect((err as Error).message).toContain('0.167.0')
    expect((err as Error).message).toContain(CODEX_VERSION)
    expect(t.sup.registry.list()).toEqual([]) // no Task was created
  })

  it('fails launch with codex-not-logged-in and the login command when nobody is logged in', async () => {
    const t = await harness({ fake: { account: null } })

    const err = (await launch(t).catch((e: unknown) => e)) as CcscxError

    expect(err.code).toBe('codex-not-logged-in')
    const codexHome = join(t.fx.home, 'codex-home')
    expect(err.message).toContain(`CODEX_HOME=${codexHome} ${t.fx.env.CCSCX_CODEX_PATH} login`)
    expect(toolHint(err.hint)).toBe(`log in once with CODEX_HOME=${codexHome} ${t.fx.env.CCSCX_CODEX_PATH} login`)
    expect(t.sup.registry.list()).toEqual([])
  })

  it("links the user's ~/.codex/auth.json into the ccscx Codex home", async () => {
    const t = await harness({ env: {} })
    const userAuth = join(t.fx.env.HOME!, '.codex', 'auth.json')
    mkdirSync(join(t.fx.env.HOME!, '.codex'))
    writeFileSync(userAuth, '{}')

    await launch(t)

    const homeAuth = join(t.fx.home, 'codex-home', 'auth.json')
    expect(lstatSync(homeAuth).isSymbolicLink()).toBe(true)
    expect(readlinkSync(homeAuth)).toBe(userAuth)
  })

  it('fails launch with codex-home-mismatch when the app-server runs under another home', async () => {
    const t = await harness({ fake: { codexHome: '/somewhere/else' } })

    const err = (await launch(t).catch((e: unknown) => e)) as CcscxError

    expect(err.code).toBe('codex-home-mismatch')
    expect(err.message).toContain('/somewhere/else')
  })

  it('runs once per Supervisor: a later launch reuses the result', async () => {
    const t = await harness()

    const a = await launch(t)
    await vi.waitFor(() => expect(t.doc(a.task).status).toBe('idle'), WAIT)
    await launch(t)

    expect(t.codexCalls().filter((c) => c.includes('--print-startup-config'))).toHaveLength(1)
  })

  it('warns, without failing, when the inbox socket is missing', async () => {
    const t = await harness()

    const r = await t.launch({ title: 'Fix login', prompt: 'Fix it.', inboxSocket: '/nonexistent/inbox.sock' })

    expect(r.warnings).toEqual([expect.stringMatching(/inbox socket/)])
  })

  it('records the Codex version the Task ran on', async () => {
    const t = await harness()
    const r = await launch(t)
    await vi.waitFor(() => expect(t.doc(r.task).status).toBe('idle'), WAIT)
    expect(t.doc(r.task).codexVersion).toBe(CODEX_VERSION)
  })
})
