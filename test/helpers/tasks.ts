// An in-process Supervisor with the Task service installed, whose "Codex" is the in-process fake
// app-server, started by the Supervisor on demand at its own app-server.sock. Tests drive it
// through a real client over supervisor.sock (spec §13.2).
import { createLogger, nullSink } from '../../src/core/log'
import type { AppServerLauncher } from '../../src/codex/app-server'
import type { TaskDoc } from '../../src/registry/types'
import type { SupervisorClient } from '../../src/supervisor/client'
import { installTaskService } from '../../src/task/service'
import { type FakeAppServer, type FakeScript, startFakeAppServer } from '../fake-app-server/fake'
import { git, tempDir } from './git'
import { startTestSupervisor, supervisorFixture, testClient } from './supervisor'

export const REPO_IDENTITY = { name: 'Repo Person', email: 'repo.person@example.invalid' }

export type TaskHarness = Awaited<ReturnType<typeof taskHarness>>

/**
 * A temp repo with its own git identity (global and system git config ignored), a Supervisor with
 * the Task service, and an owner client. `fake()` is the fake app-server once the Supervisor has
 * started it. Call `close()` when done.
 */
export async function taskHarness(opts: { script?: FakeScript; ownerId?: string; env?: Record<string, string> } = {}) {
  const fx = await supervisorFixture()
  // A temp HOME by default, so the user's ~/.codex/config.toml never leaks into a test (spec §4.5).
  fx.env.HOME = tempDir('ccscx-home-')
  Object.assign(fx.env, opts.env)
  fx.env.GIT_CONFIG_GLOBAL = '/dev/null'
  fx.env.GIT_CONFIG_NOSYSTEM = '1'
  git(fx.repoDir, 'config', 'user.name', REPO_IDENTITY.name)
  git(fx.repoDir, 'config', 'user.email', REPO_IDENTITY.email)

  let fake: FakeAppServer | null = null
  let launches = 0
  const launcher: AppServerLauncher = async (ctx) => {
    launches++
    const f = await startFakeAppServer({ socketPath: ctx.socketPath, script: opts.script })
    fake = f
    return { pid: null, stop: () => f.close() }
  }

  const { sup, clock } = await startTestSupervisor(fx)
  const log = createLogger({ component: 'supervisor', level: 'debug', sink: nullSink, clock })
  const tasks = installTaskService(sup, { env: fx.env, clock, log, launcher })
  const client: SupervisorClient = await testClient(fx, { ownerId: opts.ownerId ?? 'owner-1' })

  return {
    fx,
    sup,
    clock,
    tasks,
    client,
    fake(): FakeAppServer {
      if (!fake) throw new Error('the Supervisor has not started the fake app-server')
      return fake
    },
    launches: () => launches,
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
