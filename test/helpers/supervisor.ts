import { createLogger, nullSink } from '../../src/core/log'
import { resolveHome } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import { type ClientOptions, connectSupervisor } from '../../src/supervisor/client'
import { type SupervisorOptions, startSupervisor } from '../../src/supervisor/supervisor'
import { makeRepo, shortTempDir } from './git'
import { ManualClock } from './manual-clock'

/** A temp repo and a temp `CCSCX_HOME` short enough for unix socket paths. */
export async function supervisorFixture() {
  const repoDir = makeRepo()
  const home = shortTempDir()
  const env: NodeJS.ProcessEnv = { ...process.env, CCSCX_HOME: home, CLAUDE_CONFIG_DIR: `${home}/claude-settings` }
  delete env.CCSCX_TEST_TIMINGS
  delete env.CCSCX_TEST_CRASH_AT
  const repo = await resolveRepo(repoDir, env)
  return { repoDir, home, env, repo, homeInfo: resolveHome(env) }
}

export type SupervisorFixture = Awaited<ReturnType<typeof supervisorFixture>>

/** Starts an in-process Supervisor on a ManualClock with a silent logger. Throws if the lock is taken. */
export async function startTestSupervisor(fx: SupervisorFixture, overrides: Partial<SupervisorOptions> = {}) {
  const clock = (overrides.clock as ManualClock | undefined) ?? new ManualClock()
  const sup = await startSupervisor({
    repo: fx.repo,
    home: fx.homeInfo,
    clock,
    timings: { ...DEFAULT_TIMINGS },
    log: createLogger({ component: 'supervisor', level: 'debug', sink: nullSink, clock }),
    ...overrides,
  })
  if (!sup) throw new Error('test supervisor did not get the lock')
  return { sup, clock }
}

/**
 * A client of the fixture's repo that never spawns a Supervisor process: by default, needing one
 * is a test failure. Pass `spawnSupervisor` to start an in-process one instead.
 */
export function testClient(fx: SupervisorFixture, overrides: Partial<ClientOptions> = {}) {
  return connectSupervisor({
    cwd: fx.repoDir,
    env: fx.env,
    spawnSupervisor: () => {
      throw new Error('test client tried to spawn a Supervisor')
    },
    ...overrides,
  })
}
