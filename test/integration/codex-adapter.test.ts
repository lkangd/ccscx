import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectCodex, type CodexConnection } from '../../src/codex/adapter'
import type { ServerNotification } from '../../src/codex/protocol'
import { defineScript, startFakeAppServer, textOf, type FakeAppServer } from '../fake-app-server/fake'
import { tempDir } from '../helpers/git'

const askTool = {
  type: 'function' as const,
  name: 'ask',
  description: 'Ask the Planning session a question.',
  inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
}

const text = (t: string) => [{ type: 'text' as const, text: t, text_elements: [] }]

let fake: FakeAppServer | undefined
let conn: CodexConnection | undefined
afterEach(async () => {
  conn?.close()
  await fake?.close()
  conn = fake = undefined
})

async function start(script = defineScript({}), opts: { stateDir?: string } = {}) {
  const dir = tempDir()
  fake = await startFakeAppServer({ socketPath: join(dir, 'app-server.sock'), script, ...opts })
  conn = await connectCodex(fake.socketPath, { clientInfo: { name: 'ccscx-test', title: null, version: '0.0.0' } })
  return { fake, conn, dir }
}

/** Records every notification from now on; `turnCompleted` resolves with those up to `turn/completed`. */
function recordNotifications(c: CodexConnection) {
  const seen: ServerNotification[] = []
  const waiters: (() => void)[] = []
  c.onNotification((n) => {
    seen.push(n)
    for (const w of waiters.splice(0)) w()
  })
  return {
    async turnCompleted(turnId: string): Promise<ServerNotification[]> {
      const end = () => seen.findIndex((n) => n.method === 'turn/completed' && n.params.turn.id === turnId)
      while (end() < 0) await new Promise<void>((r) => waiters.push(r))
      return seen.slice(0, end() + 1)
    },
  }
}

describe('the Codex adapter against the fake app-server', () => {
  it('initializes with the experimental API and reads the server version from userAgent', async () => {
    const { conn, fake } = await start()
    expect(conn.serverInfo.userAgent).toContain('0.168.0')
    const init = fake.wire.find((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'initialize')
    expect(init?.msg).toMatchObject({ params: { capabilities: { experimentalApi: true } } })
    await vi.waitFor(() =>
      expect(fake.wire.some((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'initialized')).toBe(true),
    )
  })

  it('runs a Turn that calls a dynamic tool, awaits the answer, and completes', async () => {
    const script = defineScript({
      async onTurn(turn) {
        await turn.plan([{ step: 'Ask the planner', status: 'inProgress' }])
        const answer = await turn.callTool('ask', { question: 'Which port?' })
        await turn.message(`Using ${answer.contentItems.map((c) => ('text' in c ? c.text : '')).join('')}`, 'final_answer')
      },
    })
    const { conn } = await start(script)

    const toolCalls: unknown[] = []
    conn.onServerRequest('item/tool/call', async (params) => {
      toolCalls.push(params)
      return { success: true, contentItems: [{ type: 'inputText', text: 'port 8080' }] }
    })

    const { thread } = await conn.request('thread/start', {
      cwd: '/tmp',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      dynamicTools: [askTool],
    })
    const notes = recordNotifications(conn)
    const started = await conn.request('turn/start', { threadId: thread.id, input: text('pick a port') })
    expect(started.turn.status).toBe('inProgress')
    const seen = await notes.turnCompleted(started.turn.id)

    expect(toolCalls).toEqual([
      expect.objectContaining({ threadId: thread.id, turnId: started.turn.id, tool: 'ask', arguments: { question: 'Which port?' } }),
    ])
    const methods = seen.map((n) => n.method)
    expect(methods).toContain('turn/started')
    expect(methods).toContain('turn/plan/updated')
    const completed = seen.at(-1)
    expect(completed).toMatchObject({ method: 'turn/completed', params: { turn: { status: 'completed', error: null } } })
    const finalMessage = seen.find(
      (n) => n.method === 'item/completed' && n.params.item.type === 'agentMessage' && n.params.item.phase === 'final_answer',
    )
    expect(finalMessage).toMatchObject({ params: { item: { text: 'Using port 8080' } } })
  })

  it('fails a Turn with the scripted codexErrorInfo', async () => {
    const script = defineScript({ onTurn: async (turn) => turn.fail('usageLimitExceeded', 'You have hit your usage limit.') })
    const { conn } = await start(script)
    const { thread } = await conn.request('thread/start', { cwd: '/tmp' })
    const notes = recordNotifications(conn)
    const started = await conn.request('turn/start', { threadId: thread.id, input: text('go') })
    const seen = await notes.turnCompleted(started.turn.id)

    expect(seen).toContainEqual(
      expect.objectContaining({ method: 'error', params: expect.objectContaining({ willRetry: false, error: expect.objectContaining({ codexErrorInfo: 'usageLimitExceeded' }) }) }),
    )
    expect(seen.at(-1)).toMatchObject({
      params: { turn: { status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'You have hit your usage limit.' } } },
    })
  })

  it('delivers a Steer into the running Turn', async () => {
    const script = defineScript({
      async onTurn(turn) {
        const steer = await turn.nextSteer()
        await turn.message(`steered: ${steer}`, 'final_answer')
      },
    })
    const { conn } = await start(script)
    const { thread } = await conn.request('thread/start', { cwd: '/tmp' })
    const notes = recordNotifications(conn)
    const started = await conn.request('turn/start', { threadId: thread.id, input: text('go') })
    const steered = await conn.request('turn/steer', { threadId: thread.id, expectedTurnId: started.turn.id, input: text('use 9090') })
    expect(steered.turnId).toBe(started.turn.id)
    const seen = await notes.turnCompleted(started.turn.id)
    expect(seen.at(-1)).toMatchObject({ params: { turn: { status: 'completed' } } })
    expect(seen).toContainEqual(
      expect.objectContaining({ method: 'item/completed', params: expect.objectContaining({ item: expect.objectContaining({ text: 'steered: use 9090' }) }) }),
    )
    await expect(
      conn.request('turn/steer', { threadId: thread.id, expectedTurnId: started.turn.id, input: text('late') }),
    ).rejects.toMatchObject({ rpcCode: -32600, message: expect.stringContaining('no active turn to steer') })
  })

  it('interrupts a Turn blocked in a dynamic tool call', async () => {
    const script = defineScript({ onTurn: async (turn) => void (await turn.callTool('ask', { question: 'q' })) })
    const { conn } = await start(script)
    let called!: () => void
    const toolCalled = new Promise<void>((r) => (called = r))
    conn.onServerRequest('item/tool/call', () => {
      called()
      return new Promise(() => {}) // never answered
    })
    const { thread } = await conn.request('thread/start', { cwd: '/tmp', dynamicTools: [askTool] })
    const notes = recordNotifications(conn)
    const started = await conn.request('turn/start', { threadId: thread.id, input: text('go') })
    await toolCalled
    await conn.request('turn/interrupt', { threadId: thread.id, turnId: started.turn.id })
    const seen = await notes.turnCompleted(started.turn.id)
    expect(seen.at(-1)).toMatchObject({ params: { turn: { status: 'interrupted' } } })
  })

  it('replays a pending tool call to a client that resumes the thread', async () => {
    const script = defineScript({
      async onTurn(turn) {
        const r = await turn.callTool('ask', { question: 'still there?' })
        await turn.message(`got ${textOf(r)}`, 'final_answer')
      },
    })
    const { conn: first, fake } = await start(script)
    let called!: () => void
    const toolCalled = new Promise<void>((r) => (called = r))
    first.onServerRequest('item/tool/call', () => {
      called()
      return new Promise(() => {})
    })
    const { thread } = await first.request('thread/start', { cwd: '/tmp', dynamicTools: [askTool] })
    const started = await first.request('turn/start', { threadId: thread.id, input: text('go') })
    await toolCalled
    first.close()
    await first.closed

    const second = await connectCodex(fake.socketPath, { clientInfo: { name: 'ccscx-test', title: null, version: '0.0.0' } })
    try {
      const replayed: unknown[] = []
      second.onServerRequest('item/tool/call', async (params) => {
        replayed.push(params)
        return { success: true, contentItems: [{ type: 'inputText', text: 'yes' }] }
      })
      const notes = recordNotifications(second)
      await second.request('thread/resume', { threadId: thread.id, excludeTurns: true })
      const seen = await notes.turnCompleted(started.turn.id)
      expect(replayed).toEqual([expect.objectContaining({ turnId: started.turn.id, arguments: { question: 'still there?' } })])
      expect(seen.at(-1)).toMatchObject({ params: { turn: { status: 'completed' } } })
    } finally {
      second.close()
    }
  })

  it('carries messages of every WebSocket length encoding', async () => {
    const sizes = [10, 300, 70_000]
    const script = defineScript({
      async onTurn(turn) {
        for (const n of sizes) await turn.message('x'.repeat(n))
        await turn.message(turn.text.length.toString(), 'final_answer')
      },
    })
    const { conn } = await start(script)
    const { thread } = await conn.request('thread/start', { cwd: '/tmp' })
    const notes = recordNotifications(conn)
    const started = await conn.request('turn/start', { threadId: thread.id, input: text('y'.repeat(100_000)) })
    const seen = await notes.turnCompleted(started.turn.id)
    const texts = seen.flatMap((n) => (n.method === 'item/completed' && n.params.item.type === 'agentMessage' ? [n.params.item.text.length] : []))
    expect(texts).toEqual([...sizes, 6])
  })

  it('rejects a request the server answers with an error', async () => {
    const { conn } = await start()
    await expect(conn.request('thread/read', { threadId: 'no-such-thread' })).rejects.toMatchObject({
      name: 'CodexRpcError',
      method: 'thread/read',
    })
  })

  it('answers server requests that have no handler with a method-not-found error', async () => {
    const script = defineScript({
      async onTurn(turn) {
        const r = await turn.callTool('ask', { question: 'anyone?' }).then(
          () => 'answered',
          (e: Error) => e.message,
        )
        await turn.message(r, 'final_answer')
      },
    })
    const { conn } = await start(script)
    const { thread } = await conn.request('thread/start', { cwd: '/tmp', dynamicTools: [askTool] })
    const notes = recordNotifications(conn)
    const started = await conn.request('turn/start', { threadId: thread.id, input: text('go') })
    const seen = await notes.turnCompleted(started.turn.id)
    const final = seen.find((n) => n.method === 'item/completed' && n.params.item.type === 'agentMessage')
    expect(final).toMatchObject({ params: { item: { text: expect.stringContaining('item/tool/call') } } })
  })

  it('reads a finished Turn back from the rollout store, also after the server restarts', async () => {
    const stateDir = join(tempDir(), 'state')
    const { conn } = await start(defineScript({ onTurn: (turn) => turn.message('all done', 'final_answer') }), { stateDir })
    const { thread } = await conn.request('thread/start', { cwd: '/tmp' })
    const notes = recordNotifications(conn)
    const started = await conn.request('turn/start', { threadId: thread.id, input: text('go') })
    await notes.turnCompleted(started.turn.id)

    const turns = await conn.request('thread/turns/list', { threadId: thread.id })
    expect(turns.data).toEqual([expect.objectContaining({ id: started.turn.id, status: 'completed' })])

    conn.close()
    await fake!.close()
    const second = await start(defineScript({}), { stateDir })
    const resumed = await second.conn.request('thread/resume', { threadId: thread.id, excludeTurns: true })
    expect(resumed.thread.id).toBe(thread.id)
    const after = await second.conn.request('thread/turns/list', { threadId: thread.id })
    expect(after.data.map((t) => [t.id, t.status])).toEqual([[started.turn.id, 'completed']])
  })

  it('rejects pending requests when the server goes away', async () => {
    const script = defineScript({ onTurn: async (turn) => void (await turn.waitFor('never')) })
    const { conn, fake } = await start(script)
    const closed = conn.closed
    await fake.close()
    await closed
    await expect(conn.request('thread/start', {})).rejects.toMatchObject({ code: 'app-server-disconnected' })
  })
})
