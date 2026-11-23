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
import { type HelloParams, type HelloResult, PROTOCOL_VERSION } from './protocol'
import { RpcPeer } from './rpc'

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
}

type Listener = (method: string, params: unknown) => void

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

  /**
   * Calls a Supervisor method. Reconnects first (spawning if needed) if the connection has gone.
   * Refuses with `supervisor-protocol-mismatch` while the Supervisor speaks another protocol.
   */
  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closedByUser) throw new CcscxError('client-closed', 'this Supervisor client was closed')
    if (!this.connected) await this.connect()
    if (this.refusal) throw this.refusal
    return this.peer!.request<T>(method, params)
  }

  /** Every notification the Supervisor sends, across reconnects. Returns an unsubscribe function. */
  onNotification(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  async close(): Promise<void> {
    this.closedByUser = true
    const peer = this.peer
    if (!peer) return
    peer.close()
    await peer.closed
  }

  /** @internal */
  connect(): Promise<void> {
    this.connecting ??= this.open().finally(() => (this.connecting = null))
    return this.connecting
  }

  private async open(): Promise<void> {
    const deadline = this.clock.now() + this.timings.supervisorStartMs
    let lastSpawn = Number.NEGATIVE_INFINITY
    let restarts = 0
    for (;;) {
      const socket = await tryConnect(this.paths.supervisorSock)
      if (socket) {
        const peer = new RpcPeer(socket, { notification: (m, p) => this.emit(m, p) })
        const params: HelloParams = { version: this.version, protocolVersion: this.protocolVersion, ownerId: this.opts.ownerId ?? null }
        let hello: HelloResult | null = null
        try {
          hello = await peer.request<HelloResult>('hello', params)
        } catch (err) {
          if (!(err instanceof CcscxError && err.code === 'supervisor-disconnected')) throw err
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
          this.peer = peer
          this.helloResult = hello
          this.refusal = this.judge(hello)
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
        lastSpawn = now
        this.spawn()
      }
      await new Promise<void>((r) => this.clock.setTimeout(r, RETRY_MS))
    }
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
