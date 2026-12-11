// Ownership, `attach` and catch-up (spec §3.4, §6.6, §7.1, §7.3): only the owner acts on a Task,
// `attach` takes it over with the catch-up in its result and tells the previous owner `moved`, and
// an owner reconnecting with its ownerId gets one inbox post with only what it has not seen.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { socketInbox } from '../../src/mcp/inbox'
import { defineScript } from '../fake-app-server/fake'
import { cli } from '../helpers/cli'
import { type FakeInbox, inboxPath, startFakeInbox } from '../helpers/inbox'
import { type McpHarness, mcpHarness } from '../helpers/mcp'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const WAIT = { timeout: 15_000, interval: 10 }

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

const golden = (name: string) => readFileSync(new URL(`../golden/push/${name}`, import.meta.url), 'utf8').replace(/\n$/, '')

describe('ownership', () => {
  it('a second session gets not-owner on send, succeeds after attach, and the first session gets moved', async () => {
    const h = await harness()
    const a = await session(h)
    const b = await session(h)
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).delivery.turnsDelivered).toBe(1), WAIT)

    const refused = await b.m.callRaw('send', { task, prompt: 'Now add a test.' })
    expect(refused.isError).toBe(true)
    expect(refused.structuredContent).toEqual({
      error: 'not-owner',
      message: `Task ${task} belongs to another Planning session (attached).`,
      hint: `attach(task=${task}) takes it over first`,
    })

    const attached = await b.m.call('attach', { task })
    expect(attached).toMatchObject({
      task,
      status: 'idle',
      turn: 1,
      turnsWhileAway: [],
      previousOwner: 'another Planning session (still open; it has been told)',
    })
    expect(h.doc(task).ownerId).toBe(b.m.ownerId)
    await vi.waitFor(() => expect(a.inbox!.contents()).toHaveLength(2), WAIT)
    expect(a.inbox!.contents()[1]).toBe(golden('moved.txt').replaceAll('fix-login-redirect-k3f9', task))

    expect(await b.m.call('send', { task, prompt: 'Now add a test.' })).toEqual({ started: true, turn: 2 })
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.outcome).toBe('completed'), WAIT)
    expect(h.doc(task).turns[1]).toMatchObject({ kind: 'follow-up', prompt: 'Now add a test.' })
    // Turn 2's finished push goes to the new owner only.
    await vi.waitFor(() => expect(b.inbox!.contents()).toHaveLength(1), WAIT)
    expect(b.inbox!.contents()[0]).toMatch(new RegExp(`^\\[ccscx\\] Task ${task} "Fix login redirect" finished: turn 2 completed`))
    expect(a.inbox!.contents()).toHaveLength(2)

    const refusedA = await a.m.callRaw('send', { task, prompt: 'x' })
    expect(refusedA.structuredContent).toMatchObject({ error: 'not-owner', message: `Task ${task} belongs to another Planning session (attached).` })
  })

  it('lists the Turns that ended while nobody was Attached in turnsWhileAway, with outcome and one-line summary', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await turn.waitFor('go')
          writeFileSync(join(turn.cwd, 'redirect.ts'), 'fixed\n')
          await turn.message('Fixed the redirect loop. The details: the cookie was stale.', 'final_answer')
        },
      }),
    })
    const a = await session(h)
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('running'), WAIT)
    await a.m.close() // session A ends: nobody is Attached
    await vi.waitFor(() => expect(h.sup.connections().some((c) => c.ownerId === a.m.ownerId)).toBe(false), WAIT)
    h.fake().release('go')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(h.doc(task).delivery.turnsDelivered).toBe(0) // parked: nothing was pushed

    const b = await session(h, { inbox: false })
    const sessionId = h.doc(task).codexSessionId!
    const r = await b.m.call('attach', { task: sessionId })
    const sha = h.doc(task).turns[0]!.commit!.slice(0, 7)
    expect(r).toEqual({
      task,
      title: 'Fix login redirect',
      status: 'idle',
      turn: 1,
      openAsks: [],
      turnsWhileAway: [`turn 1 completed · commit ${sha} · Fixed the redirect loop`],
      notifies: { new: 0 },
      queue: { held: null, items: [] },
      previousOwner: 'another Planning session (gone)',
      push: 'off: this session has no inbox socket. Call wait() to receive Asks, Notifies and Turn-ended events.',
    })
    // The result was the delivery: the watermark moved, and there is no inbox copy or wait() event.
    expect(h.doc(task).delivery.turnsDelivered).toBe(1)
    expect(await b.m.call('wait', { timeout: 0 })).toEqual({ events: [], note: 'Nothing pending after 0 s.' })

    // Attaching again: nothing new, and it says so.
    expect(await b.m.call('attach', { task })).toMatchObject({ turnsWhileAway: [], note: 'already yours' })
  })

  it('attaches a Task launched from the CLI, which nobody owned', async () => {
    const h = await harness()
    const launched = await cli(h.fx.env, ['launch', '--json', '-C', h.fx.repoDir, '--title', 'Tidy the docs', 'Tidy them.'])
    const task = launched.json().task as string
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    const b = await session(h)
    const r = await b.m.call<Record<string, unknown>>('attach', { task })
    expect(r).toMatchObject({ task, turnsWhileAway: ['turn 1 completed · no commit · Done'] })
    expect(r).not.toHaveProperty('previousOwner')
    expect(h.doc(task).ownerId).toBe(b.m.ownerId)
  })

  it('refuses unknown Tasks and sessions with the status hint', async () => {
    const h = await harness()
    const b = await session(h)
    expect((await b.m.callRaw('attach', { task: '019a7c2e-0000-7000-8000-000000000000' })).structuredContent).toEqual({
      error: 'unknown-task',
      message: 'no Task or Codex session "019a7c2e-0000-7000-8000-000000000000" in this repo',
      hint: 'status() lists every Task',
    })
  })
})

describe('reconnecting with the same ownerId', () => {
  const gated = (note?: string) =>
    defineScript({
      async onTurn(turn) {
        await turn.waitFor('go')
        if (note) await turn.callTool('notify', { message: note })
        writeFileSync(join(turn.cwd, 'redirect.ts'), 'fixed\n')
        await turn.message('Fixed the redirect loop. The details: the cookie was stale.', 'final_answer')
      },
    })

  /** Session A launches; its MCP server goes away; the Turn ends with nobody Attached. */
  async function parkedTurn(h: TaskHarness) {
    const a = await session(h, { inbox: false })
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('running'), WAIT)
    await a.m.close()
    await vi.waitFor(() => expect(h.sup.connections().some((c) => c.ownerId === a.m.ownerId)).toBe(false), WAIT)
    h.fake().release('go')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    return { task, ownerId: a.m.ownerId }
  }

  const expectedCatchUp = (h: TaskHarness, task: string) =>
    golden('catch-up.txt')
      .replaceAll('fix-login-redirect-k3f9', task)
      .replaceAll('9e3779b', h.doc(task).turns[0]!.commit!.slice(0, 7))

  it('keeps a trimmed Turn pending until its held Notes are delivered exactly once', async () => {
    const h = await harness({ script: defineScript({ async onTurn(turn) {
      if (!turn.turnIndex) await turn.waitFor('go')
      for (let index = 0; index < 5; index++) await turn.callTool('notify', { message: `note-${turn.turnIndex}-${index}:` + 'x'.repeat(1800) })
    } }) })
    const { task, ownerId } = await parkedTurn(h)
    expect((await cli(h.fx.env, ['send', '-C', h.fx.repoDir, task, 'Continue'])).code).toBe(0)
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    const reconnect = async () => {
      const back = await session(h, { ownerId })
      await back.m.call('status')
      return back
    }
    const first = await reconnect()
    await vi.waitFor(() => expect(first.inbox!.contents()[0]).toContain('note-1-4:'), WAIT)
    expect(first.inbox!.contents()[0]).not.toContain('note-0-')
    await vi.waitFor(() => expect(h.doc(task).delivery.turnsDeliveredAhead).toEqual([2]), WAIT)
    await first.m.close()
    const second = await reconnect()
    await vi.waitFor(() => expect(second.inbox!.contents()[0]).toContain('note-0-4:'), WAIT)
    expect(second.inbox!.contents()[0]).not.toContain('note-1-')
    await vi.waitFor(() => expect(h.doc(task).delivery.turnsDelivered).toBe(2), WAIT)
    await second.m.close()
    expect((await reconnect()).inbox!.contents()).toEqual([])
  })

  it('after a Supervisor restart, posts one catch-up with the undelivered Turn, and acks it', async () => {
    const h = await harness({ script: gated() })
    const { task, ownerId } = await parkedTurn(h)
    await h.restart()

    const back = await session(h, { ownerId })
    // The first tool call connects; the catch-up follows the hello without being asked for.
    expect((await back.m.call<{ tasks: string[] }>('status')).tasks).toEqual([`${task} · idle · turn 1 · owner: you`])
    await vi.waitFor(() => expect(back.inbox!.contents()).toEqual([expectedCatchUp(h, task)]), WAIT)
    await vi.waitFor(() => expect(h.doc(task).delivery.turnsDelivered).toBe(1), WAIT)
    expect(h.doc(task).ownerId).toBe(ownerId)
  })

  it('says the queue is held in the catch-up when the missed Turn left a hold with nothing queued', async () => {
    const h = await harness({ script: gated() })
    const a = await session(h, { inbox: false })
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await a.m.close()
    await vi.waitFor(() => expect(h.sup.connections().some((c) => c.ownerId === a.m.ownerId)).toBe(false), WAIT)
    expect((await cli(h.fx.env, ['interrupt', '-C', h.fx.repoDir, task])).code).toBe(0)
    expect(h.doc(task).queue).toEqual({ held: { reason: 'interrupted', atTurn: 1 }, items: [] })

    const back = await session(h, { ownerId: a.m.ownerId })
    await back.m.call('status')
    await vi.waitFor(() => expect(back.inbox!.contents()).toHaveLength(1), WAIT)
    expect(back.inbox!.contents()[0]!.split('\n').slice(-2)).toEqual([
      'Queue held after turn 1 (interrupted): new sends wait until you resume it.',
      `→ status(task=${task}) for the details`,
    ])
  })

  it('after a Supervisor restart with everything delivered, posts nothing', async () => {
    const h = await harness()
    const a = await session(h)
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).delivery.turnsDelivered).toBe(1), WAIT)
    expect(a.inbox!.contents()).toHaveLength(1)

    await h.restart()
    // The same MCP server reconnects on its next call and keeps its Task without attach.
    expect((await a.m.call<{ tasks: string[] }>('status')).tasks).toEqual([`${task} · idle · turn 1 · owner: you`])
    expect(h.sup.connections().some((c) => c.ownerId === a.m.ownerId)).toBe(true)
    await new Promise((r) => setTimeout(r, 100))
    expect(a.inbox!.contents()).toHaveLength(1)
  })

  it('leaves out what this MCP server still holds for wait(), so nothing arrives twice', async () => {
    const h = await harness()
    const a = await session(h, { inbox: false })
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    await new Promise((r) => setTimeout(r, 50)) // the finished push sits in the wait buffer, unacked
    expect(h.doc(task).delivery.turnsDelivered).toBe(0)

    await h.restart()
    await a.m.call('status')
    await new Promise((r) => setTimeout(r, 100))
    const w = await a.m.call<{ events: string[] }>('wait', { timeout: 0 })
    expect(w.events).toHaveLength(1)
    expect(w.events[0]).toMatch(/ finished: turn 1 completed/)
    await vi.waitFor(() => expect(h.doc(task).delivery.turnsDelivered).toBe(1), WAIT)
  })

  it('a held Note is delivered exactly once with its Turn across reconnects', async () => {
    const h = await harness({ script: gated('checked the redirect') })
    const { task, ownerId } = await parkedTurn(h)
    const back = await session(h, { ownerId })
    await back.m.call('status')
    await vi.waitFor(() => expect(back.inbox!.contents()).toEqual([expectedCatchUp(h, task).replace("Task is idle.", "Notes during the turn:\n- checked the redirect\nTask is idle.")]), WAIT)
    await vi.waitFor(() => expect(h.doc(task).delivery.turnsDelivered).toBe(1), WAIT)

    // Once acked, the next reconnect is silent.
    await back.m.close()
    const again = await session(h, { ownerId })
    await again.m.call('status')
    const stranger = await session(h)
    await stranger.m.call('status')
    await new Promise((r) => setTimeout(r, 100))
    expect(again.inbox!.contents()).toEqual([])
    expect(stranger.inbox!.contents()).toEqual([])
  })
})

describe('argumentless status()', () => {
  it('reads you / another Planning session (attached|gone) / nobody for the caller', async () => {
    const h = await harness()
    const a = await session(h)
    const b = await session(h)
    const mine = (await a.m.call<{ task: string }>('launch', { title: 'Mine', prompt: 'x' })).task
    const theirs = (await b.m.call<{ task: string }>('launch', { title: 'Theirs', prompt: 'x' })).task
    const nobodys = (await cli(h.fx.env, ['launch', '--json', '-C', h.fx.repoDir, '--title', 'Nobodys', 'x'])).json().task as string
    for (const t of [mine, theirs, nobodys]) await vi.waitFor(() => expect(h.doc(t).status).toBe('idle'), WAIT)

    const line = (rows: string[], id: string) => rows.find((r) => r.startsWith(id))
    const first = await a.m.callRaw('status')
    const rows = first.structuredContent.tasks as string[]
    expect(line(rows, mine)).toBe(`${mine} · idle · turn 1 · owner: you`)
    expect(line(rows, theirs)).toBe(`${theirs} · idle · turn 1 · owner: another Planning session (attached)`)
    expect(line(rows, nobodys)).toBe(`${nobodys} · idle · turn 1 · owner: nobody`)
    expect(first.structuredContent.owners).toEqual(expect.arrayContaining([
      { task: mine, owner: 'you' }, { task: theirs, owner: 'attached' }, { task: nobodys, owner: 'nobody' },
    ]))
    expect(first.structuredContent.owners).toHaveLength(3)
    const { owners, ...textResult } = first.structuredContent
    expect(first.content).toEqual([{ type: 'text', text: JSON.stringify(textResult, null, 2) }])

    await b.m.close()
    await vi.waitFor(() => expect(h.sup.connections().some((c) => c.ownerId === b.m.ownerId)).toBe(false), WAIT)
    const after = await a.m.call<{ tasks: string[]; owners: typeof owners }>('status')
    expect(line(after.tasks, theirs)).toBe(`${theirs} · idle · turn 1 · owner: another Planning session (gone)`)
    expect(after.owners).toEqual(expect.arrayContaining([{ task: theirs, owner: 'gone' }]))

    // The human CLI owns nothing: attached / gone / nobody.
    const list = (await cli(h.fx.env, ['list', '-C', h.fx.repoDir])).stdout
    expect(list).toContain(`${mine} · idle · turn 1 · owner: attached · ccscx/${mine} · age `)
    expect(list).toContain(`${theirs} · idle · turn 1 · owner: gone · ccscx/${theirs} · age `)

    expect((await cli(h.fx.env, ['cleanup', '-C', h.fx.repoDir, nobodys, '--yes'])).code).toBe(0)
    expect(await a.m.call('cleanup', { task: mine })).toMatchObject({ cleanedUp: true })
    expect((await cli(h.fx.env, ['cleanup', '-C', h.fx.repoDir, theirs, '--yes'])).code).toBe(0)
    const cleaned = await a.m.callRaw('status')
    expect(cleaned.structuredContent.owners).toEqual([{ task: mine, owner: 'you' }])
    expect(cleaned.content[0]?.text).toContain(`${mine} · cleaned-up · turn 1 · owner: you`)
    expect(cleaned.content[0]?.text).toContain(`${theirs} · cleaned-up · turn 1 · owner: another Planning session (gone)`)
    expect(cleaned.content[0]?.text).toContain(`${nobodys} · cleaned-up · turn 1 · owner: nobody`)
  })

  it('leaves the unread Notify counter and pending delivery alone', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          if (turn.turnIndex === 0) return
          await turn.callTool('notify', { message: 'Check the redirect.', needsPlanner: true })
          await turn.callTool('ask', { question: 'Which fallback should I use?' })
        },
      }),
    })
    const a = await session(h, { inbox: false })
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'x' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    await a.m.call('send', { task, prompt: 'Check the fallback.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('awaiting-reply'), WAIT)
    const before = h.doc(task)
    expect(before.progress?.notifiesSinceCheck).toBe(1)
    expect(before.delivery).toMatchObject({ turnsDelivered: 0, notifiesDelivered: 0 })
    expect(before.asks).toEqual([expect.objectContaining({ delivered: false })])

    expect(await a.m.call('status')).toMatchObject({ owners: [{ task, owner: 'you' }] })
    expect(await a.m.call('status', { task })).toMatchObject({ notifiesSinceLastCheck: 1 })
    expect(h.doc(task).delivery).toEqual(before.delivery)
    expect(h.doc(task).asks).toEqual(before.asks)
  })
})

describe('the human CLI', () => {
  it('sends to a Task without owning it', async () => {
    const h = await harness()
    const a = await session(h)
    const { task } = await a.m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).delivery.turnsDelivered).toBe(1), WAIT)
    const r = await cli(h.fx.env, ['send', '--json', '-C', h.fx.repoDir, task, 'Now add a test.'])
    expect(r.code).toBe(0)
    expect(r.json()).toEqual({ started: true, turn: 2 })
    expect(h.doc(task).ownerId).toBe(a.m.ownerId)
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.outcome).toBe('completed'), WAIT)
  })
})

