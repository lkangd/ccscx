// A JSON-RPC peer over a MessageChannel, in the app-server's dialect: JSON-RPC 2.0 messages
// without the `jsonrpc` member (see JSONRPCMessage in the generated schema). Either side can send
// requests and notifications, which is what the app-server's server->client requests need.
import type { MessageChannel } from './ws'

export type RequestId = string | number

export type RpcMessage =
  | { id: RequestId; method: string; params?: unknown }
  | { method: string; params?: unknown }
  | { id: RequestId; result: unknown }
  | { id: RequestId; error: { code: number; message: string; data?: unknown } }

/** A JSON-RPC error: thrown by a request handler to answer with it, and rejected from `request`. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

/** Rejected from every pending and later `request` once the channel is gone. */
export class RpcClosedError extends Error {
  constructor() {
    super('connection closed')
    this.name = 'RpcClosedError'
  }
}

export const METHOD_NOT_FOUND = -32601
export const INTERNAL_ERROR = -32603

export type RpcHandlers = {
  /** Answers a request from the other side. Throw RpcError to answer with that error. */
  onRequest?: (method: string, params: unknown, id: RequestId) => Promise<unknown>
  onNotification?: (method: string, params: unknown) => void
  /** Sees every message, both directions, before it is handled or after it is sent. */
  tap?: (dir: 'in' | 'out', msg: RpcMessage) => void
}

export class RpcPeer {
  private nextId = 1
  private readonly pending = new Map<RequestId, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private isClosed = false
  readonly closed: Promise<void>

  constructor(
    private readonly channel: MessageChannel,
    private readonly handlers: RpcHandlers = {},
  ) {
    let markClosed!: () => void
    this.closed = new Promise((r) => (markClosed = r))
    channel.onClose(() => {
      this.isClosed = true
      const pending = [...this.pending.values()]
      this.pending.clear()
      for (const p of pending) p.reject(new RpcClosedError())
      markClosed()
    })
    channel.onMessage((text) => this.receive(text))
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.isClosed) return Promise.reject(new RpcClosedError())
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send(params === undefined ? { id, method } : { id, method, params })
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.isClosed) return
    this.send(params === undefined ? { method } : { method, params })
  }

  close(): void {
    this.channel.close()
  }

  private send(msg: RpcMessage) {
    this.handlers.tap?.('out', msg)
    this.channel.send(JSON.stringify(msg))
  }

  private receive(text: string) {
    let msg: RpcMessage
    try {
      msg = JSON.parse(text) as RpcMessage
    } catch {
      return // Not JSON: nothing sensible to answer.
    }
    if (typeof msg !== 'object' || msg === null) return
    this.handlers.tap?.('in', msg)
    if ('method' in msg && typeof msg.method === 'string') {
      if ('id' in msg) void this.answer(msg.id, msg.method, msg.params)
      else this.handlers.onNotification?.(msg.method, msg.params)
      return
    }
    if (!('id' in msg)) return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if ('error' in msg) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data))
    else if ('result' in msg) p.resolve(msg.result)
  }

  private async answer(id: RequestId, method: string, params: unknown) {
    const onRequest = this.handlers.onRequest
    try {
      if (!onRequest) throw new RpcError(METHOD_NOT_FOUND, `method not found: ${method}`)
      const result = await onRequest(method, params, id)
      if (!this.isClosed) this.send({ id, result: result ?? null })
    } catch (e) {
      if (this.isClosed) return
      const err = e instanceof RpcError ? e : new RpcError(INTERNAL_ERROR, e instanceof Error ? e.message : String(e))
      this.send({ id, error: err.data === undefined ? { code: err.code, message: err.message } : { code: err.code, message: err.message, data: err.data } })
    }
  }
}
