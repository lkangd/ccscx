// The fake app-server's control socket: newline-delimited JSON-RPC on a plain unix socket, so a
// test can steer a fake running in another process (the bin). Methods:
//   status                     -> FakeStatus & { pid }
//   release {gate, value?}     -> {}     releases a script's `turn.waitFor(gate)`
//   wire                       -> WireRecord[]
//   dropConnections            -> {}     drops every app-server client connection
//   shutdown                   -> {}     closes the fake; the bin then exits 0
import { connect, createServer, type Server, type Socket } from 'node:net'
import { rmSync } from 'node:fs'
import { RpcError, RpcPeer } from '../../src/codex/rpc'
import type { MessageChannel } from '../../src/codex/ws'
import type { FakeAppServer, FakeStatus, WireRecord } from './fake'

function ndjsonChannel(socket: Socket): MessageChannel {
  let buf = ''
  let messageFn: ((text: string) => void) | undefined
  const queued: string[] = []
  const closeFns: (() => void)[] = []
  let closed = false
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      if (messageFn) messageFn(line)
      else queued.push(line)
    }
  })
  socket.on('error', () => socket.destroy())
  socket.on('close', () => {
    closed = true
    for (const fn of closeFns.splice(0)) fn()
  })
  return {
    send: (text) => void (socket.writable && socket.write(`${text}\n`)),
    close: () => socket.end(),
    onMessage(fn) {
      messageFn = fn
      for (const t of queued.splice(0)) fn(t)
    },
    onClose(fn) {
      if (closed) queueMicrotask(fn)
      else closeFns.push(fn)
    },
  }
}

export async function serveFakeControl(
  fake: FakeAppServer,
  socketPath: string,
  onShutdown: () => void,
): Promise<{ close(): Promise<void> }> {
  rmSync(socketPath, { force: true })
  const sockets = new Set<Socket>()
  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    new RpcPeer(ndjsonChannel(socket), {
      async onRequest(method, params) {
        const p = (params ?? {}) as { gate?: string; value?: unknown }
        switch (method) {
          case 'status':
            return { pid: process.pid, ...fake.status() }
          case 'release':
            if (typeof p.gate !== 'string') throw new RpcError(-32602, 'release needs {gate}')
            fake.release(p.gate, p.value)
            return {}
          case 'wire':
            return fake.wire
          case 'dropConnections':
            fake.dropConnections()
            return {}
          case 'shutdown':
            setImmediate(onShutdown)
            return {}
          default:
            throw new RpcError(-32601, `unknown control method ${method}`)
        }
      },
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })
  return {
    close: () =>
      new Promise((r) => {
        server.close(() => r())
        for (const s of sockets) s.destroy()
      }),
  }
}

export interface FakeControl {
  status(): Promise<FakeStatus & { pid: number }>
  release(gate: string, value?: unknown): Promise<void>
  wire(): Promise<WireRecord[]>
  dropConnections(): Promise<void>
  shutdown(): Promise<void>
  close(): void
}

/** A client for a fake's control socket. */
export async function connectFakeControl(socketPath: string): Promise<FakeControl> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const s = connect(socketPath)
    s.once('connect', () => resolve(s))
    s.once('error', reject)
  })
  const peer = new RpcPeer(ndjsonChannel(socket))
  return {
    status: () => peer.request('status') as Promise<FakeStatus & { pid: number }>,
    release: async (gate, value) => void (await peer.request('release', { gate, value })),
    wire: () => peer.request('wire') as Promise<WireRecord[]>,
    dropConnections: async () => void (await peer.request('dropConnections')),
    shutdown: async () => void (await peer.request('shutdown')),
    close: () => peer.close(),
  }
}
