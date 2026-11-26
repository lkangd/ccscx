// An in-process Supervisor with the Task service installed, whose "Codex" is the in-process fake
// app-server, started by the Supervisor on demand at its own app-server.sock. Tests drive it
// through a real client over supervisor.sock (spec §13.2).
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLogger, type LogLevel, type LogSink, nullSink } from '../../src/core/log'
import type { WireTap } from '../../src/codex/adapter'
import type { AdoptedStopper, AppServerLauncher } from '../../src/codex/app-server'
import type { CodexPin } from '../../src/codex/install'
import { CODEX_VERSION } from '../../src/codex/pin'
import type { TaskDoc } from '../../src/registry/types'
import type { SupervisorClient } from '../../src/supervisor/client'
import { installTaskService, type TaskService } from '../../src/task/service'
import { type FakeAppServer, type FakeAppServerOptions, type FakeScript, startFakeAppServer } from '../fake-app-server/fake'
import { fakeCodexScript } from './codex-package'
import { git, tempDir } from './git'
import { ManualClock } from './manual-clock'
import { startTestSupervisor, supervisorFixture, testClient } from './supervisor'

export const REPO_IDENTITY = { name: 'Repo Person', email: 'repo.person@example.invalid' }

export type TaskHarness = Awaited<ReturnType<typeof taskHarness>>

export type TaskHarnessOptions = {
  script?: FakeScript
  ownerId?: string
  env?: Record<string, string>
  /**
   * The version the stand-in binary at `CCSCX_CODEX_PATH` reports to `--print-startup-config`.
   * Default: the pin. Ignored with `codexPin`.
   */
  codexVersion?: string
  /** Install Codex from this pin instead of using a `CCSCX_CODEX_PATH` stand-in (spec §4.1). */
  codexPin?: CodexPin
  /** Options for the fake app-server the Supervisor starts (`codexHome` defaults to the ccscx home). */
  fake?: Omit<FakeAppServerOptions, 'socketPath' | 'script'>
  /** How the Supervisor stops an adopted app-server it swaps out (spec §4.6). */
  stopAdopted?: AdoptedStopper
  /** Writes `$HOME/.codex/auth.json`, a login preflight can see before Codex is installed (spec §4.2). */
  userLogin?: boolean
  /** Where the Supervisor and Task service log, and at what level. Default: nowhere, at debug. */
  logSink?: LogSink
  logLevel?: LogLevel
  /** A tap on every app-server connection the Task service opens (test:live's recorder, test/live/host.ts). */
  wireTap?: () => WireTap
}

/**
 * A temp repo with its own git identity (global and system git config ignored), a Supervisor with
 * the Task service, and an owner client. `fake()` is the fake app-server once the Supervisor has
 * started it. "Codex" is a stand-in binary at `CCSCX_CODEX_PATH` that answers
 * `--print-startup-config`, plus the in-process fake for the app-server itself. Call `close()` when done.
 */
export async function taskHarness(opts: TaskHarnessOptions = {}) {
  const fx = await supervisorFixture()
  // A temp HOME by default, so the user's ~/.codex never leaks into a test (spec §4.2, §4.5).
  fx.env.HOME = tempDir('ccscx-home-')
  if (opts.userLogin) {
    mkdirSync(join(fx.env.HOME, '.codex'))
    writeFileSync(join(fx.env.HOME, '.codex', 'auth.json'), '{}')
  }
  const codexCalls = join(tempDir('ccscx-codex-'), 'calls.log')
  if (opts.codexPin) {
    delete fx.env.CCSCX_CODEX_PATH
  } else {
    const bin = join(tempDir('ccscx-codex-bin-'), 'codex')
    const script = fakeCodexScript(opts.codexVersion ?? CODEX_VERSION)
    writeFileSync(bin, script.replace('#!/bin/sh\n', `#!/bin/sh\necho "$*" >> '${codexCalls}'\n`))
    chmodSync(bin, 0o755)
    fx.env.CCSCX_CODEX_PATH = bin
  }
  Object.assign(fx.env, opts.env)
  fx.env.GIT_CONFIG_GLOBAL = '/dev/null'
  fx.env.GIT_CONFIG_NOSYSTEM = '1'
  git(fx.repoDir, 'config', 'user.name', REPO_IDENTITY.name)
  git(fx.repoDir, 'config', 'user.email', REPO_IDENTITY.email)

  let fake: FakeAppServer | null = null
  let launches = 0
  const launcher: AppServerLauncher = async (ctx) => {
    launches++
    const f = await startFakeAppServer({ codexHome: ctx.codexHome, ...opts.fake, socketPath: ctx.socketPath, script: opts.script })
    fake = f
    return { pid: null, stop: () => f.close() }
  }

  const clock = new ManualClock()
  const log = createLogger({ component: 'supervisor', level: opts.logLevel ?? 'debug', sink: opts.logSink ?? nullSink, clock })
  const serviceOptions = () => ({ env: fx.env, clock, log, launcher, codexPin: opts.codexPin, stopAdopted: opts.stopAdopted, wireTap: opts.wireTap })
  // Startup reconciliation is the Task service's, installed once the Supervisor is up (as in supervisor/main.ts).
  const start = async () => {
    let installed!: (t: TaskService) => void
    const service = new Promise<TaskService>((r) => (installed = r))
    const { sup } = await startTestSupervisor(fx, { clock, log, reconcile: async () => (await service).reconcile() })
    const tasks = installTaskService(sup, serviceOptions())
    installed(tasks)
    return { sup, tasks }
  }
  let { sup, tasks } = await start()
  const client: SupervisorClient = await testClient(fx, { ownerId: opts.ownerId ?? 'owner-1' })

  return {
    fx,
    get sup() {
      return sup
    },
    clock,
    get tasks() {
      return tasks
    },
    client,
    /**
     * Stops the Supervisor cleanly and starts a new one on the same repo, clock and fake app-server
     * (which outlives it, spec §2.1). Clients reconnect on their next request. `whileDown` runs
     * with no Supervisor up, e.g. to let a Turn end unobserved, or to kill the app-server too.
     */
    async restart(opts: { whileDown?: () => Promise<void> | void } = {}) {
      await tasks.close({ stopAppServer: false })
      await sup.stop('shutdown')
      await opts.whileDown?.()
      // No wait needed: a client resends a request the stopping Supervisor never ran.
      ;({ sup, tasks } = await start())
    },
    fake(): FakeAppServer {
      if (!fake) throw new Error('the Supervisor has not started the fake app-server')
      return fake
    },
    launches: () => launches,
    /** The argv of every run of the `CCSCX_CODEX_PATH` stand-in, one line each. */
    codexCalls(): string[] {
      try {
        return readFileSync(codexCalls, 'utf8').trim().split('\n').filter(Boolean)
      } catch {
        return []
      }
    },
    launch: (params: Record<string, unknown>) => client.request<LaunchResult>('launch', { checkout: fx.repoDir, ...params }),
    status: (task: string, extra: Record<string, unknown> = {}) => client.request<TaskStatusResult>('status', { task, ...extra }),
    doc: (id: string) => sup.registry.read(id) as TaskDoc,
    async close() {
      await client.close()
      await tasks.close()
      await sup.stop('shutdown')
      await fake?.close()
    },
  }
}

export type LaunchResult = {
  task: string
  status: string
  branch: string
  /** `main @ 9f8e7d6`, or the short sha alone when detached. */
  base: string
  worktree: string
  warnings?: string[]
  note: string
}

export type TaskStatusResult = {
  task: string
  title: string
  status: string
  branch: string
  worktree: string
  attached: boolean
  codexSession: string | null
  turn?: { n: number; kind: string; startedAt: string; elapsedMs: number; lastActivityAt: string }
  progress?: TaskDoc['progress']
  failure?: TaskDoc['failure']
  lastTurn?: TaskDoc['turns'][number]
  /** With `verbose`: the Task's snapshot (spec §9.2). */
  options?: TaskDoc['options']
  config?: TaskDoc['config']
}
