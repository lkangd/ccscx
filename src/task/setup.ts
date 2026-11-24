// The setup command (spec §5.3): `.ccscx.json` `setup.command`, run once per Task outside the
// sandbox, in the Worktree root with the merged environment, under the Task's `shell` (§9.3).
// Its output goes to `setup-<task-id>.log`; a non-zero exit or a timeout is a failure with the log tail.
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Clock } from '../core/clock'
import type { TaskConfigSnapshot } from '../registry/types'
import { shellArgv } from './env'

export type SetupOptions = {
  command: string
  shell: TaskConfigSnapshot['shell']
  cwd: string
  env: NodeJS.ProcessEnv
  logPath: string
  timeoutMs: number
  clock: Clock
}

export type SetupResult = { ok: true; durationMs: number } | { ok: false; message: string; logTail: string; durationMs: number }

const TAIL_LINES = 20
const TAIL_CHARS = 2_000

export function runSetup(o: SetupOptions): Promise<SetupResult> {
  mkdirSync(dirname(o.logPath), { recursive: true })
  const fd = openSync(o.logPath, 'w')
  const started = o.clock.now()
  const [file, ...args] = shellArgv(o.shell, o.command, o.env)
  return new Promise((resolve) => {
    let timedOut = false
    const child = spawn(file, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', fd, fd], detached: true })
    closeSync(fd)
    // Detached, so a timeout kills the command's whole process group, not just the shell.
    const timer = o.clock.setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, o.timeoutMs)
    let finished = false
    const done = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
      if (finished) return
      finished = true
      o.clock.clearTimeout(timer)
      const durationMs = o.clock.now() - started
      if (!err && !timedOut && code === 0) return resolve({ ok: true, durationMs })
      const what = `setup command \`${o.command}\``
      const message = err
        ? `${what} could not start: ${err.message}`
        : timedOut
          ? `${what} timed out after ${minutes(o.timeoutMs)}`
          : code !== null
            ? `${what} exited ${code}`
            : `${what} was killed by ${signal}`
      resolve({ ok: false, message, logTail: logTail(o.logPath), durationMs })
    }
    child.once('error', (e) => done(null, null, e))
    child.once('exit', (code, signal) => done(code, signal))
  })
}

/** The last lines of the log, for the `failed` push (at most 20 lines and 2,000 chars). */
function logTail(path: string): string {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return ''
  }
  const tail = text.trimEnd().split('\n').slice(-TAIL_LINES).join('\n')
  return tail.length > TAIL_CHARS ? `…${tail.slice(-TAIL_CHARS)}` : tail
}

function minutes(ms: number): string {
  const m = ms / 60_000
  return `${Number.isInteger(m) ? m : m.toFixed(1)} min`
}
