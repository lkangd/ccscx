// The MCP server end to end (spec §6.5, §6.6, §7.1, §7.3): a Task launched through the `launch`
// tool runs one Turn on the fake app-server, and its `finished` push reaches a fake inbox socket
// with the golden text, or the `wait` buffer when there is no socket. Only the ack moves the watermark.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { socketInbox } from '../../src/mcp/inbox'
import { defineScript } from '../fake-app-server/fake'
import { git } from '../helpers/git'
import { type FakeInbox, inboxPath, startFakeInbox } from '../helpers/inbox'
import { type McpHarness, mcpHarness } from '../helpers/mcp'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join('\n') + '\n'
const SUMMARY =
  'Fixed the redirect loop: /login now clears a stale returnTo cookie before redirecting. Added a regression test; the auth suite passes.'

/** The 09 prototype's happy path: +31 −4 in redirect.ts, a new 18-line test file, then the summary. */
const prototypeTurn = defineScript({
  async onTurn(turn) {
    writeFileSync(join(turn.cwd, 'src/auth/redirect.ts'), lines(31, 'new'))
    writeFileSync(join(turn.cwd, 'src/auth/redirect.test.ts'), lines(18, 'test'))
    await turn.message(SUMMARY, 'final_answer')
  },
})

async function setup(opts: { inbox?: 'listening' | 'held' | 'absent' | 'none' } = {}) {
  const h: TaskHarness = await taskHarness({ script: prototypeTurn })
  cleanups.push(() => h.close())
  mkdirSync(join(h.fx.repoDir, 'src/auth'), { recursive: true })
  writeFileSync(join(h.fx.repoDir, 'src/auth/redirect.ts'), lines(4, 'old'))
  git(h.fx.repoDir, 'add', '.')
  git(h.fx.repoDir, 'commit', '-q', '-m', 'add redirect')
  let fakeInbox: FakeInbox | null = null
  let path: string | null = null
  if (opts.inbox && opts.inbox !== 'none') {
    path = inboxPath()
    if (opts.inbox !== 'absent') {
      fakeInbox = await startFakeInbox(path, { hold: opts.inbox === 'held' })
      cleanups.push(() => fakeInbox!.close())
    }
  }
  const m: McpHarness = await mcpHarness(h, { inbox: path ? socketInbox(path, 'tok-1', h.clock) : null })
  cleanups.push(() => m.close())
  return { h, m, path, fakeInbox }
}

/** The golden text, with the prototype's id and shas swapped for this run's. */
function expectedFinished(h: TaskHarness, id: string): string {
  const doc = h.doc(id)
  return readFileSync(new URL('../golden/push/finished-idle.txt', import.meta.url), 'utf8')
    .replace(/\n$/, '')
    .replaceAll('fix-login-redirect-k3f9', id)
    .replaceAll('9e3779b', doc.turns[0]!.commit!.slice(0, 7))
    .replaceAll('9f8e7d6', doc.worktree.baseCommit.slice(0, 7))
}

describe('the MCP server', () => {
  it('lists the tools from the command table', async () => {
    const { m } = await setup()
    const { tools } = await m.rpc<{ tools: { name: string; inputSchema: { required?: string[]; properties: object } }[] }>('tools/list')
    expect(tools.map((t) => t.name)).toEqual(['launch', 'status', 'send', 'steer', 'reply', 'interrupt', 'queue', 'cleanup', 'wait', 'attach'])
    const launch = tools.find((t) => t.name === 'launch')!
    expect(launch.inputSchema.required).toEqual(['title', 'prompt'])
    expect(Object.keys(launch.inputSchema.properties)).toEqual(['title', 'prompt', 'base', 'cwd', 'network', 'model', 'reasoning'])
  })

  it('posts the finished push to the inbox with the golden text, and the watermark moves only on the ack', async () => {
    const { h, m, fakeInbox } = await setup({ inbox: 'held' })
    const r = await m.call<{ task: string; push?: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    expect(r.task).toMatch(/^fix-login-redirect-[a-z0-9]{4}$/)
    expect(r.push).toBeUndefined()
    expect(h.doc(r.task).ownerId).toBe(m.ownerId)

    await vi.waitFor(() => expect(fakeInbox!.posts).toHaveLength(1), { timeout: 15_000, interval: 10 })
    expect(fakeInbox!.posts[0]).toEqual({ auth: 'tok-1', content: expectedFinished(h, r.task) })
    // The post has not been handed over yet (the socket is held open), so nothing is acked.
    expect(h.doc(r.task).delivery.turnsDelivered).toBe(0)

    fakeInbox!.release()
    await vi.waitFor(() => expect(h.doc(r.task).delivery.turnsDelivered).toBe(1), { timeout: 15_000, interval: 10 })
  })

  it('with no inbox socket, says push is off on the first result only, and wait() hands the event over', async () => {
    const { h, m } = await setup({ inbox: 'none' })
    const r = await m.call<{ task: string; push?: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    expect(r.push).toBe('off: this session has no inbox socket. Call wait() to receive Asks, Notifies and Turn-ended events.')

    const w = await m.call<{ events: string[]; push?: string }>('wait', { timeout: 60 })
    expect(w.push).toBeUndefined()
    expect(w.events).toEqual([expectedFinished(h, r.task)])
    await vi.waitFor(() => expect(h.doc(r.task).delivery.turnsDelivered).toBe(1), { timeout: 15_000, interval: 10 })

    expect(await m.call('wait', { timeout: 0 })).toEqual({ events: [], note: 'Nothing pending after 0 s.' })
  })

  it('leaves the watermark alone while the event sits in the wait buffer', async () => {
    const { h, m } = await setup({ inbox: 'none' })
    const r = await m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('idle'), { timeout: 15_000, interval: 10 })
    await new Promise((res) => setTimeout(res, 50))
    expect(h.doc(r.task).delivery.turnsDelivered).toBe(0)
    expect((await m.call<{ events: string[] }>('wait', { tasks: ['someone-else-0000'], timeout: 0 })).events).toEqual([])
    expect((await m.call<{ events: string[] }>('wait', { tasks: [r.task], timeout: 0 })).events).toHaveLength(1)
  })

  it('retries a failed post, and delivers once the inbox answers', async () => {
    const { h, m, path } = await setup({ inbox: 'absent' })
    const r = await m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('idle'), { timeout: 15_000, interval: 10 })
    await new Promise((res) => setTimeout(res, 50)) // the first attempt fails: nothing listens
    const inbox = await startFakeInbox(path!)
    cleanups.push(() => inbox.close())
    await h.clock.advanceAsync(2_000)
    await vi.waitFor(() => expect(inbox.contents()).toEqual([expectedFinished(h, r.task)]), { timeout: 15_000, interval: 10 })
    await vi.waitFor(() => expect(h.doc(r.task).delivery.turnsDelivered).toBe(1), { timeout: 15_000, interval: 10 })
  })

  it('after 3 failed attempts over ~10 s, buffers the event for wait() and says push is off', async () => {
    const { h, m } = await setup({ inbox: 'absent' })
    const r = await m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('idle'), { timeout: 15_000, interval: 10 })
    await new Promise((res) => setTimeout(res, 50))
    await h.clock.advanceAsync(2_000)
    await new Promise((res) => setTimeout(res, 50))
    await h.clock.advanceAsync(8_000)
    const w = await m.call<{ events: string[]; push?: string }>('wait', { timeout: 60 })
    expect(w.events).toEqual([expectedFinished(h, r.task)])
    expect(w.push).toMatch(/^off: the inbox socket refused/)
    await vi.waitFor(() => expect(h.doc(r.task).delivery.turnsDelivered).toBe(1), { timeout: 15_000, interval: 10 })
  })

  it('warns at launch when the session has no inbox socket, or it is gone (spec §7.2 check 6)', async () => {
    for (const inbox of ['none', 'absent'] as const) {
      const { m } = await setup({ inbox })
      const r = await m.call<{ warnings?: string[] }>('launch', { title: 'Fix login', prompt: 'Fix it.' })
      expect(r.warnings).toEqual([expect.stringMatching(/no inbox socket/)])
    }
    const { m } = await setup({ inbox: 'listening' })
    const r = await m.call<{ warnings?: string[] }>('launch', { title: 'Fix login', prompt: 'Fix it.' })
    expect(r.warnings).toBeUndefined()
  })

  it('renders errors as {error, message, hint} with the hint in tool form', async () => {
    const { m } = await setup({ inbox: 'listening' })
    const r = await m.callRaw('status', { task: 'nope-0000' })
    expect(r.isError).toBe(true)
    expect(r.structuredContent).toEqual({ error: 'unknown-task', message: 'no Task "nope-0000" in this repo', hint: 'status() lists every Task' })
    expect(JSON.parse(r.content[0]!.text)).toEqual(r.structuredContent)
    expect((await m.callRaw('launch', { title: 'x' })).structuredContent).toEqual({ error: 'bad-params', message: "launch needs 'prompt'" })
  })
})
