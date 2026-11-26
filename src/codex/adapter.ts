// The Codex adapter: the Supervisor's one client of its `codex app-server`. It connects to
// `app-server.sock` (WebSocket over the unix socket), runs the `initialize` handshake with the
// experimental API on (dynamic tools need it), and then gives typed requests, notifications and
// server->client request handlers over the pinned protocol (src/codex/protocol.ts).
import type { Clock } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import type {
  ClientInfo,
  ClientMethod,
  ClientParams,
  ClientResponses,
  InitializeResponse,
  ServerNotification,
  ServerRequestMethod,
  ServerRequestParams,
  ServerResponses,
} from './protocol'
import { METHOD_NOT_FOUND, RpcClosedError, RpcError, RpcPeer, type RpcMessage } from './rpc'
import { wsConnect } from './ws'

/** A JSON-RPC error the app-server answered a request with. */
export class CodexRpcError extends Error {
  constructor(
    readonly method: string,
    readonly rpcCode: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`)
    this.name = 'CodexRpcError'
  }
}

export type ServerRequestHandler<M extends ServerRequestMethod> = (
  params: ServerRequestParams<M>,
) => Promise<ServerResponses[M]>

export interface CodexConnection {
  /** The server's `initialize` result. `userAgent` carries its Codex version (spec §4.6). */
  readonly serverInfo: InitializeResponse
  /**
   * Sends a request and resolves with its result. Rejects with CodexRpcError when the server
   * answers with an error, and with CcscxError `app-server-disconnected` once the connection is gone.
   */
  request<M extends ClientMethod>(method: M, params: ClientParams<M>): Promise<ClientResponses[M]>
  /** Subscribes to every server notification. Returns the unsubscribe function. */
  onNotification(fn: (n: ServerNotification) => void): () => void
  /** Answers one kind of server->client request, replacing any earlier handler for it. */
  onServerRequest<M extends ServerRequestMethod>(method: M, handler: ServerRequestHandler<M>): void
  close(): void
  /** Resolves when the connection is gone, whichever side closed it. */
  readonly closed: Promise<void>
}

/** Sees every message on a connection, both directions (`out` = sent by ccscx), bodies included. */
export type WireTap = (dir: 'in' | 'out', msg: RpcMessage) => void

export type ConnectOptions = {
  clientInfo: ClientInfo
  log?: Logger
  /** For `test:live`'s transcripts (spec §13.3). */
  tap?: WireTap
  /** Default: the system clock. */
  clock?: Clock
}

export async function connectCodex(socketPath: string, opts: ConnectOptions): Promise<CodexConnection> {
  let channel
  try {
    channel = await wsConnect(socketPath, '/', opts.clock)
  } catch (e) {
    throw new CcscxError('app-server-unreachable', `can't connect to the app-server at ${socketPath}: ${(e as Error).message}`)
  }
  const log = opts.log
  const listeners = new Set<(n: ServerNotification) => void>()
  const handlers = new Map<string, (params: never) => Promise<unknown>>()

  const peer = new RpcPeer(channel, {
    onNotification(method, params) {
      const n = { method, params } as ServerNotification
      for (const fn of [...listeners]) {
        try {
          fn(n)
        } catch (e) {
          log?.error('codex.listener-error', { method, error: e as Error })
        }
      }
    },
    async onRequest(method, params) {
      const handler = handlers.get(method)
      if (!handler) {
        log?.warn('codex.unhandled-server-request', { method })
        throw new RpcError(METHOD_NOT_FOUND, `ccscx does not handle ${method}`)
      }
      return handler(params as never)
    },
    tap:
      log || opts.tap
        ? (dir: 'in' | 'out', msg: RpcMessage) => {
            log?.debug('codex.wire', { dir, ...summary(msg) })
            opts.tap?.(dir, msg)
          }
        : undefined,
  })

  const request = async <M extends ClientMethod>(method: M, params: ClientParams<M>): Promise<ClientResponses[M]> => {
    try {
      return (await peer.request(method, params)) as ClientResponses[M]
    } catch (e) {
      if (e instanceof RpcError) throw new CodexRpcError(method, e.code, e.message, e.data)
      if (e instanceof RpcClosedError) throw new CcscxError('app-server-disconnected', `the app-server connection closed during ${method}`)
      throw e
    }
  }

  let serverInfo: InitializeResponse
  try {
    serverInfo = await request('initialize', {
      clientInfo: opts.clientInfo,
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
  } catch (e) {
    peer.close()
    throw e
  }
  peer.notify('initialized')
  log?.info('codex.connected', { userAgent: serverInfo.userAgent })

  return {
    serverInfo,
    request,
    onNotification(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    onServerRequest(method, handler) {
      handlers.set(method, handler as (params: never) => Promise<unknown>)
    },
    close: () => peer.close(),
    closed: peer.closed,
  }
}

/** Ids and methods only: bodies carry prompts, which are never logged above debug. */
function summary(msg: RpcMessage): Record<string, unknown> {
  return {
    id: 'id' in msg ? msg.id : undefined,
    method: 'method' in msg ? msg.method : undefined,
    error: 'error' in msg ? msg.error.code : undefined,
  }
}
