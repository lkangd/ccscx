// The Supervisor's `codex app-server` (spec §2.1, §4.3): started on demand with the fixed launch
// flags, in its own process group so it outlives a Supervisor crash or restart, listening on
// `<run>/app-server.sock`, with its stderr in `app-server.log`. The host keeps the one Codex
// connection the Task service uses.
import { spawn } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Clock } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import type { CcscxPaths } from '../core/paths'
import type { Timings } from '../core/timings'
import { processStartTime } from '../supervisor/lock'
import { VERSION } from '../version'
import { type CodexConnection, connectCodex } from './adapter'
import { CODEX_VERSION } from './pin'

/**
 * The launch flags no config file can undo: they sit in Codex's top SessionFlags layer (spec §4.3).
 */
export const APP_SERVER_FLAGS = ['--disable', 'hooks', '-c', 'notify=[]', '-c', 'check_for_update_on_startup=false'] as const

export type AppServerContext = {
  socketPath: string
  pidPath: string
  codexHome: string
  logPath: string
  env: NodeJS.ProcessEnv
  clock: Clock
  timings: Timings
}

export type LaunchedAppServer = {
  /** The app-server's pid (and process group), or null for an in-process stand-in. */
  pid: number | null
  stop(): Promise<void>
}

/** Starts an app-server listening on `ctx.socketPath`, resolving once it accepts connections. */
export type AppServerLauncher = (ctx: AppServerContext) => Promise<LaunchedAppServer>

/**
 * The pinned binary: `CCSCX_CODEX_PATH` if set, else the ccscx-installed copy. Installing it on
 * demand (and checking an override's version) is ticket 14's work.
 */
export function codexBinary(env: NodeJS.ProcessEnv, home: string): string {
  const override = env.CCSCX_CODEX_PATH
  if (override) {
    if (!existsSync(override)) throw new CcscxError('codex-not-installed', `CCSCX_CODEX_PATH does not exist: ${override}`)
    return override
  }
  const installed = join(home, 'codex', CODEX_VERSION, 'codex')
  if (!existsSync(installed)) throw new CcscxError('codex-not-installed', `Codex ${CODEX_VERSION} is not installed at ${installed}`)
  return installed
}

const RETRY_MS = 25

/** Spawns the binary detached, in its own process group, and waits for its socket to answer. */
export function spawnAppServer(binary: string): AppServerLauncher {
  return async (ctx) => {
    mkdirSync(ctx.codexHome, { recursive: true })
    const logFd = openSync(ctx.logPath, 'a')
    let exited: string | null = null
    const child = spawn(binary, ['app-server', '--listen', `unix://${ctx.socketPath}`, ...APP_SERVER_FLAGS], {
      detached: true,
      stdio: ['ignore', 'ignore', logFd],
      env: { ...ctx.env, CODEX_HOME: ctx.codexHome },
    })
    closeSync(logFd)
    child.on('error', (e) => (exited = e.message))
    child.on('exit', (code, signal) => (exited = `exited ${signal ?? code}`))
    child.unref()
    const pid = child.pid ?? null
    const deadline = ctx.clock.now() + ctx.timings.appServerStartMs
    for (;;) {
      if (exited) throw new CcscxError('app-server-failed', `the app-server ${exited}; see ${ctx.logPath}`)
      if (await answers(ctx.socketPath)) break
      if (ctx.clock.now() > deadline) {
        if (pid) killGroup(pid, 'SIGKILL')
        throw new CcscxError('app-server-failed', `the app-server did not listen on ${ctx.socketPath}; see ${ctx.logPath}`)
      }
      await new Promise<void>((r) => ctx.clock.setTimeout(r, RETRY_MS))
    }
    if (pid) {
      const tmp = `${ctx.pidPath}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify({ pid, processStartTime: processStartTime(pid) }))
      renameSync(tmp, ctx.pidPath)
    }
    return {
      pid,
      async stop() {
        if (pid) killGroup(pid, 'SIGTERM')
      },
    }
  }
}

async function answers(socketPath: string): Promise<boolean> {
  try {
    const conn = await connectCodex(socketPath, { clientInfo: { name: 'ccscx-probe', title: null, version: VERSION } })
    conn.close()
    return true
  } catch {
    return false
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    // already gone
  }
}

export type AppServerHostOptions = {
  paths: CcscxPaths
  env: NodeJS.ProcessEnv
  clock: Clock
  timings: Timings
  log: Logger
  /** Default: spawn the pinned binary (`codexBinary`). */
  launcher?: AppServerLauncher
}

/** Owns the Supervisor's connection to its app-server, starting the server when nothing answers. */
export class AppServerHost {
  private conn: CodexConnection | null = null
  private connecting: Promise<CodexConnection> | null = null
  private launched: LaunchedAppServer | null = null
  private listeners = new Set<(conn: CodexConnection) => void>()

  constructor(private o: AppServerHostOptions) {}

  /** Runs for every new connection before anyone can send on it, so no notification is missed. */
  onConnect(fn: (conn: CodexConnection) => void): void {
    this.listeners.add(fn)
  }

  /** The live connection, starting the app-server if needed. */
  connection(): Promise<CodexConnection> {
    if (this.conn) return Promise.resolve(this.conn)
    this.connecting ??= this.open().finally(() => (this.connecting = null))
    return this.connecting
  }

  /** Closes the connection and stops an app-server this host started. */
  async stop(): Promise<void> {
    this.conn?.close()
    this.conn = null
    const launched = this.launched
    this.launched = null
    await launched?.stop()
  }

  private async open(): Promise<CodexConnection> {
    const { paths, log } = this.o
    const clientInfo = { name: 'ccscx', title: null, version: VERSION }
    let conn: CodexConnection
    try {
      // A server already listening (left by an earlier Supervisor) is used as is. Checking its
      // pid and version before adopting it is ticket 14/15's work.
      conn = await connectCodex(paths.appServerSock, { clientInfo, log })
      log.info('app-server.adopted', { userAgent: conn.serverInfo.userAgent })
    } catch {
      mkdirSync(paths.runDir, { recursive: true })
      chmodSync(paths.runDir, 0o700) // Codex wants the socket's directory private
      mkdirSync(paths.logsDir, { recursive: true })
      const launcher = this.o.launcher ?? spawnAppServer(codexBinary(this.o.env, paths.home))
      const started = this.o.clock.now()
      this.launched = await launcher({
        socketPath: paths.appServerSock,
        pidPath: paths.appServerPid,
        codexHome: paths.codexHome,
        logPath: join(paths.logsDir, 'app-server.log'),
        env: this.o.env,
        clock: this.o.clock,
        timings: this.o.timings,
      })
      conn = await connectCodex(paths.appServerSock, { clientInfo, log })
      log.info('app-server.started', { pid: this.launched.pid, userAgent: conn.serverInfo.userAgent, durationMs: this.o.clock.now() - started })
    }
    for (const fn of this.listeners) fn(conn)
    this.conn = conn
    void conn.closed.then(() => {
      if (this.conn === conn) this.conn = null
      log.info('app-server.disconnected')
    })
    return conn
  }
}

/** The Codex version in `initialize.userAgent`: after the first `/`, up to the space (spec §4.6). */
export function versionFromUserAgent(userAgent: string): string | null {
  const m = /^[^/]*\/([^\s]+)/.exec(userAgent)
  return m ? m[1]! : null
}

