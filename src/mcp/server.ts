// The stdio MCP server `ccscx` (spec §2.1, §6.5, §6.6, §7.1): a thin client of the Supervisor
// with no Task logic. It exposes the command table's tools, and is the only process that posts into
// the Planning session's inbox socket. Push events from the Supervisor are rendered, posted (3
// attempts over ~10 s), else kept in the memory-only `wait` buffer, and acked once handed over.
import type { Readable, Writable } from 'node:stream'
import type { Clock, Timer } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import type { Timings } from '../core/timings'
import { type PushEvent, type PushKey, pushKey, renderPush } from '../push/render'
import type { SupervisorClient } from '../supervisor/client'
import type { TaskListFacts, TaskStatusFacts } from '../task/status'
import { VERSION } from '../version'
import { toolHint } from '../commands/hint'
import { type CommandContext, COMMANDS, DEFAULT_WAIT_S, MCP_TOOLS, toolDefinition, validateParams, type WaitResult } from '../commands/table'
import { type Inbox, postWithRetry } from './inbox'

export type McpServerOptions = {
  input: Readable
  output: Writable
  /** The UUID presented in hello on every connect (spec §3.4). */
  ownerId: string
  /** The Planning session's checkout (Claude Code starts the server there). */
  cwd: string
  /** Connects to the repo's Supervisor, spawning it if needed. Called lazily, on the first tool call. */
  connect: () => Promise<SupervisorClient>
  /** The inbox socket, or null when the session has none. */
  inbox: Inbox | null
  clock: Clock
  timings: Timings
  log: Logger
  /** `initialize` instructions (ticket 18). */
  instructions?: string
}

/** MCP protocol revisions this server speaks; it answers with the client's if listed, else the newest. */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const PUSH_OFF_NO_SOCKET = 'off: this session has no inbox socket. Call wait() to receive Asks, Notifies and Turn-ended events.'
const PUSH_OFF_REFUSED = 'off: the inbox socket refused ccscx messages. Call wait() to receive Asks, Notifies and Turn-ended events.'

type Buffered = { key: PushKey; text: string }
type Waiter = { tasks?: string[]; wake: () => void }

type JsonRpc = { jsonrpc?: string; id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: unknown }

export class McpServer {
  /** Resolves once stdin has ended and the server has shut down. */
  readonly closed: Promise<void>
  private client: SupervisorClient | null = null
  private connecting: Promise<SupervisorClient> | null = null
  private buffer: Buffered[] = []
  private waiters = new Set<Waiter>()
  /** Events posted or handed out, by key: a re-sent event is only acked again (pushes are at-least-once). */
  private handedOver = new Set<string>()
  private inFlight = new Set<string>()
  /** Set when push turns off; the next tool result says so once. */
  private pushOff: string | null
  private pushOffNoted = false
  private timers = new Set<Timer>()
  private stopping = false
  private buf = ''
  private resolveClosed!: () => void

  constructor(private o: McpServerOptions) {
    this.pushOff = o.inbox ? null : PUSH_OFF_NO_SOCKET
    this.closed = new Promise((r) => (this.resolveClosed = r))
    o.input.setEncoding('utf8')
    o.input.on('data', (d: string) => this.onData(d))
    o.input.on('end', () => void this.close())
    o.input.on('close', () => void this.close())
    o.log.info('mcp.start', { version: VERSION, ownerId: o.ownerId, pid: process.pid, push: this.pushOff ? 'off' : 'on' })
  }

  async close(): Promise<void> {
    if (this.stopping) return this.closed
    this.stopping = true
    for (const t of this.timers) this.o.clock.clearTimeout(t)
    this.timers.clear()
    for (const w of this.waiters) w.wake()
    const client = this.client ?? (await this.connecting?.catch(() => null)) ?? null
    await client?.close().catch(() => {})
    this.o.log.info('mcp.exit', {})
    this.resolveClosed()
    return this.closed
  }

  // ---- JSON-RPC over stdio ----

  private onData(chunk: string): void {
    this.buf += chunk
    for (let i = this.buf.indexOf('\n'); i >= 0; i = this.buf.indexOf('\n')) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (line) void this.onLine(line)
    }
  }

  private async onLine(line: string): Promise<void> {
    let msg: JsonRpc
    try {
      msg = JSON.parse(line) as JsonRpc
    } catch {
      return this.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    }
    if (typeof msg.method !== 'string') return // a response; this server sends no requests
    const isRequest = msg.id !== undefined && msg.id !== null
    try {
      const result = await this.handle(msg.method, msg.params)
      if (isRequest) this.send({ jsonrpc: '2.0', id: msg.id, result })
    } catch (e) {
      if (!isRequest) return
      const code = e instanceof CcscxError && e.code === 'unknown-method' ? -32601 : -32603
      this.send({ jsonrpc: '2.0', id: msg.id, error: { code, message: (e as Error).message } })
    }
  }

  private send(msg: JsonRpc): void {
    if (!this.o.output.writable) return
    this.o.output.write(`${JSON.stringify(msg)}\n`)
  }

  private async handle(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const asked = (params as { protocolVersion?: string } | undefined)?.protocolVersion
        return {
          protocolVersion: asked && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'ccscx', version: VERSION },
          ...(this.o.instructions ? { instructions: this.o.instructions } : {}),
        }
      }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: MCP_TOOLS.map(toolDefinition) }
      case 'tools/call': {
        const p = params as { name?: string; arguments?: unknown }
        return this.callTool(String(p?.name), p?.arguments)
      }
      default:
        if (method.startsWith('notifications/')) return null
        throw new CcscxError('unknown-method', `unknown method '${method}'`)
    }
  }

  // ---- tools ----

  /** Runs one tool. The result is the command's object, as text and as structuredContent. */
  async callTool(name: string, args: unknown): Promise<{ content: { type: 'text'; text: string }[]; structuredContent: object; isError?: true }> {
    const started = this.o.clock.now()
    let result: Record<string, unknown>
    let isError = false
    try {
      const cmd = Object.hasOwn(COMMANDS, name) && COMMANDS[name]!.mcp ? COMMANDS[name]! : null
      if (!cmd) throw new CcscxError('unknown-tool', `ccscx has no tool '${name}'`)
      result = (await cmd.run(validateParams(cmd, args), this.context())) as Record<string, unknown>
    } catch (e) {
      isError = true
      result = errorResult(e)
    }
    if (this.pushOff && !this.pushOffNoted) {
      this.pushOffNoted = true
      result = { ...result, push: this.pushOff }
    }
    this.o.log.info('tool.call', { tool: name, error: isError ? (result.error as string) : null, durationMs: this.o.clock.now() - started })
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
      ...(isError ? { isError: true as const } : {}),
    }
  }

  private context(): CommandContext {
    return {
      surface: 'mcp',
      checkout: this.o.cwd,
      clock: this.o.clock,
      request: async <T>(method: string, params: unknown) => (await this.supervisor()).request<T>(method, params),
      statusFacts: async (p) => (await this.supervisor()).request<TaskStatusFacts | { tasks: TaskListFacts[] }>('status', p),
      wait: (p) => this.wait(p),
    }
  }

  /** The Supervisor connection, made on first use. Pushes arrive on it from then on. */
  private supervisor(): Promise<SupervisorClient> {
    if (this.client) return Promise.resolve(this.client)
    this.connecting ??= this.o
      .connect()
      .then((c) => {
        this.client = c
        c.onNotification((method, params) => {
          if (method === 'push') this.onPush(params as PushEvent)
        })
        return c
      })
      .finally(() => (this.connecting = null))
    return this.connecting
  }

  // ---- pushes ----

  private onPush(e: PushEvent): void {
    if (this.stopping) return
    const key = pushKey(e)
    const k = keyString(key)
    const l = this.o.log.child({ taskId: key.task })
    l.info('push.received', { kind: key.kind, n: key.turn })
    if (this.handedOver.has(k)) return void this.ack(key) // a re-send: it was delivered, the ack was lost
    if (this.inFlight.has(k) || this.buffer.some((b) => keyString(b.key) === k)) return
    const text = renderPush(e)
    if (!this.o.inbox || this.pushOff) return this.toBuffer(key, text)
    this.inFlight.add(k)
    void postWithRetry(this.o.inbox, text, {
      clock: this.timerClock(),
      retryMs: this.o.timings.inboxRetryMs,
      cancelled: () => this.stopping,
      onAttemptFailed: (attempt, err) => l.warn('inbox.post-failed', { kind: key.kind, n: key.turn, attempt, err }),
    }).then((ok) => {
      this.inFlight.delete(k)
      if (this.stopping) return
      if (ok) {
        l.info('inbox.posted', { kind: key.kind, n: key.turn, length: text.length })
        this.handedOver.add(k)
        void this.ack(key)
      } else {
        l.warn('inbox.gave-up', { kind: key.kind, n: key.turn })
        if (!this.pushOff) {
          this.pushOff = PUSH_OFF_REFUSED
          this.pushOffNoted = false
        }
        this.toBuffer(key, text)
      }
    })
  }

  private toBuffer(key: PushKey, text: string): void {
    this.buffer.push({ key, text })
    this.o.log.info('wait.buffered', { taskId: key.task, kind: key.kind, n: key.turn })
    for (const w of this.waiters) if (matches(w.tasks, key)) w.wake()
  }

  private async ack(key: PushKey): Promise<void> {
    try {
      await (await this.supervisor()).request('ack', key)
      this.o.log.info('push.acked', { taskId: key.task, kind: key.kind, n: key.turn })
    } catch (e) {
      this.o.log.error('push.ack-failed', { taskId: key.task, kind: key.kind, n: key.turn, err: e })
    }
  }

  /** `wait(tasks?, timeout?)`: drains the buffer, blocking until something is pending or the timeout. */
  private async wait(p: { tasks?: string[]; timeout?: number }): Promise<WaitResult> {
    await this.supervisor() // so that pushes flow to this connection
    const timeout = p.timeout ?? DEFAULT_WAIT_S
    if (!this.buffer.some((b) => matches(p.tasks, b.key)) && timeout > 0 && !this.stopping) {
      await new Promise<void>((resolve) => {
        const w: Waiter = { tasks: p.tasks, wake: () => done() }
        const timer = this.timerClock().setTimeout(() => done(), timeout * 1000)
        const done = () => {
          this.timerClock().clearTimeout(timer)
          this.waiters.delete(w)
          resolve()
        }
        this.waiters.add(w)
      })
    }
    const taken = this.buffer.filter((b) => matches(p.tasks, b.key))
    this.buffer = this.buffer.filter((b) => !matches(p.tasks, b.key))
    for (const b of taken) {
      this.handedOver.add(keyString(b.key))
      void this.ack(b.key)
    }
    if (taken.length) return { events: taken.map((b) => b.text) }
    const on = this.o.inbox && !this.pushOff ? ' (Push is on, so events also arrive as [ccscx] messages.)' : ''
    return { events: [], note: `Nothing pending after ${timeout} s.${on}` }
  }

  /** The clock, with every timer tracked so `close` can clear it. */
  private timerClock(): Clock {
    const c = this.o.clock
    return {
      now: () => c.now(),
      setTimeout: (fn, ms) => {
        const t: Timer = c.setTimeout(() => {
          this.timers.delete(t)
          fn()
        }, ms)
        this.timers.add(t)
        return t
      },
      clearTimeout: (t) => {
        this.timers.delete(t)
        c.clearTimeout(t)
      },
    }
  }
}

/** `{error, message, hint?}` with the hint in tool form (spec §7.1). */
export function errorResult(e: unknown): Record<string, unknown> {
  if (e instanceof CcscxError) {
    const hint = toolHint(e.hint)
    return { error: e.code, message: e.message, ...(hint ? { hint } : {}) }
  }
  return { error: 'internal', message: e instanceof Error ? e.message : String(e) }
}

const keyString = (k: PushKey) => `${k.task}\0${k.kind}\0${k.turn}`
const matches = (tasks: string[] | undefined, k: PushKey) => !tasks?.length || tasks.includes(k.task)
