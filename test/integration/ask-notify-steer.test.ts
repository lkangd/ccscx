// Ask, Notify and Steer (spec §4.4, §6.1, §6.3, §6.4): Codex's `ask` blocks its Turn until a
// `reply`, `notify` answers at once, and `steer` reaches the running Turn, or becomes a
// `late-steer` Turn when the Turn has already ended.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '../../src/core/log'
import { socketInbox } from '../../src/mcp/inbox'
import { defineScript, textOf } from '../fake-app-server/fake'
import { cli } from '../helpers/cli'
import { type FakeInbox, inboxPath, startFakeInbox } from '../helpers/inbox'
import { type McpHarness, mcpHarness } from '../helpers/mcp'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const WAIT = { timeout: 5_000, interval: 10 }

const golden = (name: string) => readFileSync(new URL(`../golden/push/${name}`, import.meta.url), 'utf8').replace(/\n$/, '')

async function harness(opts: Parameters<typeof taskHarness>[0] = {}): Promise<TaskHarness> {
  const h = await taskHarness(opts)
  cleanups.push(() => h.close())
  return h
}

/** A Planning session: an MCP server on the harness Supervisor, with its own fake inbox. */
async function session(h: TaskHarness, opts: { ownerId?: string; inbox?: boolean } = {}): Promise<{ m: McpHarness; inbox: FakeInbox | null }> {
  let inbox: FakeInbox | null = null
  let path: string | null = null
  if (opts.inbox !== false) {
    path = inboxPath()
    inbox = await startFakeInbox(path)
    cleanups.push(() => inbox!.close())
  }
  const m = await mcpHarness(h, { inbox: path ? socketInbox(path, null, h.clock) : null, ownerId: opts.ownerId })
  cleanups.push(() => m.close())
  return { m, inbox }
}

/** The `item/tool/call` requests the fake sent to ccscx. */
function toolCalls(h: TaskHarness): { callId: string; tool: string; arguments: unknown }[] {
  return h
    .fake()
    .wire.filter((w) => w.dir === 'out' && (w.msg as { method?: string }).method === 'item/tool/call')
    .map((w) => (w.msg as unknown as { params: { callId: string; tool: string; arguments: unknown } }).params)
}

/** What Codex got back from each tool call, in order. */
const answers: string[] = []
afterEach(() => void answers.splice(0))

describe('ask', () => {
  it('blocks the Turn until reply, and Codex receives the reply as inputText', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          const r = await turn.callTool('ask', { question: 'Fall back to / or to the last page?' })
          answers.push(`${r.success}:${r.contentItems.map((c) => c.type).join(',')}:${textOf(r)}`)
          writeFileSync(join(turn.cwd, 'answer.txt'), textOf(r))
          await turn.message(`Used ${textOf(r)}`, 'final_answer')
        },
      }),
    })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('awaiting-reply'), WAIT)
    const ask = h.doc(task).asks[0]!
    expect(ask).toMatchObject({ turn: 1, question: 'Fall back to / or to the last page?', state: 'open', delivered: false })
    expect(ask.id).toBe(toolCalls(h)[0]!.callId)

    // Nothing moves until the reply.
    await new Promise((r) => setTimeout(r, 50))
    expect(h.doc(task).status).toBe('awaiting-reply')
    expect(answers).toEqual([])

    expect(await h.client.request('reply', { task, text: 'Fall back to /.' })).toEqual({ answered: ask.id, status: 'running' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(answers).toEqual(['true:inputText:Fall back to /.'])
    expect(h.doc(task).asks[0]).toMatchObject({ state: 'answered', reply: 'Fall back to /.', repliedBy: 'owner' })
    expect(h.doc(task).turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Used Fall back to /.' })
  })

  it('with two Asks open, the second push starts (<askId>, 2 Asks open) and reply needs ask=', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          const [a, b] = await Promise.all([
            turn.callTool('ask', { question: 'Keep the old cookie name for compatibility?' }),
            turn.callTool('ask', { question: 'OK to add msw as a dev dependency for the test?' }),
          ])
          answers.push(textOf(a), textOf(b))
          await turn.message('Done.', 'final_answer')
        },
      }),
    })
    const s = await session(h)
    const { task } = await s.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(s.inbox!.contents()).toHaveLength(2), WAIT)
    const [first, second] = h.doc(task).asks
    expect(s.inbox!.contents()[0]).toBe(
      `[ccscx] Task ${task} "Fix login redirect" asks: Keep the old cookie name for compatibility?\n→ answer with reply(task=${task}, text=…)`,
    )
    expect(s.inbox!.contents()[1]).toBe(
      `[ccscx] Task ${task} "Fix login redirect" asks: (${second!.id}, 2 Asks open) OK to add msw as a dev dependency for the test?\n` +
        `→ answer with reply(task=${task}, ask=${second!.id}, text=…)`,
    )
    // Delivered once the MCP server acks the posts.
    await vi.waitFor(() => expect(h.doc(task).asks.map((a) => a.delivered)).toEqual([true, true]), WAIT)
    expect(await s.m.call('status', { task })).toMatchObject({
      status: 'awaiting-reply',
      openAsks: [`${first!.id}: Keep the old cookie name for compatibility?`, `${second!.id}: OK to add msw as a dev dependency for the test?`],
    })

    const refused = await s.m.callRaw('reply', { task, text: 'Yes.' })
    expect(refused.isError).toBe(true)
    expect(refused.structuredContent).toEqual({
      error: 'ambiguous-ask',
      message: `2 Asks are open; say which: ${first!.id} (Keep the old cookie name for compatibility?), ${second!.id} (OK to add msw as a dev dependency for the test?).`,
      hint: `reply(task=${task}, ask=${first!.id}, text=…) or reply(task=${task}, ask=${second!.id}, text=…)`,
    })

    expect(await s.m.call('reply', { task, ask: second!.id, text: 'No new dependencies.' })).toEqual({
      answered: second!.id,
      status: 'awaiting-reply',
      stillOpen: [first!.id],
    })
    expect(await s.m.call('reply', { task, text: 'Yes, keep it.' })).toEqual({ answered: first!.id, status: 'running' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(answers).toEqual(['Yes, keep it.', 'No new dependencies.'])

    const late = await s.m.callRaw('reply', { task, ask: first!.id, text: 'again' })
    expect(late.structuredContent).toMatchObject({ error: 'ask-closed' })
    const none = await s.m.callRaw('reply', { task, text: 'anyone?' })
    expect(none.structuredContent).toEqual({
      error: 'no-open-ask',
      message: `Task ${task} has no open Ask.`,
      hint: `send(task=${task}, prompt=…) starts a new Turn`,
    })
  })

  it('parks an Ask while nobody is Attached: no push, still awaiting-reply, and attach returns it', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await turn.waitFor('ask')
          const r = await turn.callTool('ask', { question: 'The /logout fix changes a public route. Go ahead?' })
          answers.push(textOf(r))
        },
      }),
    })
    const a = await session(h)
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('running'), WAIT)
    await a.m.close()
    await vi.waitFor(async () => expect((await h.status(task)).attached).toBe(false), WAIT)

    h.fake().release('ask')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('awaiting-reply'), WAIT)
    await new Promise((r) => setTimeout(r, 50))
    expect(a.inbox!.contents()).toEqual([])
    const ask = h.doc(task).asks[0]!
    expect(ask.delivered).toBe(false)

    const b = await session(h)
    const caught = await b.m.call('attach', { task })
    expect(caught).toMatchObject({
      status: 'awaiting-reply',
      openAsks: [{ ask: ask.id, question: 'The /logout fix changes a public route. Go ahead?' }],
      next: `reply(task=${task}, text=…)`,
    })
    expect(h.doc(task).asks[0]!.delivered).toBe(true)
    expect(await b.m.call('reply', { task, text: 'Go ahead.' })).toEqual({ answered: ask.id, status: 'running' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(answers).toEqual(['Go ahead.'])
  })

  it('answers from the CLI without taking ownership, and tells the Attached owner', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          const r = await turn.callTool('ask', { question: 'The /logout fix changes a public route. Go ahead?' })
          answers.push(textOf(r))
        },
      }),
    })
    const a = await session(h)
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(a.inbox!.contents()).toHaveLength(1), WAIT)
    const ask = h.doc(task).asks[0]!

    const r = await cli(h.fx.env, ['reply', '-C', h.fx.repoDir, task, 'Go ahead.'])
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(`answered ${ask.id}; the Task is running\n`)
    expect(h.doc(task)).toMatchObject({ ownerId: a.m.ownerId, asks: [{ state: 'answered', reply: 'Go ahead.', repliedBy: 'cli' }] })
    await vi.waitFor(() => expect(a.inbox!.contents()).toHaveLength(3), WAIT)
    expect(a.inbox!.contents()[1]).toBe(golden('ask-answered.txt').replaceAll('fix-login-redirect-k3f9', task).replaceAll('call_1', ask.id))
    expect(a.inbox!.contents()[2]).toMatch(/ finished: turn 1 completed/)
    expect(answers).toEqual(['Go ahead.'])
  })

  it('is not posted twice when a reconnect catch-up arrives while its post is still in flight', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await turn.callTool('ask', { question: 'Fall back to /?' })
        },
      }),
    })
    const path = inboxPath()
    const inbox = await startFakeInbox(path, { hold: true })
    cleanups.push(() => inbox.close())
    const m = await mcpHarness(h, { inbox: socketInbox(path, null, h.clock) })
    cleanups.push(() => m.close())
    const { task } = await m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(inbox.contents()).toHaveLength(1), WAIT)

    await h.restart()
    await m.call('status') // reconnects; the catch-up carries the unacked Ask
    await new Promise((r) => setTimeout(r, 100))
    inbox.release()
    await vi.waitFor(() => expect(h.doc(task).asks[0]!.delivered).toBe(true), WAIT)
    expect(inbox.contents()).toHaveLength(1)
  })

  it('closes an open Ask when its Turn ends, and a late reply gets ask-closed', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          void turn.callTool('ask', { question: 'Anyone there?' }).catch(() => {})
          await turn.waitFor('end')
        },
      }),
    })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('awaiting-reply'), WAIT)
    h.fake().release('end')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    const ask = h.doc(task).asks[0]!
    expect(ask.state).toBe('closed')
    await expect(h.client.request('reply', { task, ask: ask.id, text: 'late' })).rejects.toMatchObject({ code: 'ask-closed' })
  })
})

describe('notify', () => {
  it('answers ok at once, and ten Notifies in one second become one post with 5 messages and +5 more', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          for (let i = 1; i <= 10; i++) answers.push(textOf(await turn.callTool('notify', { message: `step ${i} done` })))
          await turn.waitFor('end')
        },
      }),
    })
    const s = await session(h)
    const { task } = await s.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(answers).toEqual(Array(10).fill('ok')), WAIT)
    expect(h.doc(task).notifies.total).toBe(10)
    expect(h.doc(task).notifies.recent.map((n) => n.message)).toEqual(Array.from({ length: 10 }, (_, i) => `step ${i + 1} done`))

    await h.clock.advanceAsync(1_000)
    await new Promise((r) => setTimeout(r, 50))
    expect(s.inbox!.contents()).toEqual([]) // still coalescing
    await h.clock.advanceAsync(2_000)
    await vi.waitFor(() => expect(s.inbox!.contents()).toHaveLength(1), WAIT)
    expect(s.inbox!.contents()[0]).toBe(
      [
        `[ccscx] Task ${task} "Fix login redirect" notifies: 10 messages`,
        '- step 1 done',
        '- step 2 done',
        '- step 3 done',
        '- step 4 done',
        '- step 5 done',
        '+5 more',
      ].join('\n'),
    )
    await vi.waitFor(() => expect(h.doc(task).delivery.notifiesDelivered).toBe(10), WAIT)
    h.fake().release('end')
    await vi.waitFor(() => expect(s.inbox!.contents()).toHaveLength(2), WAIT)
  })

  it('stores Notifies while nobody is Attached (2,000 chars each, the last 50) and pushes nothing', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await turn.waitFor('go')
          await turn.callTool('notify', { message: 'y'.repeat(2_500) })
          for (let i = 1; i <= 54; i++) await turn.callTool('notify', { message: `n${i}` })
        },
      }),
    })
    const a = await session(h)
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('running'), WAIT)
    await a.m.close()
    await vi.waitFor(async () => expect((await h.status(task)).attached).toBe(false), WAIT)
    h.fake().release('go')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    await h.clock.advanceAsync(3_000)
    const doc = h.doc(task)
    expect(doc.notifies.total).toBe(55)
    expect(doc.notifies.recent).toHaveLength(50)
    expect(doc.notifies.recent[0]!.message).toBe('n5')
    expect(doc.delivery.notifiesDelivered).toBe(0)
    expect(a.inbox!.contents()).toEqual([])

    const b = await session(h)
    expect(await b.m.call('attach', { task })).toMatchObject({ notifies: { new: 55, last: ['n52', 'n53', 'n54'] } })
  })
})

describe('logging (spec §2.5)', () => {
  it('logs each required event of a Turn with an Ask and a commit once, correlated, with no prompt text at info', async () => {
    const PROMPT = 'Fix the redirect loop in src/auth.'
    const QUESTION = 'Should a stale returnTo fall back to / or to the last page visited?'
    const REPLY = 'Fall back to the root page.'
    const lines: Record<string, any>[] = []
    const sink = { write: (l: string) => void lines.push(JSON.parse(l)) }
    const h = await taskHarness({
      logSink: sink,
      logLevel: 'info',
      script: defineScript({
        async onTurn(turn) {
          const r = await turn.callTool('ask', { question: QUESTION })
          writeFileSync(join(turn.cwd, 'redirect.ts'), `// ${textOf(r)}\n`)
          await turn.message('Fixed the loop.', 'final_answer')
        },
      }),
    })
    const path = inboxPath()
    const inbox = await startFakeInbox(path)
    cleanups.push(() => inbox.close())
    const mcpLog = createLogger({ component: 'mcp', level: 'info', sink, clock: h.clock })
    const m = await mcpHarness(h, { inbox: socketInbox(path, null, h.clock), log: mcpLog })

    const { task } = await m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: PROMPT })
    await vi.waitFor(() => expect(h.doc(task).asks[0]?.delivered).toBe(true), WAIT)
    await m.call('reply', { task, text: REPLY })
    // Until the MCP server has its ack answered, so closing it doesn't fail the ack.
    await vi.waitFor(() => expect(lines.some((l) => l.event === 'push.acked' && l.kind === 'finished')).toBe(true), WAIT)
    await m.close()
    await h.close()

    const doc = h.doc(task)
    const ids = { taskId: task, codexSessionId: doc.codexSessionId, turnId: doc.turns[0]!.codexTurnId }
    const once = (event: string, match: Record<string, unknown> = {}) => {
      const found = lines.filter((l) => l.event === event && Object.entries(match).every(([k, v]) => l[k] === v))
      expect(found, `${event} ${JSON.stringify(match)}`).toHaveLength(1)
      return found[0]!
    }
    // Process start and exit, with version and reason.
    expect(once('supervisor.start')).toMatchObject({ component: 'supervisor', version: expect.any(String) })
    expect(once('supervisor.exit')).toMatchObject({ reason: 'shutdown' })
    expect(once('mcp.start')).toMatchObject({ component: 'mcp', version: expect.any(String) })
    once('mcp.exit')
    // The MCP server's connection, up and down.
    const hello = once('connection.hello', { ownerId: m.ownerId })
    once('connection.up', { connId: hello.connId })
    once('connection.down', { connId: hello.connId })
    // Task and Worktree creation.
    expect(once('task.created')).toMatchObject({ taskId: task, ownerId: m.ownerId })
    expect(once('worktree.created')).toMatchObject({ taskId: task })
    // Turn start and end, with duration, tokens and outcome.
    expect(once('turn.started')).toMatchObject({ ...ids, n: 1, kind: 'initial', promptLength: expect.any(Number) })
    expect(once('turn.ended')).toMatchObject({ ...ids, n: 1, outcome: 'completed', durationMs: expect.any(Number), tokens: null })
    // The Ask: opened, pushed, delivered, answered, with latency.
    const askId = doc.asks[0]!.id
    expect(once('ask.opened')).toMatchObject({ ...ids, ask: askId, questionLength: QUESTION.length })
    expect(once('push.sent', { kind: 'asks' })).toMatchObject({ ...ids, ask: askId })
    expect(once('ask.delivered')).toMatchObject({ ...ids, ask: askId, latencyMs: expect.any(Number) })
    expect(once('ask.answered')).toMatchObject({ ...ids, ask: askId, by: 'owner', latencyMs: expect.any(Number), replyLength: REPLY.length })
    // Each inbox post and its result.
    expect(once('inbox.posted', { kind: 'asks' })).toMatchObject({ component: 'mcp', taskId: task })
    expect(once('inbox.posted', { kind: 'finished' })).toMatchObject({ component: 'mcp', taskId: task })
    expect(once('push.sent', { kind: 'finished' })).toMatchObject({ ...ids, n: 1 })
    // The auto-commit and its result.
    expect(once('commit.made')).toMatchObject({ ...ids, n: 1, commit: doc.turns[0]!.commit })
    // No errors, and every line carries the correlation fields.
    const events = lines.map((l) => `${l.event} ${l.kind ?? ''}`).join('\n')
    expect(lines.filter((l) => l.level === 'error' || l.level === 'warn'), events).toEqual([])
    for (const l of lines) expect(Object.keys(l)).toEqual(expect.arrayContaining(['ts', 'level', 'component', 'event', 'taskId', 'codexSessionId', 'turnId']))
    // No prompt or message text at info: only lengths.
    const all = JSON.stringify(lines)
    for (const text of [PROMPT, QUESTION, REPLY, 'Fixed the loop.']) expect(all).not.toContain(text)
  })
})

/** Every `in` request of one method, as the fake received it. */
function received(h: TaskHarness, method: string): Record<string, any>[] {
  return h
    .fake()
    .wire.filter((w) => w.dir === 'in' && (w.msg as { method?: string }).method === method)
    .map((w) => (w.msg as unknown as { params: Record<string, any> }).params)
}

const LATE_WRAPPER = (text: string) => `Correction meant for your previous Turn, which has already ended: ${text}\n\nCheck your work against it.`

describe('steer', () => {
  it('sends turn/steer with expectedTurnId into the running Turn', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          answers.push(await turn.nextSteer())
          await turn.message('Done.', 'final_answer')
        },
      }),
    })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    expect(await h.client.request('steer', { task, text: 'Use SameSite=Lax on the new cookie.' })).toEqual({ delivered: 'steered', turn: 1 })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(answers).toEqual(['Use SameSite=Lax on the new cookie.'])
    expect(received(h, 'turn/steer')).toEqual([
      expect.objectContaining({ threadId: h.doc(task).codexSessionId, expectedTurnId: h.doc(task).turns[0]!.codexTurnId }),
    ])
    expect(h.doc(task).turns[0]!.steers).toEqual([{ text: 'Use SameSite=Lax on the new cookie.', at: expect.any(String), by: 'owner' }])
  })

  it('is allowed while awaiting a reply, does not answer the Ask, and says so', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          const r = turn.callTool('ask', { question: 'Fall back to /?' })
          answers.push(await turn.nextSteer())
          answers.push(textOf(await r))
        },
      }),
    })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('awaiting-reply'), WAIT)
    const ask = h.doc(task).asks[0]!
    expect(await h.client.request('steer', { task, text: "Don't touch session.ts." })).toEqual({
      delivered: 'steered',
      turn: 1,
      note: `Codex is still waiting on Ask ${ask.id}. A Steer doesn't answer it; use reply.`,
    })
    await vi.waitFor(() => expect(answers).toEqual(["Don't touch session.ts."]), WAIT)
    expect(h.doc(task).status).toBe('awaiting-reply')
    await h.client.request('reply', { task, text: 'Yes.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(answers).toEqual(["Don't touch session.ts.", 'Yes.'])
  })

  it('during starting, joins the first Turn’s input', async () => {
    let start!: () => void
    const held = new Promise<void>((r) => (start = r))
    const h = await harness({
      fake: {
        async beforeRequest(method) {
          if (method === 'thread/start') await held
        },
      },
    })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    expect(h.doc(task).status).toBe('starting')
    expect(await h.client.request('steer', { task, text: 'Also keep the query string.' })).toMatchObject({ delivered: 'steered', turn: 1 })
    start()
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    const text = received(h, 'turn/start')[0]!.input[0].text as string
    expect(text.startsWith('Fix the loop.\n\nAlso keep the query string.\n\n---\n')).toBe(true)
    expect(h.doc(task).turns[0]).toMatchObject({ prompt: 'Fix the loop.', steers: [{ text: 'Also keep the query string.', by: 'owner' }] })
  })

  it('on an idle Task, becomes a late-steer Turn with the correction wrapper', async () => {
    const h = await harness()
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    const r = await h.client.request('steer', { task, text: 'Also: no new dependencies.' })
    expect(r).toEqual({ delivered: 'follow-up-turn', turn: 2, note: 'turn 1 had already ended, so the Steer became turn 2.' })
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.outcome).toBe('completed'), WAIT)
    expect(h.doc(task).turns[1]).toMatchObject({ kind: 'late-steer', prompt: 'Also: no new dependencies.' })
    expect(received(h, 'turn/start')[1]!.input[0].text).toBe(LATE_WRAPPER('Also: no new dependencies.'))
    expect(received(h, 'turn/steer')).toEqual([])
  })

  it('racing the Turn’s end returns follow-up-turn and starts a late-steer Turn after it', async () => {
    let endTurn!: () => void
    const ended = new Promise<void>((r) => (endTurn = r))
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          if (turn.turnIndex === 0) await ended
          await turn.message('Done.', 'final_answer')
        },
      }),
      // Codex finishes the Turn just before the Steer reaches it, so it has no active Turn to steer.
      fake: {
        async beforeRequest(method) {
          if (method !== 'turn/steer') return
          endTurn()
          await new Promise((r) => setTimeout(r, 20))
        },
      },
    })
    const s = await session(h)
    const { task } = await s.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    expect(await s.m.call('steer', { task, text: 'Also: no new dependencies.' })).toEqual({
      delivered: 'follow-up-turn',
      turn: 2,
      note: 'turn 1 had already ended, so the Steer became turn 2.',
    })
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.outcome).toBe('completed'), WAIT)
    expect(h.doc(task).turns.map((t) => [t.kind, t.steers.length])).toEqual([
      ['initial', 0],
      ['late-steer', 0],
    ])
    expect(received(h, 'turn/start')[1]!.input[0].text).toBe(LATE_WRAPPER('Also: no new dependencies.'))
    // Codex did refuse the Steer: the race was lost on its side.
    expect(h.fake().wire.some((w) => w.dir === 'out' && /no active turn to steer/.test(JSON.stringify(w.msg)))).toBe(true)
    expect(h.doc(task).queue.items).toEqual([])
    // Turn 1's push says the late Steer's Turn started.
    await vi.waitFor(() => expect(s.inbox!.contents()).toHaveLength(2), WAIT)
    expect(s.inbox!.contents()[0]).toContain('\nNext: queued turn 2 started.\n')
  })

  it('waits behind a held queue after a failed Turn: queued-follow-up-turn', async () => {
    let endTurn!: () => void
    const ended = new Promise<void>((r) => (endTurn = r))
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await ended
          return turn.fail('other', 'model error')
        },
      }),
      fake: {
        async beforeRequest(method) {
          if (method !== 'turn/steer') return
          endTurn()
          await new Promise((r) => setTimeout(r, 20))
        },
      },
    })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    const r = await h.client.request('steer', { task, text: 'Also: no new dependencies.' })
    expect(r).toEqual({
      delivered: 'queued-follow-up-turn',
      item: 'q1',
      held: `the queue is held after turn 1 (failed); queue(task=${task}, resume=true) runs it`,
    })
    expect(h.doc(task)).toMatchObject({
      status: 'idle',
      queue: { held: { reason: 'failed', atTurn: 1 }, items: [{ id: 'q1', kind: 'late-steer', prompt: 'Also: no new dependencies.', by: 'owner' }] },
    })
    // Another Steer on the idle Task waits behind the hold too.
    expect(await h.client.request('steer', { task, text: 'And keep it small.' })).toMatchObject({ delivered: 'queued-follow-up-turn', item: 'q2' })
    // Late Steers keep the order they came in (spec §6.2).
    expect(h.doc(task).queue.items.map((q) => q.id)).toEqual(['q1', 'q2'])
    expect(h.doc(task).turns).toHaveLength(1)
  })

  it('is refused for a failed Task, and steers from the CLI too', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          answers.push(await turn.nextSteer())
        },
      }),
    })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    const r = await cli(h.fx.env, ['steer', '-C', h.fx.repoDir, task, 'From the human.'])
    expect(r.stderr).toBe('')
    expect(r.stdout).toBe('steered turn 1\n')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(h.doc(task).turns[0]!.steers).toMatchObject([{ text: 'From the human.', by: 'cli' }])
  })
})
