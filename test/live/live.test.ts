// test:live (spec §13.3): the 7 scenarios on the real pinned Codex, each on its own temp repo and
// temp CCSCX_HOME, recording every app-server message in both directions to
// test/fixtures/codex/<version>/<scenario>.jsonl. It spends real quota (the cheapest model at low
// reasoning by default), so it is opt-in and local only: never part of `npm test` or CI.
//
//   CCSCX_LIVE=1 npm run test:live                    all 7
//   CCSCX_LIVE=1 npm run test:live -- -t ask-reply    one
//   CCSCX_LIVE_MODEL=… CCSCX_LIVE_REASONING=…         another model or effort
//
// A scenario that fails still writes its transcript, as `<scenario>.failed.jsonl` (gitignored).
// Commit the `.jsonl` files, then run `npm test`: the contract test says which fake scripts in
// test/live/scenarios.ts need changing to match.
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { connectCodex } from '../../src/codex/adapter'
import { spawnAppServer, versionFromUserAgent } from '../../src/codex/app-server'
import { installCodex } from '../../src/codex/install'
import { CODEX_VERSION } from '../../src/codex/pin'
import { systemClock } from '../../src/core/clock'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import { replayScenario, transcriptDir } from '../contract/replay'
import { loadCodexSchema } from '../contract/schema'
import { contractDiff, envSecrets, redact, serializeTranscript, type WireLine } from '../contract/transcript'
import { shortTempDir, tempDir } from '../helpers/git'
import { liveHost } from './host'
import { SCENARIOS } from './scenarios'
import { LiveNotReady, liveSetup } from './setup'

// Refuses here, before anything starts, when not opted in or not logged in.
const setup = liveSetup(process.env)
const SCENARIO_TIMEOUT_MS = 6 * 60_000
const schema = loadCodexSchema(CODEX_VERSION)
let bin = setup.bin ?? ''

beforeAll(async () => {
  if (!bin) {
    console.log(`installing Codex ${CODEX_VERSION} into ${setup.installHome}, as the Supervisor would on a first launch`)
    bin = await installCodex({ home: setup.installHome })
  }
  await assertLoggedIn(bin, setup.login)
}, 600_000)

describe(`test:live on Codex ${CODEX_VERSION} (${setup.model}, reasoning ${setup.reasoning})`, () => {
  for (const s of SCENARIOS) {
    it(
      `${s.name}: ${s.summary}`,
      async () => {
        const h = await liveHost({ bin, login: setup.login, model: setup.model, reasoning: setup.reasoning, timeoutMs: SCENARIO_TIMEOUT_MS - 60_000 })
        let failed = true
        try {
          await s.run(h)
          failed = false
        } finally {
          const lines = redact(h.wire, [...h.secrets, ...accountSecrets(h.wire), ...envSecrets(process.env)])
          const version = versionFromUserAgent(String((h.wire.find((l) => l.from === 'server' && l.conn === 1)?.msg.result as { userAgent?: string } | undefined)?.userAgent ?? ''))
          const path = join(transcriptDir(CODEX_VERSION), `${s.name}${failed ? '.failed' : ''}.jsonl`)
          if (!failed) rmSync(path.replace(/\.jsonl$/, '.failed.jsonl'), { force: true })
          const header = { scenario: s.name, codexVersion: version ?? 'unknown', model: setup.model, reasoning: setup.reasoning, recordedAt: new Date().toISOString() }
          writeFileSync(path, serializeTranscript(header, lines))
          console.log(`${s.name}: ${lines.length} messages -> ${path}${failed ? `\nSupervisor log: ${h.logPath}` : ''}`)
          await h.close()
          if (!failed) {
            expect(version, 'the app-server runs the pinned version').toBe(CODEX_VERSION)
            expect(schema.checkLines(lines), 'every message validates against the committed schema').toEqual([])
            // Not a failure here: the CI contract test is the gate. This just says what to change.
            const diff = contractDiff(lines, await replayScenario(s))
            if (diff) console.warn(`${s.name}: the fake script in test/live/scenarios.ts doesn't match yet\n${diff}`)
          }
        }
      },
      SCENARIO_TIMEOUT_MS,
    )
  }
})

/** The account's email and id, from `account/read`, so a transcript never carries them. */
function accountSecrets(wire: WireLine[]): [string, string][] {
  const out: [string, string][] = []
  for (const l of wire) {
    const result = l.msg.result as {
      account?: { email?: unknown; accountId?: unknown } | null
      accountId?: unknown
      workspaceRouting?: { chatgptAccountId?: unknown } | null
    } | undefined
    if (typeof result?.account?.email === 'string') out.push([result.account.email, 'user@example.invalid'])
    for (const id of [result?.accountId, result?.account?.accountId, result?.workspaceRouting?.chatgptAccountId]) {
      if (typeof id === 'string' && id) out.push([id, '<account-id>'])
    }
    // This machine's own identity leaks through notifications: `remoteControl/status/changed`
    // carries the hostname (which usually holds the user's name) and an installation id.
    const status = l.msg.params as { serverName?: unknown; installationId?: unknown } | undefined
    if (typeof status?.serverName === 'string') out.push([status.serverName, '<hostname>'])
    if (typeof status?.installationId === 'string') out.push([status.installationId, '<installation-id>'])
  }
  return out
}

/** `account/read` on a throwaway app-server with the login linked in: no Turn, no quota. */
async function assertLoggedIn(bin: string, login: string): Promise<void> {
  const home = shortTempDir('ccx-live-login-')
  const codexHome = join(home, 'codex-home')
  mkdirSync(codexHome)
  symlinkSync(realpathSync(login), join(codexHome, 'auth.json'))
  const runDir = join(home, 'run')
  mkdirSync(runDir, { mode: 0o700 })
  const server = await spawnAppServer(bin)({
    socketPath: join(runDir, 'app-server.sock'),
    pidPath: join(runDir, 'app-server.pid'),
    codexHome,
    logPath: join(home, 'app-server.log'),
    env: { PATH: process.env.PATH, HOME: tempDir('ccscx-live-login-user-') },
    clock: systemClock,
    timings: DEFAULT_TIMINGS,
  })
  try {
    const conn = await connectCodex(join(runDir, 'app-server.sock'), { clientInfo: { name: 'ccscx-live', title: null, version: '0.0.0' } })
    const account = await conn.request('account/read', {})
    conn.close()
    if (account.account === null && account.requiresOpenaiAuth) {
      throw new LiveNotReady(`not logged in to Codex: ${login} holds no usable login.\nLog in again: CODEX_HOME=${join(setup.installHome, 'codex-home')} ${bin} login`)
    }
  } finally {
    await server.stop()
  }
}
