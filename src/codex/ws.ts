// A minimal WebSocket (RFC 6455) over a unix socket, with no dependencies. `codex app-server
// --listen unix://PATH` speaks WebSocket on that socket, one JSON-RPC message per text frame
// (codex-rs/app-server-transport/src/transport/unix_socket.rs), so this is the framing the
// adapter and the fake app-server share. No extensions, no compression, no subprotocols.
import { createHash, randomBytes } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import { type Clock, systemClock, type Timer } from '../core/clock'
import { DEFAULT_TIMINGS } from '../core/timings'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const OP_CONT = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024

/** A message-oriented duplex: what the JSON-RPC peer runs over. */
export interface MessageChannel {
  send(text: string): void
  close(): void
  /** Messages that arrive before a handler is set are queued for it. */
  onMessage(fn: (text: string) => void): void
  /** Called once, when the underlying socket is gone. */
  onClose(fn: () => void): void
}

const acceptKey = (key: string) => createHash('sha1').update(key + GUID).digest('base64')

/** Reads an HTTP head (up to the blank line) off the socket; resolves with it and any bytes after it. */
function readHead(socket: Socket): Promise<{ head: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf('\r\n\r\n')
      if (end >= 0) {
        // Hold further bytes until the channel attaches its own reader.
        socket.pause()
        cleanup()
        resolve({ head: buf.subarray(0, end).toString('latin1'), rest: buf.subarray(end + 4) })
      } else if (buf.length > 64 * 1024) {
        cleanup()
        reject(new Error('websocket handshake: header too large'))
      }
    }
    const onEnd = () => {
      cleanup()
      reject(new Error('websocket handshake: connection closed'))
    }
    const onError = (e: Error) => {
      cleanup()
      reject(e)
    }
    const cleanup = () => {
      socket.off('data', onData)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
      socket.off('error', onError)
    }
    socket.on('data', onData)
    socket.on('end', onEnd)
    socket.on('close', onEnd)
    socket.on('error', onError)
  })
}

function headers(head: string): { startLine: string; fields: Map<string, string> } {
  const [startLine = '', ...lines] = head.split('\r\n')
  const fields = new Map<string, string>()
  for (const line of lines) {
    const i = line.indexOf(':')
    if (i > 0) fields.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim())
  }
  return { startLine, fields }
}

/** Connects to a WebSocket server listening on a unix socket. */
export async function wsConnect(socketPath: string, path = '/', clock: Clock = systemClock): Promise<WebSocketChannel> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const s = connect(socketPath)
    s.once('connect', () => {
      s.off('error', reject)
      resolve(s)
    })
    s.once('error', reject)
  })
  const key = randomBytes(16).toString('base64')
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  )
  try {
    const { head, rest } = await readHead(socket)
    const { startLine, fields } = headers(head)
    if (!/^HTTP\/1\.1 101\b/.test(startLine)) throw new Error(`websocket handshake refused: ${startLine}`)
    if (fields.get('sec-websocket-accept') !== acceptKey(key)) throw new Error('websocket handshake: bad accept key')
    return new WebSocketChannel(socket, true, rest, clock)
  } catch (e) {
    socket.destroy()
    throw e
  }
}

/** Completes the server side of the handshake on an accepted socket. */
export async function wsAccept(socket: Socket, clock: Clock = systemClock): Promise<WebSocketChannel> {
  const { head, rest } = await readHead(socket)
  const { startLine, fields } = headers(head)
  const key = fields.get('sec-websocket-key')
  if (!/^GET \S+ HTTP\/1\.1$/.test(startLine) || !key || fields.get('upgrade')?.toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    throw new Error(`not a websocket upgrade: ${startLine}`)
  }
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  )
  return new WebSocketChannel(socket, false, rest, clock)
}

export class WebSocketChannel implements MessageChannel {
  private buf: Buffer
  private fragments: Buffer[] = []
  private fragmentOp = 0
  private queued: string[] = []
  private messageFn: ((text: string) => void) | undefined
  private closeFns: (() => void)[] = []
  private isClosed = false
  private sentClose = false
  private closeGrace: Timer | null = null

  constructor(
    private readonly socket: Socket,
    /** Clients mask their frames; servers don't. */
    private readonly mask: boolean,
    initial: Buffer,
    private readonly clock: Clock = systemClock,
  ) {
    this.buf = initial
    socket.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
      this.parse()
    })
    socket.on('error', () => socket.destroy())
    socket.on('close', () => this.finish())
    socket.resume()
    if (initial.length) queueMicrotask(() => this.parse())
  }

  send(text: string): void {
    if (this.isClosed || this.sentClose) return
    this.write(OP_TEXT, Buffer.from(text, 'utf8'))
  }

  close(): void {
    if (this.isClosed) return
    if (!this.sentClose) {
      this.sentClose = true
      this.write(OP_CLOSE, Buffer.from([0x03, 0xe8])) // 1000 normal closure
    }
    this.socket.end()
    // A peer that never answers the close doesn't keep the socket open.
    this.closeGrace ??= this.clock.setTimeout(() => this.socket.destroy(), DEFAULT_TIMINGS.wsCloseGraceMs)
  }

  /** Drops the connection at once, without a close frame. */
  destroy(): void {
    this.socket.destroy()
  }

  onMessage(fn: (text: string) => void): void {
    this.messageFn = fn
    const queued = this.queued
    this.queued = []
    for (const t of queued) fn(t)
  }

  onClose(fn: () => void): void {
    if (this.isClosed) queueMicrotask(fn)
    else this.closeFns.push(fn)
  }

  private finish() {
    if (this.isClosed) return
    this.isClosed = true
    if (this.closeGrace) this.clock.clearTimeout(this.closeGrace)
    for (const fn of this.closeFns) fn()
    this.closeFns = []
  }

  private deliver(text: string) {
    if (this.messageFn) this.messageFn(text)
    else this.queued.push(text)
  }

  private write(op: number, payload: Buffer) {
    const len = payload.length
    const lenBytes = len < 126 ? 0 : len < 0x10000 ? 2 : 8
    const head = Buffer.alloc(2 + lenBytes + (this.mask ? 4 : 0))
    head[0] = 0x80 | op
    head[1] = (this.mask ? 0x80 : 0) | (len < 126 ? len : len < 0x10000 ? 126 : 127)
    if (lenBytes === 2) head.writeUInt16BE(len, 2)
    else if (lenBytes === 8) head.writeBigUInt64BE(BigInt(len), 2)
    let body = payload
    if (this.mask) {
      const key = randomBytes(4)
      key.copy(head, 2 + lenBytes)
      body = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) body[i] = payload[i]! ^ key[i & 3]!
    }
    if (!this.socket.writable) return
    this.socket.write(Buffer.concat([head, body]))
  }

  private parse() {
    while (!this.isClosed) {
      const b = this.buf
      if (b.length < 2) return
      const fin = (b[0]! & 0x80) !== 0
      const op = b[0]! & 0x0f
      const masked = (b[1]! & 0x80) !== 0
      let len = b[1]! & 0x7f
      let at = 2
      if (len === 126) {
        if (b.length < 4) return
        len = b.readUInt16BE(2)
        at = 4
      } else if (len === 127) {
        if (b.length < 10) return
        const big = b.readBigUInt64BE(2)
        if (big > BigInt(MAX_MESSAGE_BYTES)) return this.protocolError()
        len = Number(big)
        at = 10
      }
      const maskAt = at
      if (masked) at += 4
      if (b.length < at + len) return
      let payload = b.subarray(at, at + len)
      if (masked) {
        const out = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) out[i] = payload[i]! ^ b[maskAt + (i & 3)]!
        payload = out
      }
      this.buf = b.subarray(at + len)
      this.frame(fin, op, payload)
    }
  }

  private frame(fin: boolean, op: number, payload: Buffer) {
    switch (op) {
      case OP_PING:
        this.write(OP_PONG, payload)
        return
      case OP_PONG:
        return
      case OP_CLOSE:
        if (!this.sentClose) {
          this.sentClose = true
          this.write(OP_CLOSE, payload.subarray(0, 2))
        }
        this.socket.end()
        return
      case OP_TEXT:
      case OP_BINARY:
        this.fragmentOp = op
        this.fragments = [payload]
        break
      case OP_CONT:
        this.fragments.push(payload)
        break
      default:
        return this.protocolError()
    }
    if (!fin) return
    const data = Buffer.concat(this.fragments)
    this.fragments = []
    // Binary frames only carry compressed traffic, which is never negotiated here.
    if (this.fragmentOp === OP_TEXT) this.deliver(data.toString('utf8'))
  }

  private protocolError() {
    this.buf = Buffer.alloc(0)
    this.socket.destroy()
  }
}
