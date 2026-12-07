// An in-process MCP server on the task harness's Supervisor, driven over its stdio JSON-RPC as
// Claude Code would (spec §13.2): `initialize`, `tools/list`, `tools/call`.
import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { createLogger, type Logger, nullSink } from '../../src/core/log'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import type { Inbox } from '../../src/mcp/inbox'
import { McpServer } from '../../src/mcp/server'
import type { TaskHarness } from './tasks'
import { testClient } from './supervisor'
import type { Clock } from '../../src/core/clock'

export type McpHarness = Awaited<ReturnType<typeof mcpHarness>>

type ToolResult = { content: { type: string; text: string }[]; structuredContent: Record<string, unknown>; isError?: boolean }

export async function mcpHarness(h: TaskHarness, opts: { claudeConfigDir?: string; inbox?: Inbox | null; clock?: Clock; ownerId?: string; log?: Logger } = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const ownerId = opts.ownerId ?? randomUUID()
  const clock = opts.clock ?? h.clock
  const server = new McpServer({
    input,
    output,
    ownerId,
    cwd: h.fx.repoDir,
    connect: (onNotification) => testClient(h.fx, { ownerId, onNotification }),
    claudeConfigDir: opts.claudeConfigDir ?? null,
    inbox: opts.inbox ?? null,
    clock,
    timings: { ...DEFAULT_TIMINGS },
    log: opts.log ?? createLogger({ component: 'mcp', level: 'debug', sink: nullSink, clock }),
  })
  let seq = 0
  const pending = new Map<number, (msg: { result?: unknown; error?: { message: string } }) => void>()
  let buf = ''
  output.setEncoding('utf8')
  output.on('data', (d: string) => {
    buf += d
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const msg = JSON.parse(buf.slice(0, i)) as { id: number; result?: unknown; error?: { message: string } }
      buf = buf.slice(i + 1)
      pending.get(msg.id)?.(msg)
      pending.delete(msg.id)
    }
  })
  const rpc = <T>(method: string, params?: unknown) =>
    new Promise<T>((resolve, reject) => {
      const id = ++seq
      pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result as T)))
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

  return {
    server,
    ownerId,
    rpc,
    /** Calls a tool and returns the whole MCP result. */
    callRaw: (name: string, args: Record<string, unknown> = {}) => rpc<ToolResult>('tools/call', { name, arguments: args }),
    /** Calls a tool and returns its structured result. */
    async call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const r = await rpc<ToolResult>('tools/call', { name, arguments: args })
      return r.structuredContent as T
    },
    async close() {
      input.end()
      await server.closed
    },
  }
}
