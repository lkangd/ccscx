// The per-repo Supervisor process core (spec §2.4): lock, Registry preparation, supervisor.sock,
// hello, holding requests until reconciliation is done, and the idle exit. Task logic plugs in
// through `handle(method, fn)` and the `reconcile` and `activeTurns` options.
import { unlinkSync, mkdirSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { type Clock, systemClock, type Timer } from '../core/clock'
import { CcscxError } from '../core/errors'
import { createLogger, type Logger, nullSink } from '../core/log'
import { type CcscxPaths, ccscxPaths, type Home, registryDir } from '../core/paths'
import type { Repo } from '../core/repo'
import { compareSemver } from '../core/semver'
import { DEFAULT_TIMINGS, type Timings } from '../core/timings'
import { Registry } from '../registry/store'
import { ACTIVE_TURN_STATUSES } from '../registry/types'
import { VERSION } from '../version'
import { acquireLock } from './lock'
import { type ExitingParams, type ExitReason, type HelloParams, type HelloResult, PROTOCOL_VERSION } from './protocol'
import { RpcPeer } from './rpc'

export { PROTOCOL_VERSION } from './protocol'

/** One client connection. `ownerId` and `hello` are set once it has said hello. */
export type Connection = {
  readonly id: number
  readonly ownerId: string | null
  readonly hello: HelloParams | null
  readonly closed: Promise<void>
  readonly writable: boolean
  readonly bufferedBytes: number
  onDrain(fn: () => void): () => void
  waitWritable(): Promise<void>
  notify(method: string, params?: unknown): void
}

export type MethodHandler = (params: unknown, conn: Connection) => unknown

export type SupervisorOptions = {
  repo: Repo
  home: Home
  clock?: Clock
  timings?: Timings
  log?: Logger
  /** Overridable for protocol-version tests. */
  version?: string
  protocolVersion?: number
  /** Startup step 4: every request but hello waits for it (spec §2.4). */
  reconcile?: () => Promise<void>
  /** Repo-wide Active Turns, parked Asks included. Default: Tasks in `running` or `awaiting-reply`. */
  activeTurns?: () => number
  methods?: Record<string, MethodHandler>
}

const MAX_SOCKET_PATH = 103

/**
 * Takes the lock and starts serving. Resolves to null if another live Supervisor holds the lock
 * for this repo. Startup reconciliation runs in the background; `ready` resolves when it is done.
 */
export async function startSupervisor(opts: SupervisorOptions): Promise<Supervisor | null> {
  const clock = opts.clock ?? systemClock
  const log = opts.log ?? createLogger({ component: 'supervisor', level: 'info', sink: nullSink, clock })
  const version = opts.version ?? VERSION
  const paths = ccscxPaths(opts.home.home, opts.repo.hash)
  if (Buffer.byteLength(paths.supervisorSock) > MAX_SOCKET_PATH)
    throw new CcscxError('socket-path-too-long', `socket path is over ${MAX_SOCKET_PATH} bytes: ${paths.supervisorSock}`)
  mkdirSync(paths.runDir, { recursive: true })

  const lock = await acquireLock(paths.supervisorLock, { version, clock })
  if (!lock.ok) {
    log.info('supervisor.lock-held', { holderPid: lock.holder.pid, holderVersion: lock.holder.version })
    return null
  }

  try {
    // Startup step 1: temp cleanup and forward migration. Newer and unreadable documents stay as they are.
    const registry = new Registry(registryDir(opts.repo.identity, opts.home))
    const report = registry.prepare()
    if (report.tempsRemoved || report.migrated.length) log.info('registry.prepared', { ...report })
    for (const id of report.unreadable) log.warn('registry.unreadable', { taskId: id })
    for (const id of report.tooNew) log.warn('registry.too-new', { taskId: id })

    const sup = new Supervisor({ ...opts, clock, log, version, paths, registry, releaseLock: lock.release })
    await sup.listen()
    return sup
  } catch (err) {
    lock.release()
    throw err
  }
}

type Internal = SupervisorOptions & {
  clock: Clock
  log: Logger
  version: string
  paths: CcscxPaths
  registry: Registry
  releaseLock: () => void
}

type Conn = Connection & { peer: RpcPeer; ownerId: string | null; hello: HelloParams | null; inFlight: Set<number | string> }

const view = (conn: Conn): Connection => ({
  id: conn.id, ownerId: conn.ownerId, hello: conn.hello, closed: conn.closed, notify: conn.notify,
  get writable() { return conn.writable },
  get bufferedBytes() { return conn.bufferedBytes },
  onDrain: conn.onDrain, waitWritable: conn.waitWritable,
})

export class Supervisor {
  readonly repo: Repo
  readonly paths: CcscxPaths
  readonly registry: Registry
  readonly version: string
  readonly protocolVersion: number
  /** Resolves when startup reconciliation is done. */
  readonly ready: Promise<void>
  /** Resolves with the exit reason once the Supervisor has fully stopped. */
  readonly closed: Promise<ExitReason>

  private server: Server
  private conns = new Map<number, Conn>()
  private seq = 0
  private methods = new Map<string, MethodHandler>()
  private isReady = false
  private readyWaiters = new Set<() => void>()
  private idleTimer: Timer | null = null
  private superseded = false
  private stopping: Promise<void> | null = null
  private reason: ExitReason | null = null
  private resolveClosed!: (r: ExitReason) => void
  private clock: Clock
  private log: Logger
  private timings: Timings

  constructor(private o: Internal) {
    this.repo = o.repo
    this.paths = o.paths
    this.registry = o.registry
    this.version = o.version
    this.protocolVersion = o.protocolVersion ?? PROTOCOL_VERSION
    this.clock = o.clock
    this.log = o.log
    this.timings = o.timings ?? DEFAULT_TIMINGS
    for (const [m, fn] of Object.entries(o.methods ?? {})) this.methods.set(m, fn)
    this.closed = new Promise((r) => (this.resolveClosed = r))
    this.server = createServer((s) => this.accept(s))
    this.ready = new Promise<void>((r) => this.readyWaiters.add(r))
  }

  /** The reason it is exiting or exited, or null while it runs. */
  get exitReason(): ExitReason | null {
    return this.reason
  }

  /** Registers a request method. Handlers run only after reconciliation; a CcscxError becomes a coded error. */
  handle(method: string, fn: MethodHandler): void {
    this.methods.set(method, fn)
  }

  connections(): Connection[] {
    return [...this.conns.values()].map(view)
  }

  private helloListeners = new Set<(conn: Connection) => void>()

  /**
   * Called for each connection that said hello with an ownerId, once the hello answer is written
   * and reconciliation is done (the reconnect catch-up hangs off it, spec §6.6).
   */
  onOwnerHello(fn: (conn: Connection) => void): () => void {
    this.helloListeners.add(fn)
    return () => this.helloListeners.delete(fn)
  }

  /** Repo-wide Active Turns, parked Asks included. */
  activeTurns(): number {
    if (this.o.activeTurns) return this.o.activeTurns()
    return this.registry.list().filter((e) => e.state === 'ok' && ACTIVE_TURN_STATUSES.includes(e.doc.status)).length
  }

  /** Re-evaluates whether to stay up. Call it whenever a Turn ends or an Ask is answered. */
  kick(): void {
    if (this.stopping) return
    const active = this.activeTurns()
    if (this.superseded && active === 0) {
      void this.stop('superseded')
      return
    }
    if (this.conns.size === 0 && active === 0) {
      if (!this.idleTimer) this.idleTimer = this.clock.setTimeout(() => this.onIdle(), this.timings.supervisorIdleMs)
    } else this.clearIdle()
  }

  /** Stops cleanly: `exiting` to every client, then socket and lock gone, then connections closed. */
  stop(reason: ExitReason): Promise<void> {
    if (this.stopping) return this.stopping
    this.reason = reason
    this.clearIdle()
    this.stopping = (async () => {
      this.log.info('supervisor.exit', { reason })
      for (const c of this.conns.values()) c.peer.notify('exiting', { reason, inFlight: [...c.inFlight] } satisfies ExitingParams)
      await Promise.all([...this.conns.values()].map((c) => c.peer.flush()))
      await new Promise<void>((r) => {
        this.server.close(() => r())
        this.unlinkSocket()
        for (const c of this.conns.values()) c.peer.close()
      })
      this.o.releaseLock()
      this.resolveClosed(reason)
    })()
    return this.stopping
  }

  /** @internal Binds supervisor.sock (startup step 2) and starts reconciliation. */
  async listen(): Promise<void> {
    this.unlinkSocket() // only the lock holder gets here
    await new Promise<void>((ok, fail) => {
      this.server.once('error', fail)
      this.server.listen(this.paths.supervisorSock, () => {
        this.server.off('error', fail)
        ok()
      })
    })
    this.log.info('supervisor.start', { version: this.version, protocolVersion: this.protocolVersion, pid: process.pid })
    this.kick()
    void this.reconcile()
  }

  private async reconcile(): Promise<void> {
    try {
      await (this.o.reconcile ?? (async () => {}))()
    } catch (err) {
      this.log.error('supervisor.reconcile-failed', { err })
    }
    this.isReady = true
    for (const w of this.readyWaiters) w()
    this.readyWaiters.clear()
  }

  private unlinkSocket(): void {
    try {
      unlinkSync(this.paths.supervisorSock)
    } catch {
      // not there
    }
  }

  private clearIdle(): void {
    if (this.idleTimer) this.clock.clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private onIdle(): void {
    this.idleTimer = null
    if (this.conns.size === 0 && this.activeTurns() === 0) void this.stop('idle')
    else this.kick()
  }

  private accept(socket: Socket): void {
    if (this.stopping) {
      socket.destroy()
      return
    }
    const id = ++this.seq
    const conn = {
      id,
      ownerId: null,
      hello: null,
      inFlight: new Set(),
      get closed() { return conn.peer.closed },
      get writable() { return !socket.destroyed && !socket.writableNeedDrain },
      get bufferedBytes() { return socket.writableLength },
      onDrain(fn: () => void) {
        socket.on('drain', fn)
        return () => socket.off('drain', fn)
      },
      waitWritable: () => new Promise<void>((resolve) => {
        if (socket.destroyed || !socket.writableNeedDrain) return resolve()
        const ready = () => {
          socket.off('drain', ready)
          socket.off('close', ready)
          resolve()
        }
        socket.once('drain', ready)
        socket.once('close', ready)
      }),
      notify: (method: string, params?: unknown) => conn.peer.notify(method, params),
    } as unknown as Conn
    conn.peer = new RpcPeer(socket, {
      request: async (m, p, reqId) => {
        conn.inFlight.add(reqId)
        try {
          return await this.dispatch(conn, m, p)
        } finally {
          conn.inFlight.delete(reqId)
        }
      },
    })
    this.conns.set(id, conn)
    this.log.info('connection.up', { connId: id })
    this.kick()
    void conn.peer.closed.then(() => {
      this.conns.delete(id)
      this.log.info('connection.down', { connId: id, ownerId: conn.ownerId })
      this.kick()
    })
  }

  private async dispatch(conn: Conn, method: string, params: unknown): Promise<unknown> {
    if (method === 'hello') return this.hello(conn, params as HelloParams)
    if (!conn.hello) throw new CcscxError('hello-required', 'send hello first')
    // Once `exiting` has gone out nothing new runs here, so a client can safely resend elsewhere.
    if (this.stopping) throw new CcscxError('supervisor-exiting', 'the Supervisor is exiting; retry')
    if (!this.isReady) await this.waitReady()
    const fn = this.methods.get(method)
    if (!fn) throw new CcscxError('unknown-method', `unknown method '${method}'`)
    return fn(params, conn)
  }

  private waitReady(): Promise<void> {
    return new Promise((ok, fail) => {
      const timer = this.clock.setTimeout(() => {
        this.readyWaiters.delete(done)
        fail(new CcscxError('supervisor-recovering', 'the Supervisor is still recovering; retry shortly'))
      }, this.timings.recoveringHoldMs)
      const done = () => {
        this.clock.clearTimeout(timer)
        ok()
      }
      this.readyWaiters.add(done)
    })
  }

  private hello(conn: Conn, params: HelloParams): HelloResult {
    conn.hello = params
    conn.ownerId = params.ownerId ?? null
    const activeTurns = this.activeTurns()
    const clientIsNewer = typeof params.version === 'string' && compareSemver(params.version, this.version) > 0
    let restarting = false
    if (clientIsNewer) {
      this.superseded = true
      if (activeTurns === 0) {
        restarting = true
        // Answer first, then go: the client starts the current Supervisor once this one is gone.
        // setImmediate runs after the response is written (the RPC layer writes it in a microtask).
        setImmediate(() => void conn.peer.flush().then(() => this.stop('superseded')))
      }
    }
    if (conn.ownerId) {
      // After the answer is written (the RPC layer writes it in a microtask), and after reconcile.
      setImmediate(() =>
        void this.ready.then(() => {
          if (conn.peer.isClosed || this.stopping) return
          for (const fn of this.helloListeners) {
            try {
              fn(view(conn))
            } catch (err) {
              this.log.error('connection.hello-listener-failed', { connId: conn.id, err })
            }
          }
        }),
      )
    }
    this.log.info('connection.hello', {
      connId: conn.id,
      ownerId: conn.ownerId,
      clientVersion: params.version,
      clientProtocol: params.protocolVersion,
      restarting,
    })
    return { version: this.version, protocolVersion: this.protocolVersion, pid: process.pid, activeTurns, restarting }
  }
}
