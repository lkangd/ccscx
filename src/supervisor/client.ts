// The client side of supervisor.sock, used by the MCP server and the CLI (spec §2.3, §2.4).
// It connects to the repo's Supervisor, spawning it lazily and detached as
// `process.execPath <bundle> supervisor` when none answers, says hello, and applies the
// protocol-version rules.
import { spawn } from 'node:child_process'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { type Clock, systemClock } from '../core/clock'
import { CcscxError } from '../core/errors'
import { createLogger, type Logger, nullSink } from '../core/log'
import { type CcscxPaths, ccscxPaths, resolveHome } from '../core/paths'
import { type Repo, resolveRepo } from '../core/repo'
import { compareSemver } from '../core/semver'
import { resolveTimings, type Timings } from '../core/timings'
import { VERSION } from '../version'
import { CRASH_LOOP_EXITS, inCrashLoop, recordCrash } from './crashes'
import { type ExitingParams, type HelloParams, type HelloResult, PROTOCOL_VERSION } from './protocol'
import { RpcDisconnected, RpcPeer } from './rpc'

export type SpawnContext = { repo: Repo; paths: CcscxPaths; env: NodeJS.ProcessEnv; bundlePath: string }

export type ClientOptions = {
  /** Where to find the repo; default `process.cwd()`. Ignored when `repo` is given. */
  cwd?: string
  repo?: Repo
  /** Passed to a spawned Supervisor, and read for `CCSCX_HOME` and `CCSCX_TEST_TIMINGS`. Default `process.env`. */
  env?: NodeJS.ProcessEnv
  /** MCP servers present their ownerId; the CLI presents none. */
  ownerId?: string | null
  /** The bundle a spawned Supervisor runs; default this process's own script (`process.argv[1]`). */
  bundlePath?: string
  /** Replaces the detached spawn, for in-process tests. */
  spawnSupervisor?: (ctx: SpawnContext) => void
  clock?: Clock
  timings?: Timings
  log?: Logger
  /** Overridable for protocol-version tests. */
  version?: string
  protocolVersion?: number
  /**
   * Subscribed before the first hello, so nothing sent straight after it (the reconnect catch-up,
   * spec §6.6) is missed. Same as `onNotification` otherwise.
   */
  onNotification?: (method: string, params: unknown) => void
  /**
   * Respawn the Supervisor at once when supervisor.sock drops without `exiting` (spec §2.4).
   * Default true. Off, the client only reconnects on its next request.
   */
  respawn?: boolean
}

type Listener = (method: string, params: unknown) => void

export type RequestOptions = {
  /**
   * Not the user's own call but one the client makes by itself (an observer's re-subscribe, an
   * ack). Like the at-once respawn, it never spawns a Supervisor during a crash loop: it fails
   * with `supervisor-crash-loop` unless one is already up (spec §2.4).
   */
  automatic?: boolean
}

/** How often to spawn again while no Supervisor answers. Extra spawns lose the lock race and exit. */
const RESPAWN_EVERY_MS = 1_000
const RETRY_MS = 25

/** Connects to the repo's Supervisor, starting it if needed. Resolves once hello is answered. */
export async function connectSupervisor(opts: ClientOptions = {}): Promise<SupervisorClient> {
  const env = opts.env ?? process.env
  const repo = opts.repo ?? (await resolveRepo(opts.cwd ?? process.cwd(), env))
  const client = new SupervisorClient(opts, env, repo)
  await client.connect()
  return client
}

export function spawnDetachedSupervisor(ctx: SpawnContext): void {
  const child = spawn(process.execPath, [ctx.bundlePath, 'supervisor'], {
    // The git common dir outlives any one worktree, and the Supervisor finds its repo from its cwd.
    cwd: ctx.repo.identity,
    env: ctx.env,
    detached: true,
    stdio: 'ignore',
  })
  child.on('error', () => {})
  child.unref()
}

export class SupervisorClient {
  readonly paths: CcscxPaths
  private peer: RpcPeer | null = null
  private helloResult: HelloResult | null = null
  private refusal: CcscxError | null = null
  private listeners = new Set<Listener>()
  private closedByUser = false
  private connecting: Promise<void> | null = null
  /** Connections on which the Supervisor said `exiting`: their drop is a clean shutdown, not a crash. */
  private cleanExits = new WeakMap<RpcPeer, Set<number | string> | null>()
  private clock: Clock
  private timings: Timings
  private log: Logger
  private version: string
  private protocolVersion: number

  constructor(
    private opts: ClientOptions,
    private env: NodeJS.ProcessEnv,
    readonly repo: Repo,
  ) {
    this.paths = ccscxPaths(resolveHome(env).home, repo.hash)
    this.clock = opts.clock ?? systemClock
    this.timings = opts.timings ?? resolveTimings(env)
    this.log = opts.log ?? createLogger({ component: 'client', level: 'info', sink: nullSink, clock: this.clock })
    this.version = opts.version ?? VERSION
    this.protocolVersion = opts.protocolVersion ?? PROTOCOL_VERSION
    if (opts.onNotification) this.listeners.add(opts.onNotification)
  }

  /** The latest hello answer. */
  get hello(): HelloResult {
    if (!this.helloResult) throw new Error('not connected')
    return this.helloResult
  }

  get connected(): boolean {
    return !!this.peer && !this.peer.isClosed
  }

  get disconnected(): Promise<void> {
    return this.peer?.closed ?? Promise.resolve()
  }

  pauseReading(): (() => void) | undefined {
    return this.peer?.pauseReading()
  }

  /**
   * Calls a Supervisor method. Reconnects first (spawning if needed) if the connection has gone.
   * Refuses with `supervisor-protocol-mismatch` while the Supervisor speaks another protocol.
   */
  async request<T = unknown>(method: string, params?: unknown, ro: RequestOptions = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (!this.closedByUser && !this.connected) await this.reconnect(ro.automatic ?? false)
      if (this.closedByUser) throw new CcscxError('client-closed', 'this Supervisor client was closed')
      if (this.refusal) throw this.refusal
      const peer = this.peer!
      const id = peer.nextId
      try {
        return await peer.request<T>(method, params)
      } catch (e) {
        // That Supervisor was stopping and never ran the call, so it is safe to resend.
        if (attempt === 0 && e instanceof CcscxError && (e.code === 'supervisor-exiting' || this.neverRan(peer, id, e))) continue
        throw e
      }
    }
  }

  /** Whether this repo's Supervisor crashed 3 times in `crashLoopWindowMs` (spec §2.4). */
  get crashLoop(): boolean {
    return inCrashLoop(this.paths, this.clock.now(), this.timings.crashLoopWindowMs)
  }

  /**
   * A request's (re)connect. An explicit call still spawns during a crash loop, and says so when
   * that fails; an automatic one doesn't spawn at all then.
   */
  private async reconnect(automatic: boolean): Promise<void> {
    try {
      await this.connect(automatic)
    } catch (e) {
      if (e instanceof CcscxError && e.code === 'supervisor-unavailable' && this.crashLoop) throw this.crashLoopError()
      throw e
    }
  }

  private crashLoopError(): CcscxError {
    const minutes = Math.round(this.timings.crashLoopWindowMs / 60_000)
    return new CcscxError(
      'supervisor-crash-loop',
      `the Supervisor exited uncleanly ${CRASH_LOOP_EXITS} times in ${minutes} min, so it is no longer restarted automatically; see ${join(this.paths.logsDir, 'supervisor.log')}`,
    )
  }

  /**
   * Called after each reconnect (not the first connect), including the at-once respawn after a
   * crash: per-connection state such as an observer subscription has to be set up again.
   */
  onReconnect(fn: () => void): () => void {
    this.reconnectListeners.add(fn)
    return () => this.reconnectListeners.delete(fn)
  }

  private reconnectListeners = new Set<() => void>()

  /** Every notification the Supervisor sends, across reconnects. Returns an unsubscribe function. */
  onNotification(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  async close(): Promise<void> {
    this.closedByUser = true
    const peer = this.peer
    this.peer = null
    if (!peer) return
    peer.close()
    await peer.closed
  }

  /**
   * @internal Single-flight. `automatic`: never spawn during a crash loop. An explicit connect that
   * finds an automatic one under way waits for it, then tries for itself if that came to nothing.
   */
  connect(automatic = false): Promise<void> {
    if (this.connecting && !automatic && this.connectingAutomatic)
      return this.connecting.catch(() => {}).then(() => (this.connected ? undefined : this.connect(false)))
    if (this.connecting) return this.connecting
    this.connectingAutomatic = automatic
    this.connecting = this.open(automatic).finally(() => (this.connecting = null))
    return this.connecting
  }

  private connectingAutomatic = false

  private async open(automatic: boolean): Promise<void> {
    const deadline = this.clock.now() + this.timings.supervisorStartMs
    let lastSpawn = Number.NEGATIVE_INFINITY
    let restarts = 0
    while (!this.closedByUser) {
      const socket = await tryConnect(this.paths.supervisorSock)
      if (this.closedByUser) {
        socket?.destroy()
        return
      }
      if (socket) {
        const peer: RpcPeer = new RpcPeer(socket, {
          notification: (m, p) => {
            if (m === 'exiting') this.onExiting(peer, p as ExitingParams)
            this.emit(m, p)
          },
        })
        const params: HelloParams = { version: this.version, protocolVersion: this.protocolVersion, ownerId: this.opts.ownerId ?? null }
        let hello: HelloResult | null = null
        try {
          hello = await peer.request<HelloResult>('hello', params)
        } catch (err) {
          if (!(err instanceof CcscxError && err.code === 'supervisor-disconnected')) throw err
        }
        if (this.closedByUser) {
          peer.close()
          return
        }
        if (hello && hello.restarting && restarts < 2) {
          // An older Supervisor exits so that ours can start; wait for it to go, then spawn.
          restarts++
          this.log.info('client.supervisor-superseded', { version: hello.version })
          await peer.closed
          lastSpawn = Number.NEGATIVE_INFINITY
          continue
        }
        if (hello) {
          const again = this.helloResult !== null
          this.peer = peer
          this.helloResult = hello
          this.refusal = this.judge(hello)
          void peer.closed.then(() => this.onDrop(peer, hello))
          if (again)
            for (const fn of this.reconnectListeners) {
              try {
                fn()
              } catch (err) {
                this.log.error('client.listener-failed', { method: 'reconnect', err })
              }
            }
          return
        }
      }
      const now = this.clock.now()
      if (now > deadline)
        throw new CcscxError(
          'supervisor-unavailable',
          `no Supervisor answered on ${this.paths.supervisorSock}; see ${join(this.paths.logsDir, 'supervisor.log')}`,
        )
      if (now - lastSpawn >= RESPAWN_EVERY_MS) {
        // The crash record is shared by every client of the repo, so it is read at each spawn.
        if (automatic && this.crashLoop) {
          this.log.error('client.supervisor-crash-loop', { logPath: join(this.paths.logsDir, 'supervisor.log'), automatic: true })
          throw this.crashLoopError()
        }
        lastSpawn = now
        this.spawn()
      }
      await new Promise<void>((r) => this.clock.setTimeout(r, RETRY_MS))
    }
  }

  /** A request lost to a shutdown that never reached the Supervisor, or that it says it never started. */
  private neverRan(peer: RpcPeer, id: number, e: CcscxError): boolean {
    const inFlight = this.cleanExits.get(peer)
    if (e instanceof RpcDisconnected && e.unsent) return true
    return e.code === 'supervisor-disconnected' && !!inFlight && !inFlight.has(id)
  }

  /** A clean shutdown: the next request reconnects at once, without waiting to see the socket close. */
  private onExiting(peer: RpcPeer, p: ExitingParams | undefined): void {
    // An older Supervisor doesn't list its running requests: then none is known not to have run.
    this.cleanExits.set(peer, Array.isArray(p?.inFlight) ? new Set(p.inFlight) : null)
    if (this.peer === peer) this.peer = null
  }

  /**
   * The connection is gone. Without `exiting` the Supervisor crashed: it is recorded, and respawned
   * at once unless that makes 3 unclean exits in the window (spec §2.4).
   */
  private onDrop(peer: RpcPeer, hello: HelloResult): void {
    if (this.peer === peer) this.peer = null
    if (this.closedByUser || this.cleanExits.has(peer)) return
    const now = this.clock.now()
    const crashes = recordCrash(this.paths, hello.pid, now, this.timings.crashLoopWindowMs)
    this.log.warn('client.supervisor-crashed', { pid: hello.pid, recentCrashes: crashes.length })
    if (this.opts.respawn === false || this.connecting) return
    if (crashes.length >= CRASH_LOOP_EXITS) {
      this.log.error('client.supervisor-crash-loop', { crashes: crashes.length, logPath: join(this.paths.logsDir, 'supervisor.log') })
      return
    }
    this.connect(true).catch((e: unknown) => this.log.error('client.respawn-failed', { err: e }))
  }

  private spawn(): void {
    const ctx: SpawnContext = {
      repo: this.repo,
      paths: this.paths,
      env: this.env,
      bundlePath: this.opts.bundlePath ?? process.argv[1] ?? '',
    }
    this.log.info('client.spawn-supervisor', { bundlePath: ctx.bundlePath })
    ;(this.opts.spawnSupervisor ?? spawnDetachedSupervisor)(ctx)
  }

  /** The protocol rule of spec §2.3: a different protocolVersion refuses every action. */
  private judge(hello: HelloResult): CcscxError | null {
    if (hello.protocolVersion === this.protocolVersion) return null
    if (compareSemver(hello.version, this.version) > 0)
      return new CcscxError(
        'supervisor-protocol-mismatch',
        `the running Supervisor is ccscx ${hello.version}, newer than this ccscx ${this.version}; update the plugin and restart Claude Code`,
      )
    const n = hello.activeTurns
    return new CcscxError(
      'supervisor-protocol-mismatch',
      `${n} ${n === 1 ? 'Turn' : 'Turns'} still running on ccscx ${hello.version}; retry when they end`,
    )
  }

  private emit(method: string, params: unknown): void {
    for (const fn of this.listeners) {
      try {
        fn(method, params)
      } catch (err) {
        this.log.error('client.listener-failed', { method, err })
      }
    }
  }
}

function tryConnect(path: string): Promise<Socket | null> {
  return new Promise((resolve, reject) => {
    const s = createConnection(path)
    const onError = (err: NodeJS.ErrnoException) => {
      s.destroy()
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'ENOTSOCK') resolve(null)
      else reject(err)
    }
    s.once('error', onError)
    s.once('connect', () => {
      s.off('error', onError)
      resolve(s)
    })
  })
}
