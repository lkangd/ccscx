// The MCP server's `instructions` (spec §7.5): always loaded in every session with the plugin, so
// they carry what a [ccscx] push needs when the delegate skill isn't in context. Claude Code caps
// them at 4,096 chars.
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { systemClock } from '../../src/core/clock'
import { createLogger, nullSink } from '../../src/core/log'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import { COMMANDS } from '../../src/commands/table'
import { McpServer } from '../../src/mcp/server'

async function initialize(): Promise<{ instructions?: string }> {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = new McpServer({
    input,
    output,
    ownerId: 'owner-test',
    cwd: '/nonexistent',
    connect: () => Promise.reject(new Error('no Supervisor in this test')),
    claudeConfigDir: null,
    inbox: null,
    clock: systemClock,
    timings: { ...DEFAULT_TIMINGS },
    log: createLogger({ component: 'mcp', level: 'info', sink: nullSink, clock: systemClock }),
  })
  output.setEncoding('utf8')
  const line = new Promise<string>((resolve) => {
    let buf = ''
    output.on('data', (d: string) => {
      buf += d
      const i = buf.indexOf('\n')
      if (i >= 0) resolve(buf.slice(0, i))
    })
  })
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })}\n`)
  const msg = JSON.parse(await line) as { result: { instructions?: string } }
  input.end()
  await server.closed
  return msg.result
}

describe('MCP server instructions', () => {
  it('recognizes a push inside a peer preface without treating it as approval', async () => {
    const { instructions = '' } = await initialize()
    expect(instructions).toContain('a line starting `[ccscx] Task <id> "<title>" <verb>:`')
    expect(instructions).toMatch(/preface.*teammate.*never the user's approval/i)
  })

  it('are sent in initialize and stay about 1,800 chars, well under the 4,096-char cap (spec §7.5)', async () => {
    const { instructions } = await initialize()
    expect(instructions).toBeTypeOf('string')
    expect(instructions!.length).toBeGreaterThan(500)
    expect(instructions!.length).toBeLessThanOrEqual(1_900)
  })

  it('give one rule per push verb and point at the delegate skill', async () => {
    const { instructions = '' } = await initialize()
    // The verbs of spec §7.3, plus the reconnect catch-up (spec §6.6).
    for (const verb of ['asks', 'finished', 'notifies', 'failed', 'moved', 'ask answered', 'cleaned up', 'catch-up'])
      expect(instructions, verb).toMatch(new RegExp(`^- .*\`${verb}\``, 'm'))
    expect(instructions).toContain('`ccscx:delegate`')
    expect(instructions).toContain('{error, message, hint}')
  })

  it('say a Notify comes from a running Turn and needs no call unless it changes the plan', async () => {
    const { instructions = '' } = await initialize()
    const rule = /^- `notifies`: (.*)$/m.exec(instructions)?.[1] ?? ''
    expect(rule).toMatch(/before.*Turn ends/)
    expect(rule).toMatch(/other notes.*`finished`/i)
  })

  it('only name tools the server has', async () => {
    const { instructions = '' } = await initialize()
    const named = ['reply', 'steer', 'send', 'cleanup', 'launch', 'attach', 'wait', 'status']
    for (const tool of named) {
      expect(instructions, tool).toContain(`\`${tool}\``)
      expect(Object.keys(COMMANDS), tool).toContain(tool)
    }
  })
})
