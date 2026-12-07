// Where a scenario runs: a real Supervisor with the Task service, on a temp repo and a temp
// `CCSCX_HOME`, whose Codex is either the real pinned app-server (`liveHost`, test:live) or the
// scripted fake (`fakeHost`, the CI contract test). Either way every app-server message goes
// through the same wire tap into `wire`, so a live run and its fake replay are recorded alike.
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { WireTap } from '../../src/codex/adapter'
import { readPidFile } from '../../src/codex/app-server'
import { type Clock, systemClock } from '../../src/core/clock'
import { createLogger, fileSink } from '../../src/core/log'
import type { TaskDoc } from '../../src/registry/types'
import type { SupervisorClient } from '../../src/supervisor/client'
import type { Supervisor } from '../../src/supervisor/supervisor'
import { installTaskService, type TaskService } from '../../src/task/service'
import type { WireLine } from '../contract/transcript'
import type { FakeScript } from '../fake-app-server/fake'
import { git, tempDir } from '../helpers/git'
import { startTestSupervisor, supervisorFixture, testClient } from '../helpers/supervisor'
import { REPO_IDENTITY, taskHarness } from '../helpers/tasks'

export interface ScenarioHost {
  readonly mode: 'live' | 'fake'
  /** The Main checkout. Scenarios may commit to it before their first launch. */
  readonly repo: string
  /** Every app-server message so far, in the order the Supervisor saw it. */
  readonly wire: WireLine[]
  /** Private strings a transcript must not carry, with their placeholders. */
  readonly secrets: [string, string][]
  /** Launches a Task with the run's model and reasoning. Returns its id. */
  launch(p: { title: string; prompt: string }): Promise<string>
  /** A Supervisor request as the owner's Planning session (`send`, `reply`, `steer`, `interrupt`, ...). */
  request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>
  doc(id: string): TaskDoc
  /** Waits for `pred`, failing with `what` and the Task's state after the host's timeout. */
  until(what: string, pred: () => boolean, task?: string): Promise<void>
  /** Waits for a recorded message. */
  untilWire(what: string, pred: (l: WireLine) => boolean): Promise<void>
  /** Stops the Supervisor cleanly, runs `whileDown`, and starts a new one on the same repo; the app-server outlives it. */
  restart(whileDown?: () => Promise<void> | void): Promise<void>
  /** Kills the app-server with no goodbye (SIGKILL to its process group; the fake: dropped and closed). */
  killAppServer(): Promise<void>
  close(): Promise<void>
}

/** Numbers connections by their first message, so a connect that failed takes no number. */
export function wireRecorder() {
  const wire: WireLine[] = []
  let conns = 0
  const tap = (): WireTap => {
    let n = 0
    return (dir, msg) => {
      n ||= ++conns
      wire.push({ conn: n, from: dir === 'out' ? 'client' : 'server', msg: structuredClone(msg) as Record<string, unknown> })
    }
  }
  return { wire, tap }
}

function waiter(timeoutMs: number, interval: number, describe: (task?: string) => string) {
  return async (what: string, pred: () => boolean, task?: string) => {
    const deadline = Date.now() + timeoutMs
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${what}\n${describe(task)}`)
      await new Promise((r) => setTimeout(r, interval))
    }
  }
}

function state(doc: (id: string) => TaskDoc, task?: string): string {
  if (!task) return ''
  const d = doc(task)
  return `Task ${task}: ${d.status}; turns ${JSON.stringify(d.turns.map((t) => ({ n: t.n, outcome: t.outcome, final: t.finalMessage })))}; failure ${JSON.stringify(d.failure)}`
}

export type FakeHostOptions = { script: FakeScript; model: string; reasoning: string; timeoutMs?: number }

/** The scenario on the in-process fake app-server, with rollouts on disk so a fresh fake can cold-resume. */
export async function fakeHost(o: FakeHostOptions): Promise<ScenarioHost> {
  const rec = wireRecorder()
  const rollouts = tempDir('ccscx-contract-rollouts-')
  const h = await taskHarness({ script: o.script, fake: { stateDir: rollouts, modelIds: () => [o.model] }, wireTap: rec.tap })
  const until = waiter(o.timeoutMs ?? 10_000, 10, (task) => state(h.doc, task))
  return {
    mode: 'fake',
    repo: h.fx.repoDir,
    wire: rec.wire,
    secrets: [
      [h.fx.repoDir, '<repo>'],
      [h.fx.home, '<ccscx-home>'],
      [h.fx.env.HOME!, '<home>'],
      [rollouts, '<rollouts>'],
    ],
    launch: async (p) => (await h.launch({ ...p, model: o.model, reasoning: o.reasoning })).task,
    request: (method, params) => h.client.request(method, params),
    doc: h.doc,
    until,
    untilWire: (what, pred) => until(what, () => rec.wire.some(pred)),
    restart: (whileDown) => h.restart({ whileDown }),
    async killAppServer() {
      h.fake().dropConnections()
      await h.fake().close()
    },
    close: () => h.close(),
  }
}

/** The variables a live Supervisor inherits from the user's environment. */
const LIVE_ENV = new Set(['PATH', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USER', 'LOGNAME', 'TERM'])

export type LiveHostOptions = { bin: string; login: string; model: string; reasoning: string; timeoutMs: number }

/**
 * The scenario on the real pinned app-server. Its `HOME` is a temp dir whose `.codex/auth.json`
 * links to the user's login, so the Supervisor links that into its own temp Codex home exactly as
 * it would `~/.codex/auth.json` (spec §4.2), and nothing else of the user's setup applies.
 */
export async function liveHost(o: LiveHostOptions): Promise<ScenarioHost & { logPath: string }> {
  const fx = await supervisorFixture()
  const userHome = tempDir('ccscx-live-user-')
  mkdirSync(join(userHome, '.codex'))
  symlinkSync(o.login, join(userHome, '.codex', 'auth.json'))
  // Only what a shell needs: the user's environment reaches Codex as the Task environment (spec
  // §9.3), and an OPENAI_API_KEY or a CODEX_* there would change what the run measures.
  for (const k of Object.keys(fx.env)) if (!LIVE_ENV.has(k)) delete fx.env[k]
  Object.assign(fx.env, { CCSCX_HOME: fx.home, HOME: userHome, CCSCX_CODEX_PATH: o.bin, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  git(fx.repoDir, 'config', 'user.name', REPO_IDENTITY.name)
  git(fx.repoDir, 'config', 'user.email', REPO_IDENTITY.email)

  const rec = wireRecorder()
  const clock: Clock = systemClock
  const logPath = join(fx.home, 'live.log')
  const log = createLogger({ component: 'supervisor', level: 'debug', sink: fileSink(logPath), clock })
  const start = async () => {
    let installed!: (t: TaskService) => void
    const service = new Promise<TaskService>((r) => (installed = r))
    const { sup } = await startTestSupervisor(fx, { clock, log, reconcile: async () => (await service).reconcile() })
    const tasks = installTaskService(sup, { env: fx.env, clock, log, wireTap: rec.tap })
    installed(tasks)
    return { sup, tasks }
  }
  let { sup, tasks }: { sup: Supervisor; tasks: TaskService } = await start()
  const client: SupervisorClient = await testClient(fx, { ownerId: 'owner-live' })
  const doc = (id: string) => sup.registry.read(id) as TaskDoc
  const until = waiter(o.timeoutMs, 250, (task) => `${state(doc, task)}\nSupervisor log: ${logPath}`)

  return {
    mode: 'live',
    repo: fx.repoDir,
    wire: rec.wire,
    logPath,
    secrets: [
      [fx.repoDir, '<repo>'],
      [fx.home, '<ccscx-home>'],
      [userHome, '<home>'],
      [o.bin, '<codex>'],
      [process.env.HOME ?? '', '<user-home>'],
    ],
    launch: async (p) => (await client.request<{ task: string }>('launch', { checkout: fx.repoDir, ...p, model: o.model, reasoning: o.reasoning })).task,
    request: (method, params) => client.request(method, params),
    doc,
    until,
    untilWire: (what, pred) => until(what, () => rec.wire.some(pred)),
    async restart(whileDown) {
      await tasks.close({ stopAppServer: false })
      await sup.stop('shutdown')
      await whileDown?.()
      ;({ sup, tasks } = await start())
    },
    async killAppServer() {
      const pid = readPidFile(sup.paths.appServerPid)
      if (!pid) throw new Error(`no app-server.pid at ${sup.paths.appServerPid}`)
      try {
        process.kill(-pid.pid, 'SIGKILL')
      } catch {
        process.kill(pid.pid, 'SIGKILL')
      }
    },
    async close() {
      await client.close()
      await tasks.close()
      await sup.stop('shutdown')
    },
  }
}
