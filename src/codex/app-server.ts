// The Supervisor's `codex app-server` (spec §2.1, §4.3, §4.6): started on demand with the fixed
// launch flags, in its own process group so it outlives a Supervisor crash or restart, listening on
// `<run>/app-server.sock`, with its stderr in `app-server.log`. The host keeps the one Codex
// connection the Task service uses. A server already listening there is adopted if it runs the
// pinned version; one on another version is drained (its running Turns finish there) and then
// swapped for the pinned one.
import { spawn } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Clock, Timer } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import type { CcscxPaths } from '../core/paths'
import type { Timings } from '../core/timings'
import { processStartTime } from '../supervisor/lock'
import { withoutInternals } from '../task/env'
import { VERSION } from '../version'
import { type CodexConnection, connectCodex, type WireTap } from './adapter'
import { installedCodexPath } from './install'
import type { ClientResponses } from './protocol'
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
  /** SIGKILL, for a server that hangs (spec §3.2). Default: `stop`. */
  kill?(): Promise<void>
}

/** Starts an app-server listening on `ctx.socketPath`, resolving once it accepts connections. */
export type AppServerLauncher = (ctx: AppServerContext) => Promise<LaunchedAppServer>

/** Stops an adopted app-server this Supervisor didn't start, so the pinned one can take its socket. */
export type AdoptedStopper = (ctx: AppServerContext) => Promise<void>

/**
 * The pinned binary if it is usable now: `CCSCX_CODEX_PATH` if set (it must exist), else the
 * ccscx-installed copy, else null (not installed yet). The version is checked by preflight.
 */
export function findCodexBinary(env: NodeJS.ProcessEnv, home: string, version = CODEX_VERSION): string | null {
  const override = env.CCSCX_CODEX_PATH
  if (override) {
    if (!existsSync(override)) throw new CcscxError('codex-not-installed', `CCSCX_CODEX_PATH does not exist: ${override}`)
    return override
  }
  const installed = installedCodexPath(home, version)
  return existsSync(installed) ? installed : null
}

/** findCodexBinary, failing with `codex-not-installed` when there is none. */
export function codexBinary(env: NodeJS.ProcessEnv, home: string, version = CODEX_VERSION): string {
  const bin = findCodexBinary(env, home, version)
  if (!bin) throw new CcscxError('codex-not-installed', `Codex ${version} is not installed at ${installedCodexPath(home, version)}`)
  return bin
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
      // Codex's commands inherit the server's environment under `shell_environment_policy`, so
      // CLAUDE_* (the Planning session's inbox socket among them) and CCSCX_* never reach it (spec §9.3).
      env: { ...withoutInternals(ctx.env), CODEX_HOME: ctx.codexHome },
    })
    closeSync(logFd)
    child.on('error', (e) => (exited = e.message))
    child.on('exit', (code, signal) => (exited = `exited ${signal ?? code}`))
    child.unref()
    const pid = child.pid ?? null
    const deadline = ctx.clock.now() + ctx.timings.appServerStartMs
    for (;;) {
      if (exited) throw new CcscxError('app-server-failed', `the app-server ${exited}; see ${ctx.logPath}`)
      if (await answers(ctx.socketPath, ctx.clock)) break
      if (ctx.clock.now() > deadline) {
        if (pid) signal(pid, 'SIGKILL')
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
        if (pid) signal(pid, 'SIGTERM')
      },
      async kill() {
        if (pid) signal(pid, 'SIGKILL')
      },
    }
  }
}

async function answers(socketPath: string, clock: Clock): Promise<boolean> {
  try {
    const conn = await connectCodex(socketPath, { clientInfo: { name: 'ccscx-probe', title: null, version: VERSION }, clock })
    conn.close()
    return true
  } catch {
    return false
  }
}

export type AppServerHostOptions = {
  paths: CcscxPaths
  env: NodeJS.ProcessEnv
  clock: Clock
  timings: Timings
  log: Logger
  /** Default: spawn `binary()`. */
  launcher?: AppServerLauncher
  /** The pinned binary to spawn. Default: `codexBinary(env, home)`. */
  binary?: () => string
  /** Default: signal the pid in `app-server.pid`, if it is still the process that wrote it. */
  stopAdopted?: AdoptedStopper
  /** Active Turns by the Registry, for when an old app-server can't say whether it is busy. */
  activeTurns?: () => number
  /** Called once per connection to the app-server for a tap on its messages (`test:live` transcripts). */
  wireTap?: () => WireTap
}

type OldServer = { conn: CodexConnection; version: string | null; stopping: boolean }
type Waiter = { resolve: () => void; reject: (e: Error) => void }

const STOP_POLL_MS = 50

/**
 * Owns the Supervisor's connection to its app-server. `connection()` is always the pinned
 * server: it adopts one already listening, waits out the drain of one on another version
 * (spec §4.6), or starts a fresh one.
 */
export class AppServerHost {
  private conn: CodexConnection | null = null
  private old: OldServer | null = null
  private opening: Promise<CodexConnection> | null = null
  private adopting: Promise<void> | null = null
  private draining_: Promise<void> | null = null
  private drainTimer: Timer | null = null
  private drainWaiters: Waiter[] = []
  private launched: LaunchedAppServer | null = null
  private listeners = new Set<(conn: CodexConnection) => void>()
  private stopped = false

  constructor(private o: AppServerHostOptions) {}

  /**
   * Runs for every new connection before anyone can send on it, so no notification is missed.
   * That includes a draining old-version server's, whose running Turns still report there.
   */
  onConnect(fn: (conn: CodexConnection) => void): void {
    this.listeners.add(fn)
  }

  /** The pinned server's connection, adopting or starting it, and waiting for a drain to finish first. */
  connection(): Promise<CodexConnection> {
    if (this.conn) return Promise.resolve(this.conn)
    this.opening ??= this.open().finally(() => (this.opening = null))
    return this.opening
  }

  /**
   * Whether an adopted app-server on another Codex version still has Active Turns, so a new Turn
   * has to wait in `awaiting-slot`, reason `codex-upgrade`. An old server with none is swapped now.
   */
  async draining(): Promise<boolean> {
    await this.adopt()
    if (!this.old) return false
    await this.checkDrain()
    return this.old !== null
  }

  /**
   * Whether an adopted old-version server is still being drained, as last found (sync, no busy
   * check): a Turn that would start now waits in `awaiting-slot`, reason `codex-upgrade`.
   */
  drainPending(): boolean {
    return this.old !== null
  }

  /**
   * Any live connection, for checks every server can answer (preflight): the pinned server's, a
   * draining old one's, or else a freshly started pinned one.
   */
  async any(): Promise<CodexConnection> {
    await this.adopt()
    return this.conn ?? this.old?.conn ?? this.connection()
  }

  /**
   * The connection to an app-server an earlier Supervisor left running (pinned or not), adopting it
   * if that hasn't happened yet; null when none answers (spec §2.4 step 3).
   */
  async adopted(): Promise<CodexConnection | null> {
    await this.adopt()
    return this.conn ?? this.old?.conn ?? null
  }

  /** The pinned server's connection, if one is open now. */
  current(): CodexConnection | null {
    return this.conn
  }

  /** Closes the connections and leaves every app-server running (a restart: they outlive it, spec §2.1). */
  disconnect(): void {
    this.stopped = true
    if (this.drainTimer) this.o.clock.clearTimeout(this.drainTimer)
    this.drainTimer = null
    this.conn?.close()
    this.conn = null
    if (this.old) this.old.stopping = true
    this.old?.conn.close()
    this.old = null
    for (const w of this.drainWaiters.splice(0)) w.reject(new CcscxError('app-server-stopped', 'the Supervisor is stopping'))
  }

  /** Closes the connections and stops an app-server this host started. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.drainTimer) this.o.clock.clearTimeout(this.drainTimer)
    this.drainTimer = null
    // A server an earlier Supervisor left (an orphan, spec §11) is this one's to stop as well.
    const adopted = !this.launched && (this.conn || this.old)
    this.conn?.close()
    this.conn = null
    if (this.old) this.old.stopping = true
    this.old?.conn.close()
    this.old = null
    for (const w of this.drainWaiters.splice(0)) w.reject(new CcscxError('app-server-stopped', 'the Supervisor is stopping'))
    const launched = this.launched
    this.launched = null
    if (launched) return launched.stop()
    if (!adopted) return
    try {
      await (this.o.stopAdopted ?? stopByPidFile)(this.context())
      this.o.log.info('app-server.adopted-stopped')
    } catch (e) {
      this.o.log.warn('app-server.adopted-stop-failed', { err: e })
    }
  }

  /**
   * Kills the server behind `conn` (an interrupt that got no `turn/completed`, spec §3.2) and
   * forgets it, so the next `connection()` starts a fresh pinned server.
   */
  async kill(conn: CodexConnection): Promise<void> {
    const ctx = this.context()
    if (this.conn === conn) {
      this.conn = null
      conn.close()
      const launched = this.launched
      this.launched = null
      if (launched) await (launched.kill ?? launched.stop).call(launched)
      else killByPidFile(ctx)
    } else if (this.old?.conn === conn) {
      this.old.stopping = true
      this.old = null
      conn.close()
      killByPidFile(ctx)
      this.drainDone(null)
    } else conn.close()
    this.o.log.warn('app-server.killed', { pidPath: ctx.pidPath })
  }

  private async open(): Promise<CodexConnection> {
    await this.adopt()
    if (this.conn) return this.conn
    if (this.old) {
      await this.checkDrain()
      if (this.old) await new Promise<void>((resolve, reject) => this.drainWaiters.push({ resolve, reject }))
    }
    if (this.stopped) throw new CcscxError('app-server-stopped', 'the Supervisor is stopping')
    return this.conn ?? this.launch()
  }

  private adopt(): Promise<void> {
    if (this.conn || this.old || this.stopped) return Promise.resolve()
    this.adopting ??= this.tryAdopt().finally(() => (this.adopting = null))
    return this.adopting
  }

  /** Connects to a server already on app-server.sock (left by an earlier Supervisor), if any. */
  private async tryAdopt(): Promise<void> {
    const { paths, log } = this.o
    let conn: CodexConnection
    try {
      conn = await connectCodex(paths.appServerSock, { clientInfo: CLIENT_INFO, log, tap: this.o.wireTap?.(), clock: this.o.clock })
    } catch {
      return // nothing listening
    }
    const { userAgent } = conn.serverInfo
    const version = versionFromUserAgent(userAgent)
    // app-server.pid names the process, so it can be stopped or killed later (spec §2.4 step 3).
    const pid = readPidFile(paths.appServerPid)
    if (!pid || processStartTime(pid.pid) !== pid.processStartTime) log.warn('app-server.pid-unverified', { pidPath: paths.appServerPid })
    if (version === CODEX_VERSION) {
      log.info('app-server.adopted', { userAgent, pid: pid?.pid ?? null })
      return this.use(conn)
    }
    // Another version (spec §4.6): its running Turns finish there, new Turns wait for the swap.
    log.warn('app-server.old-version', { userAgent, version, pin: CODEX_VERSION })
    const old: OldServer = { conn, version, stopping: false }
    this.old = old
    for (const fn of this.listeners) fn(conn)
    void conn.closed.then(() => {
      if (this.old !== old || old.stopping) return
      log.info('app-server.old-disconnected', { version })
      this.old = null
      this.drainDone(null)
    })
  }

  /** Swaps the old server out if it has no Active Turns, else checks again later. */
  private checkDrain(): Promise<void> {
    this.draining_ ??= this.drainStep().finally(() => (this.draining_ = null))
    return this.draining_
  }

  private async drainStep(): Promise<void> {
    const old = this.old
    if (!old || this.stopped) return
    if (await this.busy(old.conn)) return this.scheduleDrainCheck()
    if (this.drainTimer) this.o.clock.clearTimeout(this.drainTimer)
    this.drainTimer = null
    old.stopping = true
    old.conn.close()
    try {
      await (this.o.stopAdopted ?? stopByPidFile)(this.context())
      this.o.log.info('app-server.old-stopped', { version: old.version })
      if (this.old === old) this.old = null
      this.drainDone(null)
    } catch (e) {
      this.o.log.error('app-server.old-stop-failed', { version: old.version, err: e })
      if (this.old === old) this.old = null
      this.drainDone(e as Error)
    }
  }

  private scheduleDrainCheck(): void {
    if (this.drainTimer || this.stopped) return
    this.drainTimer = this.o.clock.setTimeout(() => {
      this.drainTimer = null
      void this.checkDrain().catch((e: unknown) => this.o.log.error('app-server.drain-check-failed', { err: e }))
    }, this.o.timings.codexDrainPollMs)
  }

  private drainDone(err: Error | null): void {
    for (const w of this.drainWaiters.splice(0)) err ? w.reject(err) : w.resolve()
  }

  /** Whether any thread on the server is active: a running Turn or one parked on an Ask. */
  private async busy(conn: CodexConnection): Promise<boolean> {
    try {
      let cursor: string | null = null
      do {
        const page: ClientResponses['thread/loaded/list'] = await conn.request('thread/loaded/list', { cursor })
        for (const threadId of page.data) {
          const r = await conn.request('thread/read', { threadId, includeTurns: false }).catch(() => null)
          if (r?.thread.status.type === 'active') return true
        }
        cursor = page.nextCursor
      } while (cursor)
      return false
    } catch (e) {
      // An old server that can't list its threads: trust the Registry, and never cut a Turn short.
      this.o.log.warn('app-server.busy-check-failed', { err: e })
      return (this.o.activeTurns?.() ?? 1) > 0
    }
  }

  private async launch(): Promise<CodexConnection> {
    const { paths, log } = this.o
    mkdirSync(paths.runDir, { recursive: true })
    chmodSync(paths.runDir, 0o700) // Codex wants the socket's directory private
    mkdirSync(paths.logsDir, { recursive: true })
    const launcher = this.o.launcher ?? spawnAppServer((this.o.binary ?? (() => codexBinary(this.o.env, paths.home)))())
    const started = this.o.clock.now()
    this.launched = await launcher(this.context())
    const conn = await connectCodex(paths.appServerSock, { clientInfo: CLIENT_INFO, log, tap: this.o.wireTap?.(), clock: this.o.clock })
    log.info('app-server.started', { pid: this.launched.pid, userAgent: conn.serverInfo.userAgent, durationMs: this.o.clock.now() - started })
    this.use(conn)
    return conn
  }

  private use(conn: CodexConnection): void {
    for (const fn of this.listeners) fn(conn)
    this.conn = conn
    void conn.closed.then(() => {
      if (this.conn === conn) this.conn = null
      this.o.log.info('app-server.disconnected')
    })
  }

  private context(): AppServerContext {
    const { paths } = this.o
    return {
      socketPath: paths.appServerSock,
      pidPath: paths.appServerPid,
      codexHome: paths.codexHome,
      logPath: join(paths.logsDir, 'app-server.log'),
      env: this.o.env,
      clock: this.o.clock,
      timings: this.o.timings,
    }
  }
}

const CLIENT_INFO = { name: 'ccscx', title: null, version: VERSION }

/**
 * Stops the app-server named by `app-server.pid` (its process group, SIGTERM, then SIGKILL after
 * `appServerStartMs`), if that pid is still the process that wrote the file.
 */
export const stopByPidFile: AdoptedStopper = async (ctx) => {
  let info: { pid: number; processStartTime: string | null }
  try {
    info = JSON.parse(readFileSync(ctx.pidPath, 'utf8')) as typeof info
  } catch {
    throw new CcscxError('app-server-failed', `can't stop the old app-server: ${ctx.pidPath} is missing or unreadable`)
  }
  const alive = () => processStartTime(info.pid) === info.processStartTime
  if (!Number.isInteger(info.pid) || info.pid <= 0 || !alive()) return // already gone
  signal(info.pid, 'SIGTERM')
  const deadline = ctx.clock.now() + ctx.timings.appServerStartMs
  while (alive()) {
    if (ctx.clock.now() > deadline) {
      signal(info.pid, 'SIGKILL')
      break
    }
    await new Promise<void>((r) => ctx.clock.setTimeout(r, STOP_POLL_MS))
  }
}

/** `app-server.pid`, or null if it is missing or unreadable. */
export function readPidFile(path: string): { pid: number; processStartTime: string | null } | null {
  try {
    const info = JSON.parse(readFileSync(path, 'utf8')) as { pid: number; processStartTime: string | null }
    return Number.isInteger(info.pid) && info.pid > 0 ? info : null
  } catch {
    return null
  }
}

/** SIGKILLs the app-server named by `app-server.pid`, if that pid is still the process that wrote it. */
function killByPidFile(ctx: AppServerContext): void {
  try {
    const info = JSON.parse(readFileSync(ctx.pidPath, 'utf8')) as { pid: number; processStartTime: string | null }
    if (Number.isInteger(info.pid) && info.pid > 0 && processStartTime(info.pid) === info.processStartTime) signal(info.pid, 'SIGKILL')
  } catch {
    // no pid file: nothing we can name to kill
  }
}

/** Signals the process group, or the process alone when it doesn't lead one. */
function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig)
  } catch {
    try {
      process.kill(pid, sig)
    } catch {
      // already gone
    }
  }
}

/** The Codex version in `initialize.userAgent`: after the first `/`, up to the space (spec §4.6). */
export function versionFromUserAgent(userAgent: string): string | null {
  const m = /^[^/]*\/([^\s]+)/.exec(userAgent)
  return m ? m[1]! : null
}
