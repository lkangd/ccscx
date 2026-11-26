// The fake-app-server bin: the fake app-server as its own process, for tests that need a real
// child (crash, adoption, the Supervisor starting "Codex"). Build it with bundleScript() from
// test/helpers/bundle.ts and run it with node. It takes Codex's own argv, so it can stand in for the
// pinned binary:
//
//   node fake-app-server.cjs app-server --listen unix://<run>/app-server.sock [--disable X] [-c k=v] ...
//
// Fake-only settings, as flags or (so a launcher that only passes Codex's flags still works) env.
// The Supervisor strips CCSCX_* from the app-server's environment (spec §9.3), so a test that has
// the Supervisor start the fake sets them in its wrapper script, not in the Supervisor's env:
//   --script <module.cjs>   CCSCX_FAKE_SCRIPT    a bundled script module; `export default defineScript(...)`
//   --control <sock>        CCSCX_FAKE_CONTROL   control socket; default <run>/fake-control.sock
//   --state-dir <dir>       CCSCX_FAKE_STATE     rollout store; default $CODEX_HOME/fake-sessions, else <run>/fake-sessions
//   --fake-version <v>      CCSCX_FAKE_VERSION   the version userAgent and --print-startup-config report; default the pin
//                           CCSCX_FAKE_LOGGED_OUT=1  `account/read` reports nobody logged in
//
// `app-server --print-startup-config` prints `{"appServerVersion": <version>, ...}` and exits, like
// Codex 0.168. `initialize.codexHome` is $CODEX_HOME.
//
// On start it writes <run>/app-server.pid as {pid, processStartTime} (processStartTime from
// src/supervisor/lock.ts, the shape the Supervisor should write for a real Codex), and removes it
// again on a clean exit (SIGTERM, SIGINT, control shutdown).
import { rmSync, writeFileSync, renameSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { CODEX_VERSION } from '../../src/codex/pin'
import { processStartTime } from '../../src/supervisor/lock'
import { serveFakeControl } from './control'
import { startFakeAppServer } from './fake'
import type { FakeScript } from './script'

function parseArgs(argv: string[]) {
  const flags = new Map<string, string>()
  const args = argv[0] === 'app-server' ? argv.slice(1) : argv
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const eq = a.indexOf('=')
    if (a.startsWith('--') && eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1))
    else if (a.startsWith('-')) flags.set(a.replace(/^-+/, ''), args[++i] ?? '')
  }
  return flags
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (process.argv.includes('--print-startup-config')) {
    const v = flags.get('fake-version') ?? process.env.CCSCX_FAKE_VERSION ?? CODEX_VERSION
    process.stdout.write(`${JSON.stringify({ appServerVersion: v, configRequirements: { requirements: null } })}\n`)
    process.exit(0)
  }
  const listen = flags.get('listen') ?? ''
  if (!listen.startsWith('unix://') || listen === 'unix://') {
    process.stderr.write('fake-app-server: needs --listen unix://PATH\n')
    process.exit(2)
  }
  const socketPath = resolve(listen.slice('unix://'.length))
  const run = dirname(socketPath)
  const env = process.env
  const scriptPath = flags.get('script') ?? env.CCSCX_FAKE_SCRIPT
  const controlPath = flags.get('control') ?? env.CCSCX_FAKE_CONTROL ?? join(run, 'fake-control.sock')
  const stateDir = flags.get('state-dir') ?? env.CCSCX_FAKE_STATE ?? join(env.CODEX_HOME ?? run, 'fake-sessions')
  const version = flags.get('fake-version') ?? env.CCSCX_FAKE_VERSION

  let script: FakeScript = {}
  if (scriptPath) {
    const mod = createRequire(resolve(process.argv[1]!))(resolve(scriptPath)) as { default?: FakeScript } & FakeScript
    script = mod.default ?? mod
  }

  const fake = await startFakeAppServer({
    socketPath,
    script,
    stateDir,
    ...(version ? { version } : {}),
    ...(env.CODEX_HOME ? { codexHome: env.CODEX_HOME } : {}),
    ...(env.CCSCX_FAKE_LOGGED_OUT === '1' ? { account: null } : {}),
  })
  const pidFile = join(run, 'app-server.pid')
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    rmSync(pidFile, { force: true })
    await fake.close()
    await control.close()
    rmSync(controlPath, { force: true })
    process.exit(0)
  }
  const control = await serveFakeControl(fake, controlPath, () => void stop())
  process.on('SIGTERM', () => void stop())
  process.on('SIGINT', () => void stop())

  const tmp = `${pidFile}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, processStartTime: processStartTime(process.pid) }))
  renameSync(tmp, pidFile)
}

main().catch((e: unknown) => {
  process.stderr.write(`fake-app-server: ${e instanceof Error ? e.stack : String(e)}\n`)
  process.exit(1)
})
