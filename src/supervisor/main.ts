// `ccscx.js supervisor`: the detached per-repo Supervisor process. Clients spawn it with the
// repo's git common dir as cwd; it exits 0 at once if another Supervisor holds the lock.
import { join } from 'node:path'
import { systemClock } from '../core/clock'
import { createLogger, fileSink, parseLevel } from '../core/log'
import { ccscxPaths, resolveHome } from '../core/paths'
import { resolveRepo } from '../core/repo'
import { resolveTimings } from '../core/timings'
import type { Handler } from '../dispatch'
import { installTaskService, type TaskService } from '../task/service'
import { startSupervisor } from './supervisor'

export const supervisorCommand: Handler = async (_args, io) => {
  const env = io.env
  const repo = await resolveRepo(process.cwd(), env)
  const home = resolveHome(env)
  const paths = ccscxPaths(home.home, repo.hash)
  const log = createLogger({
    component: 'supervisor',
    level: parseLevel(env.CCSCX_LOG),
    sink: fileSink(join(paths.logsDir, 'supervisor.log')),
    clock: systemClock,
  })
  const onFatal = (err: unknown) => {
    log.error('supervisor.crash', { err })
    process.exit(1)
  }
  process.on('uncaughtException', onFatal)
  process.on('unhandledRejection', onFatal)

  const timings = resolveTimings(env)
  // Startup step 4 is the Task service's, which needs the Supervisor first: reconcile waits for it.
  let tasks!: TaskService
  let installed!: () => void
  const ready = new Promise<void>((r) => (installed = r))
  const reconcile = async () => {
    await ready
    await tasks.reconcile()
  }
  const sup = await startSupervisor({ repo, home, timings, log, clock: systemClock, reconcile })
  if (!sup) return 0
  tasks = installTaskService(sup, { env, clock: systemClock, log, timings })
  installed()
  const onSignal = () => void sup.stop('signal')
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
  process.on('SIGHUP', () => {}) // detached; a closing terminal is not a reason to stop
  const reason = await sup.closed
  // The app-server outlives a restart or crash (spec §2.1); only an idle exit stops it (§2.4).
  await tasks.close({ stopAppServer: reason === 'idle' })
  process.off('SIGTERM', onSignal)
  process.off('SIGINT', onSignal)
  return 0
}
