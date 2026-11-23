// The probe tier (spec §13.3): zero-quota checks against the real pinned Codex, downloaded from its
// GitHub release exactly as the Supervisor installs it. No Turn is ever started, so it costs no
// model quota and needs no login. Run with `npm run test:probe` (network required); CI runs it on
// every PR and nightly.
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connectCodex, type CodexConnection } from '../../src/codex/adapter'
import { APP_SERVER_FLAGS, AppServerHost, type LaunchedAppServer, spawnAppServer, versionFromUserAgent } from '../../src/codex/app-server'
import { CodexPreflight } from '../../src/codex/preflight'
import { prepareCodexHome } from '../../src/codex/home'
import { installCodex, PINNED_CODEX } from '../../src/codex/install'
import { CODEX_SCHEMA_SHA256, CODEX_VERSION } from '../../src/codex/pin'
import { schemaHash } from '../../src/codex/schema-hash'
import { checkStartupConfig } from '../../src/codex/startup-config'
import { systemClock } from '../../src/core/clock'
import { createLogger, nullSink } from '../../src/core/log'
import { ccscxPaths } from '../../src/core/paths'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import { DYNAMIC_TOOLS } from '../../src/task/prompt'
import { makeRepo, shortTempDir, tempDir } from '../helpers/git'

const home = shortTempDir('ccx-probe-')
const userHome = tempDir('ccscx-probe-user-') // never the real HOME, so ~/.codex is out of reach
const codexHome = join(home, 'codex-home')
const env = { ...process.env, HOME: userHome }
let bin = ''
let server: LaunchedAppServer | undefined
let conn: CodexConnection | undefined

beforeAll(async () => {
  bin = await installCodex({ home, pin: PINNED_CODEX })
  prepareCodexHome({ codexHome, userHome })
}, 600_000)

afterAll(async () => {
  conn?.close()
  await server?.stop()
})

describe(`the pinned Codex ${CODEX_VERSION}`, () => {
  it('installs from the release with the embedded checksum', () => {
    expect(bin).toBe(join(home, 'codex', CODEX_VERSION, 'bin', 'codex'))
    const manifest = JSON.parse(readFileSync(join(dirname(dirname(bin)), 'codex-package.json'), 'utf8'))
    expect(manifest).toMatchObject({ version: CODEX_VERSION, entrypoint: 'bin/codex' })
  })

  it('reports the pinned version with --print-startup-config under the ccscx home', async () => {
    await checkStartupConfig({ bin, codexHome, env, version: CODEX_VERSION })
  })

  it('takes the fixed launch flags, answers initialize under the ccscx home, and starts a thread without a Turn', async () => {
    const runDir = join(home, 'run', 'probe')
    execFileSync('mkdir', ['-p', '-m', '700', runDir])
    const socketPath = join(runDir, 'app-server.sock')
    server = await spawnAppServer(bin)({
      socketPath,
      pidPath: join(runDir, 'app-server.pid'),
      codexHome,
      logPath: join(home, 'app-server.log'),
      env,
      clock: systemClock,
      timings: DEFAULT_TIMINGS,
    })
    expect(APP_SERVER_FLAGS).toContain('--disable')
    conn = await connectCodex(socketPath, { clientInfo: { name: 'ccscx-probe', title: null, version: '0.0.0' } })

    expect(versionFromUserAgent(conn.serverInfo.userAgent)).toBe(CODEX_VERSION)
    expect(conn.serverInfo.codexHome).toBe(realpathSync(codexHome))

    const account = await conn.request('account/read', {})
    expect(account.requiresOpenaiAuth).toBe(true) // so preflight's login check (account null + requiresOpenaiAuth) holds
    expect(account.account).toBeNull() // nobody is logged in under this temp home

    const repo = makeRepo()
    const started = await conn.request('thread/start', {
      cwd: repo,
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      config: { 'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': [repo] },
      dynamicTools: DYNAMIC_TOOLS,
    })
    expect(started.thread.id).toMatch(/[0-9a-f-]{36}/)

    const loaded = await conn.request('thread/loaded/list', {})
    expect(loaded.data).toContain(started.thread.id)
    const read = await conn.request('thread/read', { threadId: started.thread.id, includeTurns: false })
    expect(read.thread.status.type).not.toBe('active')
  }, 120_000)

  it('is adopted by the Supervisor and fails preflight with codex-not-logged-in under an empty home', async () => {
    const log = createLogger({ component: 'probe', level: 'error', sink: nullSink, clock: systemClock })
    const paths = ccscxPaths(home, 'probe') // the run dir the server above listens in
    const host = new AppServerHost({ paths, env: { ...env, CCSCX_CODEX_PATH: bin }, clock: systemClock, timings: DEFAULT_TIMINGS, log })
    const preflight = new CodexPreflight({ paths, env: { ...env, CCSCX_CODEX_PATH: bin }, host, clock: systemClock, log })
    try {
      await expect(preflight.atLaunch({})).rejects.toMatchObject({ code: 'codex-not-logged-in' })
      expect(await host.draining()).toBe(false) // the pinned version: adopted, not drained
    } finally {
      ;(await host.any()).close()
    }
  }, 120_000)

  it('emits the protocol schema ccscx was built against', () => {
    const out = join(tempDir('ccscx-probe-schema-'), 'schema')
    execFileSync(bin, ['app-server', 'generate-json-schema', '--experimental', '--out', out], { env: { ...env, CODEX_HOME: codexHome } })
    expect(schemaHash(out)).toBe(CODEX_SCHEMA_SHA256)
  }, 120_000)
})
