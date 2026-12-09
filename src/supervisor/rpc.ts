// Newline-delimited JSON-RPC 2.0 over a socket (spec §2.3), used by both ends of supervisor.sock.
// A handler error that is a CcscxError travels as `{code: -32000, message, data: {error: code, hint?}}`
// and comes back out of `request()` as the same CcscxError, structured hint included.
import type { Socket } from 'node:net'
import { CcscxError, type Hint } from '../core/errors'

export type RequestHandler = (method: string, params: unknown, id: number | string) => Promise<unknown>
export type NotificationHandler = (method: string, params: unknown) => void

type Message = {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string; data?: { error?: string; hint?: Hint } }
}

const APP_ERROR = -32000

/**
 * The connection closed before an answer came. `unsent`: writing the request itself failed, so the
 * other side never read it.
 */
export class RpcDisconnected extends CcscxError {
  constructor(readonly unsent = false) {
    super('supervisor-disconnected', 'the connection to the Supervisor closed')
  }
}

export class RpcPeer {
  private seq = 0
  private buf = ''
  private pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void; unsent?: true }>()
  private ended = false
  private paused = false
  readonly closed: Promise<void>

  constructor(
    readonly socket: Socket,
    private handlers: { request?: RequestHandler; notification?: NotificationHandler } = {},
  ) {
    socket.setEncoding('utf8')
    socket.on('data', (d: string) => this.onData(d))
    socket.on('error', () => {}) // 'close' follows
    this.closed = new Promise((resolve) =>
      socket.once('close', () => {
        this.ended = true
        for (const p of this.pending.values()) p.fail(new RpcDisconnected(p.unsent))
        this.pending.clear()
        resolve()
      }),
    )
  }

  get isClosed(): boolean {
    return this.ended || this.socket.destroyed
  }

  /** The id the next `request` will carry. */
  get nextId(): number {
    return this.seq + 1
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.isClosed) return Promise.reject(new RpcDisconnected(true))
    const id = ++this.seq
    return new Promise<T>((ok, fail) => {
      const entry: { ok: (v: unknown) => void; fail: (e: Error) => void; unsent?: true } = { ok: ok as (v: unknown) => void, fail }
      this.pending.set(id, entry)
      this.socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })}\n`, (err) => {
        if (err) entry.unsent = true
      })
    })
  }

  notify(method: string, params?: unknown): void {
    if (!this.isClosed) this.send({ jsonrpc: '2.0', method, params: params ?? {} })
  }

  /** Resolves once everything written so far has been handed to the OS. */
  flush(): Promise<void> {
    if (this.isClosed) return Promise.resolve()
    return new Promise((r) => this.socket.write('', () => r()))
  }

  close(): void {
    this.socket.destroy()
  }

  pauseReading(): () => void {
    this.paused = true
    this.socket.pause()
    return () => {
      this.paused = false
      this.onData('')
      if (!this.paused && !this.isClosed) this.socket.resume()
    }
  }

  private send(msg: Message): void {
    this.socket.write(`${JSON.stringify(msg)}\n`)
  }

  private onData(chunk: string): void {
    this.buf += chunk
    for (let i = this.buf.indexOf('\n'); i >= 0 && !this.paused && !this.isClosed; i = this.buf.indexOf('\n')) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (line) this.onLine(line)
    }
  }

  private onLine(line: string): void {
    let msg: Message
    try {
      msg = JSON.parse(line) as Message
    } catch {
      this.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      return
    }
    if (typeof msg.method === 'string') {
      if (msg.id === undefined || msg.id === null) this.handlers.notification?.(msg.method, msg.params)
      else void this.answer(msg.id, msg.method, msg.params)
      return
    }
    if (typeof msg.id !== 'number') return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if (msg.error) p.fail(new CcscxError(msg.error.data?.error ?? 'rpc-error', msg.error.message, msg.error.data?.hint))
    else p.ok(msg.result)
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      if (!this.handlers.request) throw new CcscxError('unknown-method', `unknown method '${method}'`)
      const result = await this.handlers.request(method, params, id)
      if (!this.isClosed) this.send({ jsonrpc: '2.0', id, result: result ?? null })
    } catch (err) {
      if (this.isClosed) return
      const e =
        err instanceof CcscxError
          ? {
              code: err.code === 'unknown-method' ? -32601 : APP_ERROR,
              message: err.message,
              data: err.hint ? { error: err.code, hint: err.hint } : { error: err.code },
            }
          : { code: -32603, message: err instanceof Error ? err.message : String(err), data: { error: 'internal' } }
      this.send({ jsonrpc: '2.0', id, error: e })
    }
  }
}
