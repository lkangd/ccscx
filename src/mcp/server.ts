// The stdio MCP server `ccscx` (spec §2.1, §6.5, §6.6, §7.1): a thin client of the Supervisor
// with no Task logic. It exposes the command table's tools, and is the only process that posts into
// the Planning session's inbox socket. Push events from the Supervisor are rendered, posted (3
// attempts over ~10 s), else kept in the memory-only `wait` buffer, and acked once handed over.
import type { Readable, Writable } from 'node:stream'
import type { Clock, Timer } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import type { Timings } from '../core/timings'
import { type CatchUpEvent, type CatchUpTask, type PushEvent, type PushKey, pushKey, renderCatchUp, renderPush, type TaskPushEvent } from '../push/render'
import type { SupervisorClient } from '../supervisor/client'
import type { TaskListFacts, TaskStatusFacts } from '../task/status'
import { VERSION } from '../version'
import { toolHint } from '../commands/hint'
import { type CommandContext, COMMANDS, DEFAULT_WAIT_S, MCP_TOOLS, toolDefinition, validateParams, type WaitResult } from '../commands/table'
import { type Inbox, postWithRetry } from './inbox'
import { MCP_INSTRUCTIONS } from './instructions'

export type McpServerOptions = {
  input: Readable
  output: Writable
  /** The UUID presented in hello on every connect (spec §3.4). */
  ownerId: string
  /** The Planning session's checkout (Claude Code starts the server there). */
  cwd: string
  /**
   * Connects to the repo's Supervisor, spawning it if needed. Called lazily, on the first tool call.
   * It must subscribe `onNotification` before its first hello (pushes can follow it at once).
   */
  connect: (onNotification: (method: string, params: unknown) => void) => Promise<SupervisorClient>
  /** The inbox socket, or null when the session has none. */
  inbox: Inbox | null
  claudeConfigDir: string | null
  clock: Clock
  timings: Timings
  log: Logger
  /** `initialize` instructions. Default: {@link MCP_INSTRUCTIONS}. */
  instructions?: string
}

/** MCP protocol revisions this server speaks; it answers with the client's if listed, else the newest. */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const PUSH_OFF_NO_SOCKET = 'off: this session has no inbox socket. Call wait() to receive Asks, Notifies and Turn-ended events.'
const PUSH_OFF_REFUSED = 'off: the inbox socket refused ccscx messages. Call wait() to receive Asks, Notifies and Turn-ended events.'

/**
 * One post: its text, the de-duplication keys of the events it carries (`finished` and `moved`
 * per Task; a catch-up carries the keys of the Turns in it), its Tasks, and the ack that delivers it.
 */
type Item = { keys: string[]; tasks: string[]; text: string; ack: PushKey; kind: PushEvent['kind'] }
type Waiter = { tasks?: string[]; wake: () => void }

type JsonRpc = { jsonrpc?: string; id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: unknown }

export class McpServer {
  /** Resolves once stdin has ended and the server has shut down. */
  readonly closed: Promise<void>
  private client: SupervisorClient | null = null
  private connecting: Promise<SupervisorClient> | null = null
  private buffer: Item[] = []
  private waiters = new Set<Waiter>()
  /** Events posted or handed out, by key: a re-sent event is only acked again (pushes are at-least-once). */
  private handedOver = new Set<string>()
  private inFlight = new Set<string>()
  /** Set when push turns off; the next tool result says so once. */
  private pushOff: string | null
  private pushOffNoted = false
  private timers = new Set<Timer>()
  /** `o.clock`, with every timer tracked so `close` can clear it. */
  private readonly closableClock: Clock
  private stopping = false
  private buf = ''
  private resolveClosed!: () => void

  constructor(private o: McpServerOptions) {
    this.closableClock = trackingClock(o.clock, this.timers)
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
          instructions: this.o.instructions ?? MCP_INSTRUCTIONS,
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

  /** Runs one tool. The status list's ownership records are structured-only. */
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
    const { owners, ...listText } = result
    return {
      content: [{ type: 'text', text: JSON.stringify(name === 'status' && owners !== undefined ? listText : result, null, 2) }],
      structuredContent: result,
      ...(isError ? { isError: true as const } : {}),
    }
  }

  private context(): CommandContext {
    return {
      surface: 'mcp',
      checkout: this.o.cwd,
      claudeConfigDir: this.o.claudeConfigDir,
      inboxSocket: this.o.inbox ? this.o.inbox.path : null,
      clock: this.o.clock,
      request: async <T>(method: string, params: unknown) => (await this.supervisor()).request<T>(method, params),
      statusFacts: async (p) => (await this.supervisor()).request<TaskStatusFacts | { usage?: string; tasks: TaskListFacts[] }>('status', p),
      wait: (p) => this.wait(p),
    }
  }

  /** The Supervisor connection, made on first use. Pushes arrive on it from then on. */
  private supervisor(): Promise<SupervisorClient> {
    if (this.client) return Promise.resolve(this.client)
    this.connecting ??= this.o
      .connect((method, params) => {
        if (method === 'push') this.onPush(params as PushEvent)
      })
      .then((c) => {
        this.client = c
        return c
      })
      .finally(() => (this.connecting = null))
    return this.connecting
  }

  // ---- pushes ----

  private onPush(e: PushEvent): void {
    if (this.stopping) return
    if (e.kind === 'catch-up') return this.onCatchUp(e)
    const key = pushKey(e)
    const k = eventKey(e.kind, e.task.id, eventId(e))
    this.o.log.child({ taskId: e.task.id }).info('push.received', { kind: e.kind, id: eventId(e) })
    if (this.handedOver.has(k)) return void this.ack(key) // a re-send: it was delivered, the ack was lost
    if (this.known(k)) return
    const keys = [k]
    if (e.kind === 'failed' && e.turnNotes) keys.push(eventKey('finished', e.task.id, e.turnNotes.turn))
    this.deliver({ keys, tasks: [e.task.id], text: renderPush(e), ack: key, kind: e.kind })
  }

  /**
   * The reconnect catch-up (spec §6.6): one post with what the Supervisor has not seen acked,
   * minus what this server already posted (acked again), is posting or holds for `wait`.
   */
  private onCatchUp(e: CatchUpEvent): void {
    this.o.log.info('push.received', { kind: 'catch-up', tasks: e.tasks.map((t) => t.task.id) })
    const parts: CatchUpTask[] = []
    const keys: string[] = []
    for (const part of e.tasks) {
      const id = part.task.id
      // Leaves out what this server already handed over (acked again) or is posting or holding.
      const fresh = (k: string, ack: PushKey) => {
        if (this.handedOver.has(k)) void this.ack(ack)
        return !this.known(k) && !this.handedOver.has(k)
      }
      const turns = part.turns.filter((t) => fresh(eventKey('finished', id, t.n), { task: id, kind: 'finished', turn: t.n }))
      const asks = part.asks.filter((a) => fresh(eventKey('asks', id, a.ask), { task: id, kind: 'asks', ask: a.ask }))
      const notifiesKey = eventKey('notifies', id, part.notifies.total)
      const notifies =
        part.notifies.new && fresh(notifiesKey, { task: id, kind: 'notifies', total: part.notifies.total }) ? part.notifies : { ...part.notifies, new: 0, last: [] }
      if (!turns.length && !asks.length && !notifies.new) continue
      parts.push({ ...part, turns, asks, notifies })
    }
    if (!parts.length) return
    const { text, shown } = renderCatchUp(parts)
    for (const part of shown) {
      const id = part.task.id
      keys.push(...part.turns.map((turn) => eventKey('finished', id, turn.n)), ...part.asks.map((ask) => eventKey('asks', id, ask.ask)))
      if (part.notifies.new) keys.push(eventKey('notifies', id, part.notifies.total))
    }
    const originalCounts = new Map(e.tasks.map((part) => [part.task.id, part.turns.length]))
    const ack: PushKey = {
      kind: 'catch-up',
      seq: e.seq,
      tasks: shown.map((p) => ({
        task: p.task.id,
        turns: p.turns.length === originalCounts.get(p.task.id) ? Math.max(0, ...p.turns.map((turn) => turn.n)) : 0,
        turnIds: p.turns.map((turn) => turn.n),
        notifies: p.notifies.new ? p.notifies.total : 0,
        asks: p.asks.map((a) => a.ask),
      })),
    }
    this.deliver({ keys, tasks: parts.map((p) => p.task.id), text, ack, kind: 'catch-up' })
  }

  /** Posting it now, or holding it for `wait`. */
  private known(k: string): boolean {
    return this.inFlight.has(k) || this.buffer.some((b) => b.keys.includes(k))
  }

  /** Posts an item (3 attempts over ~10 s) and acks it, else keeps it for `wait`. */
  private deliver(item: Item): void {
    if (!this.o.inbox || this.pushOff) return this.toBuffer(item)
    for (const k of item.keys) this.inFlight.add(k)
    const l = this.o.log.child({ taskId: item.tasks.length === 1 ? item.tasks[0]! : null })
    void postWithRetry(this.o.inbox, item.text, {
      clock: this.closableClock,
      retryMs: this.o.timings.inboxRetryMs,
      cancelled: () => this.stopping,
      onAttemptFailed: (attempt, err) => l.warn('inbox.post-failed', { kind: item.kind, attempt, err }),
    }).then((ok) => {
      for (const k of item.keys) this.inFlight.delete(k)
      if (this.stopping) return
      if (ok) {
        l.info('inbox.posted', { kind: item.kind, tasks: item.tasks, length: item.text.length })
        for (const k of item.keys) this.handedOver.add(k)
        void this.ack(item.ack)
      } else {
        l.warn('inbox.gave-up', { kind: item.kind, tasks: item.tasks })
        if (!this.pushOff) {
          this.pushOff = PUSH_OFF_REFUSED
          this.pushOffNoted = false
        }
        this.toBuffer(item)
      }
    })
  }

  private toBuffer(item: Item): void {
    this.buffer.push(item)
    this.o.log.info('wait.buffered', { kind: item.kind, tasks: item.tasks })
    for (const w of this.waiters) if (matches(w.tasks, item)) w.wake()
  }

  private async ack(key: PushKey): Promise<void> {
    try {
      // Not the user's call: it never respawns a Supervisor in a crash loop (spec §2.4). An ack
      // that doesn't go through is redelivered by the next catch-up.
      await (await this.supervisor()).request('ack', key, { automatic: true })
      this.o.log.info('push.acked', { ...ackFields(key) })
    } catch (e) {
      this.o.log.error('push.ack-failed', { ...ackFields(key), err: e })
    }
  }

  /** `wait(tasks?, timeout?)`: drains the buffer, blocking until something is pending or the timeout. */
  private async wait(p: { tasks?: string[]; timeout?: number }): Promise<WaitResult> {
    await this.supervisor() // so that pushes flow to this connection
    const timeout = p.timeout ?? DEFAULT_WAIT_S
    if (!this.buffer.some((b) => matches(p.tasks, b)) && timeout > 0 && !this.stopping) {
      await new Promise<void>((resolve) => {
        const w: Waiter = { tasks: p.tasks, wake: () => done() }
        const timer = this.closableClock.setTimeout(() => done(), timeout * 1000)
        const done = () => {
          this.closableClock.clearTimeout(timer)
          this.waiters.delete(w)
          resolve()
        }
        this.waiters.add(w)
      })
    }
    const taken = this.buffer.filter((b) => matches(p.tasks, b))
    this.buffer = this.buffer.filter((b) => !matches(p.tasks, b))
    for (const b of taken) {
      for (const k of b.keys) this.handedOver.add(k)
      void this.ack(b.ack)
    }
    if (taken.length) return { events: taken.map((b) => b.text) }
    const on = this.o.inbox && !this.pushOff ? ' (Push is on, so events also arrive as [ccscx] messages.)' : ''
    return { events: [], note: `Nothing pending after ${timeout} s.${on}` }
  }
}

/** `clock`, adding each pending timer to `timers` and removing it once it fires or is cleared. */
function trackingClock(clock: Clock, timers: Set<Timer>): Clock {
  return {
    now: () => clock.now(),
    setTimeout: (fn, ms) => {
      const t: Timer = clock.setTimeout(() => {
        timers.delete(t)
        fn()
      }, ms)
      timers.add(t)
      return t
    },
    clearTimeout: (t) => {
      timers.delete(t)
      clock.clearTimeout(t)
    },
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

const eventKey = (kind: string, task: string, id: number | string) => `${kind}\0${task}\0${id}`

/** What tells one event of a kind from another, per Task: a Turn, an Ask, a Notify total, a seq. */
function eventId(e: TaskPushEvent): number | string {
  switch (e.kind) {
    case 'finished':
      return e.turn.n
    case 'moved':
    case 'failed':
    case 'cleaned-up':
      return e.seq
    case 'asks':
    case 'ask-answered':
      return e.ask
    case 'notifies':
      return e.total
  }
}
const matches = (tasks: string[] | undefined, item: Item) => !tasks?.length || item.tasks.some((t) => tasks.includes(t))

function ackFields(k: PushKey): Record<string, unknown> {
  if (k.kind === 'catch-up') return { kind: k.kind, tasks: k.tasks.map((t) => t.task) }
  return { taskId: k.task, kind: k.kind, n: k.kind === 'finished' ? k.turn : null, ...(k.kind === 'asks' ? { ask: k.ask } : {}) }
}
