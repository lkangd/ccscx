// Queued Turns, `send`, `queue` and `interrupt` (spec §3.1, §3.2, §5.4, §6.2, §7.1): a follow-up
// sent while a Turn is active is queued, the queue moves on only after `completed`, any other
// outcome holds it until `queue(resume)`, and `interrupt` waits for the Turn to stop and returns
// its `finished` body.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { socketInbox } from '../../src/mcp/inbox'
import { defineScript } from '../fake-app-server/fake'
import { cli } from '../helpers/cli'
import { git } from '../helpers/git'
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
async function session(h: TaskHarness, opts: { ownerId?: string } = {}): Promise<{ m: McpHarness; inbox: FakeInbox }> {
  const path = inboxPath()
  const inbox = await startFakeInbox(path)
  cleanups.push(() => inbox.close())
  const m = await mcpHarness(h, { inbox: socketInbox(path, null, h.clock), ownerId: opts.ownerId })
  cleanups.push(() => m.close())
  return { m, inbox }
}

/** Each Turn writes `turn-<i>.txt`, waits for gate `go<i>` (0-based), then answers `Did turn <i+1>.` */
const gated = defineScript({
  async onTurn(turn) {
    writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), turn.text)
    await turn.waitFor(`go${turn.turnIndex}`)
    await turn.message(`Did turn ${turn.turnIndex + 1}.`, 'final_answer')
  },
})

/** The `in` requests of one method, as the fake received them. */
function received(h: TaskHarness, method: string): Record<string, any>[] {
  return h
    .fake()
    .wire.filter((w) => w.dir === 'in' && (w.msg as { method?: string }).method === method)
    .map((w) => (w.msg as unknown as { params: Record<string, any> }).params)
}

const subjects = (h: TaskHarness, branch: string) => git(h.fx.repoDir, 'log', '--format=%s', branch).trim().split('\n')

/** Launches from the session and waits for turn 1 to be acknowledged by Codex. */
async function launched(h: TaskHarness, m: McpHarness): Promise<{ task: string; branch: string }> {
  const r = (await m.call('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })) as { task: string; branch: string }
  await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
  return r
}

describe('send', () => {
  it('queues two follow-ups behind a running Turn; they run in order, each with its own commit and push', async () => {
    const h = await harness({ script: gated })
    const s = await session(h)
    const { task, branch } = await launched(h, s.m)

    expect(await s.m.call('send', { task, prompt: 'Then document it.' })).toEqual({
      queued: true,
      item: 'q1',
      position: 1,
      startsAfter: 'turn 1 completes',
    })
    expect(await s.m.call('send', { task, prompt: 'Then bump the version.' })).toEqual({
      queued: true,
      item: 'q2',
      position: 2,
      startsAfter: 'turn 2 completes',
    })
    // Persisted before the result came back.
    expect(h.doc(task).queue.items).toMatchObject([
      { id: 'q1', kind: 'follow-up', prompt: 'Then document it.', by: 'owner' },
      { id: 'q2', kind: 'follow-up', prompt: 'Then bump the version.', by: 'owner' },
    ])

    h.fake().release('go0')
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.codexTurnId).toBeTruthy(), WAIT)
    expect(h.doc(task)).toMatchObject({ status: 'running', queue: { held: null, items: [{ id: 'q2' }] } })
    h.fake().release('go1')
    await vi.waitFor(() => expect(h.doc(task).turns[2]?.codexTurnId).toBeTruthy(), WAIT)
    h.fake().release('go2')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)

    const doc = h.doc(task)
    expect(doc.turns.map((t) => [t.n, t.kind, t.prompt, t.outcome])).toEqual([
      [1, 'initial', 'Fix the loop.', 'completed'],
      [2, 'follow-up', 'Then document it.', 'completed'],
      [3, 'follow-up', 'Then bump the version.', 'completed'],
    ])
    expect(doc.queue).toEqual({ held: null, items: [] })
    expect(received(h, 'turn/start').map((p) => p.input[0].text.split('\n')[0])).toEqual(['Fix the loop.', 'Then document it.', 'Then bump the version.'])
    expect(subjects(h, branch).slice(0, 3)).toEqual(['Did turn 3', 'Did turn 2', 'Did turn 1'])
    expect(new Set(doc.turns.map((t) => t.commit)).size).toBe(3)

    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(3), WAIT)
    const [p1, p2, p3] = s.inbox.contents()
    expect(p1).toContain('turn 1 completed · commit ')
    expect(p1).toContain('\nNext: queued turn 2 started (1 more queued).\n')
    expect(p1!.split('\n').at(-1)).toBe(`→ status(task=${task}) to watch · steer(task=${task}, text=…) to adjust`)
    expect(p2).toContain('\nNext: queued turn 3 started.\n')
    expect(p3).toContain('turn 3 completed · commit ')
    expect(p3).toContain('\nTask is idle.\n')
  })
})

describe('interrupt', () => {
  it('returns held Notes in turnEnded without a separate push', async () => {
    const h = await harness({ script: defineScript({ async onTurn(turn) {
      await turn.callTool('notify', { message: 'verified migration' })
      await turn.waitFor('end')
    } }) })
    const s = await session(h)
    const { task } = await launched(h, s.m)
    await vi.waitFor(() => expect(h.doc(task).notifies.total).toBe(1), WAIT)
    expect(await s.m.call('interrupt', { task })).toMatchObject({ turnEnded: expect.stringContaining('Notes during the turn:\n- verified migration') })
    expect(s.inbox.contents()).toEqual([])
  })

  it("returns the owner's interrupted Turn in its result with no push, and holds the queue until queue(resume)", async () => {
    const h = await harness({ script: gated })
    const s = await session(h)
    const { task } = await launched(h, s.m)
    await s.m.call('send', { task, prompt: 'Then document it.' })
    await s.m.call('send', { task, prompt: 'Then bump the version.' })

    const r = (await s.m.call('interrupt', { task })) as Record<string, any>
    expect(r).toEqual({
      interrupted: true,
      turnEnded: expect.any(String),
      queue: { held: 'after turn 1 (interrupted)', items: ['q1 follow-up: "Then document it."', 'q2 follow-up: "Then bump the version."'] },
    })
    const lines = (r.turnEnded as string).split('\n')
    expect(lines[0]).toMatch(/^turn 1 interrupted \(requested\) · commit [0-9a-f]{7} on ccscx\//)
    expect(lines.at(-1)).toBe('Queue held: 2 queued turn(s) wait for you.')
    expect(h.doc(task)).toMatchObject({
      status: 'idle',
      delivery: { turnsDelivered: 1 },
      queue: { held: { reason: 'interrupted', atTurn: 1 } },
    })
    expect(h.doc(task).turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'requested', interruptedBy: 'owner' })

    // Held: a send waits behind it too.
    expect(await s.m.call('send', { task, prompt: 'And add a test.' })).toEqual({
      queued: true,
      item: 'q3',
      position: 3,
      held: `the queue is held after turn 1 (interrupted); queue(task=${task}, resume=true) runs it`,
    })
    await new Promise((res) => setTimeout(res, 50))
    expect(h.doc(task).turns).toHaveLength(1)

    expect(await s.m.call('queue', { task, drop: 'q2' })).toEqual({
      dropped: ['q2'],
      queue: { held: 'after turn 1 (interrupted)', items: ['q1 follow-up: "Then document it."', 'q3 follow-up: "And add a test."'] },
    })
    expect(await s.m.call('queue', { task, resume: true })).toEqual({
      started: 'turn 2',
      queue: { held: null, items: ['q3 follow-up: "And add a test."'] },
    })
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.codexTurnId).toBeTruthy(), WAIT)
    expect(h.doc(task).turns[1]).toMatchObject({ kind: 'follow-up', prompt: 'Then document it.' })
    h.fake().release('go1')
    h.fake().release('go2')
    await vi.waitFor(() => expect(h.doc(task).turns[2]?.outcome).toBe('completed'), WAIT)
    // Turns 2 and 3 were pushed; the interrupted turn 1 never was.
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(2), WAIT)
    expect(s.inbox.contents().map((c) => c.split('\n')[0]!.replace(/ · .*/, ''))).toEqual([
      `[ccscx] Task ${task} "Fix login redirect" finished: turn 2 completed`,
      `[ccscx] Task ${task} "Fix login redirect" finished: turn 3 completed`,
    ])
  })

  it('kills an app-server that ignores turn/interrupt after 30 s; every Turn on it ends lost', async () => {
    const h = await harness({
      script: defineScript({
        ignoreInterrupt: true,
        async onTurn(turn) {
          if (turn.text.startsWith('Quick.')) return
          writeFileSync(join(turn.cwd, 'wip.txt'), 'half done')
          await turn.waitFor(`never-${turn.threadId}`)
        },
      }),
    })
    const a = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    const b = await h.launch({ title: 'Other task', prompt: 'Something else.' })
    await vi.waitFor(() => expect(h.doc(a.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await vi.waitFor(() => expect(h.doc(b.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await h.client.request('send', { task: a.task, prompt: 'Then document it.' })

    const pending = h.client.request<Record<string, any>>('interrupt', { task: a.task })
    await vi.waitFor(() => expect(received(h, 'turn/interrupt')).toHaveLength(1), WAIT)
    // Codex answered but the Turn goes on: nothing ends before the deadline.
    await h.clock.advanceAsync(29_000)
    expect(h.doc(a.task).status).toBe('running')
    await h.clock.advanceAsync(1_000)
    const r = await pending
    expect(r.note).toBe('Codex did not stop within 30 s, so ccscx killed its app-server; the 2 Turns on it ended interrupted (lost).')
    expect(r.turnEnded.split('\n')[0]).toMatch(/^turn 1 interrupted \(lost\) · commit [0-9a-f]{7} on /)
    expect(r.queue).toEqual({ held: 'after turn 1 (interrupted)', items: ['q1 follow-up: "Then document it."'] })
    expect(h.fake().status().connections).toBe(0)

    await vi.waitFor(() => expect(h.doc(b.task).status).toBe('idle'), WAIT)
    for (const id of [a.task, b.task]) expect(h.doc(id).turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost' })
    expect(h.doc(a.task).status).toBe('idle')

    // The next Turn starts a fresh app-server.
    expect(h.launches()).toBe(1)
    const c = await h.launch({ title: 'Third', prompt: 'Quick.' })
    await vi.waitFor(() => expect(h.doc(c.task).turns[0]?.outcome).toBe('completed'), WAIT)
    expect(h.launches()).toBe(2)
  })

  it('closes open Asks; a late reply finds none open', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await turn.callTool('ask', { question: 'Which port?' })
        },
      }),
    })
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })) as { task: string }
    await vi.waitFor(() => expect(h.doc(task).status).toBe('awaiting-reply'), WAIT)
    expect(await s.m.call('interrupt', { task })).toMatchObject({ interrupted: true })
    expect(h.doc(task).asks[0]!.state).toBe('closed')
    expect(await s.m.call('reply', { task, text: '8080' })).toMatchObject({ error: 'no-open-ask' })
  })

  it('refuses a Task with no active Turn: no-active-turn', async () => {
    const h = await harness()
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })) as { task: string }
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(await s.m.call('interrupt', { task })).toEqual({ error: 'no-active-turn', message: `Task ${task} has no active Turn (status: idle)` })
  })
})

describe('the CLI twins', () => {
  it('interrupt asks for --yes while the owner is Attached, then the owner gets interrupted (requested by human)', async () => {
    const h = await harness({ script: gated })
    const s = await session(h)
    const { task } = await launched(h, s.m)

    const refused = await cli(h.fx.env, ['interrupt', '-C', h.fx.repoDir, task])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toBe(
      `ccscx: needs-confirmation: Task ${task} belongs to a Planning session that is attached; interrupting it from here needs --yes\n→ ccscx interrupt ${task} --yes\n`,
    )
    expect(h.doc(task).status).toBe('running')

    const r = await cli(h.fx.env, ['interrupt', '-C', h.fx.repoDir, task, '--yes'])
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(
      new RegExp(
        `^turn 1 interrupted \\(requested by human\\) · commit [0-9a-f]{7} on ccscx/.*\\nSummary: \\(no final message\\)\\nFiles: turn-0\\.txt \\(\\+\\d+ −0\\)\\n` +
          `Queue held after turn 1 \\(interrupted\\): new sends wait until you resume it\\.\\n→ ccscx queue ${task} --resume\\n$`,
      ),
    )
    expect(h.doc(task).turns[0]).toMatchObject({ interruptCause: 'requested', interruptedBy: 'cli' })
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(1), WAIT)
    const push = s.inbox.contents()[0]!
    expect(push).toMatch(new RegExp(`^\\[ccscx\\] Task ${task} "Fix login redirect" finished: turn 1 interrupted \\(requested by human\\) · `))
    const doc = h.doc(task)
    const base = doc.worktree.baseCommit.slice(0, 7)
    const commit = doc.turns[0]!.commit!.slice(0, 7)
    // Nothing was queued, but the hold is recorded (ticket 21), so the push says so instead of `Task is idle.` (ticket 25).
    expect(push.split('\n').slice(-2)).toEqual([
      'Queue held after turn 1 (interrupted): new sends wait until you resume it.',
      `→ review this turn: git diff ${base}..${commit} · whole task: git diff ${base}...ccscx/${task} · continue: send(task=${task}, prompt=…) then queue(task=${task}, resume=true) · done (after merging): cleanup(task=${task})`,
    ])
    const show = await cli(h.fx.env, ['show', '-C', h.fx.repoDir, task])
    expect(show.stdout.split('\n')).toContain(`queue: held after turn 1 (interrupted): new sends wait until ccscx queue ${task} --resume`)
  })

  it('send and steer from the CLI show in the next finished push as the Human: line', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), 'x')
          if (turn.turnIndex === 0) await turn.nextSteer()
          await turn.waitFor(`go${turn.turnIndex}`)
          await turn.message(`Did turn ${turn.turnIndex + 1}.`, 'final_answer')
        },
      }),
    })
    const s = await session(h)
    const { task } = await launched(h, s.m)
    await s.m.call('send', { task, prompt: 'Owner follow-up.' })
    const sent = await cli(h.fx.env, ['send', '-C', h.fx.repoDir, task, 'Human follow-up.'])
    expect(sent.stdout).toBe('queued as q2 (position 2); starts after turn 2 completes\n')
    expect((await cli(h.fx.env, ['steer', '-C', h.fx.repoDir, task, 'Be brief.'])).stdout).toBe('steered turn 1\n')

    h.fake().release('go0')
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(1), WAIT)
    expect(s.inbox.contents()[0]).toContain('\nHuman: steered ×1, queued turn 3\nNext: queued turn 2 started (1 more queued).\n')
    h.fake().release('go1')
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(2), WAIT)
    expect(s.inbox.contents()[1]).not.toContain('Human:')
    h.fake().release('go2')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(h.doc(task).turns.map((t) => t.prompt)).toEqual(['Fix the loop.', 'Owner follow-up.', 'Human follow-up.'])
  })

  it('queue shows, drops and resumes from the CLI', async () => {
    const h = await harness({ script: gated })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await cli(h.fx.env, ['send', '-C', h.fx.repoDir, task, 'Then document it.'])
    await cli(h.fx.env, ['send', '-C', h.fx.repoDir, task, 'Then bump the version.'])
    const interrupted = await cli(h.fx.env, ['interrupt', '-C', h.fx.repoDir, task, '--yes'])
    expect(interrupted.code).toBe(0)
    expect(interrupted.stdout).toContain('\nQueue held: 2 queued turn(s) wait for you.\n')

    const shown = await cli(h.fx.env, ['queue', '-C', h.fx.repoDir, task])
    expect(shown.stdout).toBe(
      `held after turn 1 (interrupted)\nq1 follow-up: "Then document it."\nq2 follow-up: "Then bump the version."\n→ ccscx queue ${task} --resume\n`,
    )
    const dropped = await cli(h.fx.env, ['queue', '-C', h.fx.repoDir, task, '--drop', 'q1'])
    expect(dropped.stdout).toBe(`dropped q1\nheld after turn 1 (interrupted)\nq2 follow-up: "Then bump the version."\n→ ccscx queue ${task} --resume\n`)
    const unknown = await cli(h.fx.env, ['queue', '-C', h.fx.repoDir, task, '--drop', 'q9'])
    expect(unknown.stderr).toBe(`ccscx: unknown-item: Task ${task} has no queued turn q9.\n→ ccscx show ${task} lists the queue\n`)
    const resumed = await cli(h.fx.env, ['queue', '-C', h.fx.repoDir, task, '--resume'])
    expect(resumed.stdout).toBe('turn 2 started\nqueue empty\n')
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.prompt).toBe('Then bump the version.'), WAIT)
  })
})

describe('status(task)', () => {
  it('shows the queue, and the Notifies since the owner last checked', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await turn.callTool('notify', { message: 'Found the loop.' })
          await turn.callTool('notify', { message: 'Fixing it.' })
          await turn.waitFor('go')
        },
      }),
    })
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })) as { task: string }
    await vi.waitFor(() => expect(h.doc(task).notifies.total).toBe(2), WAIT)
    await s.m.call('send', { task, prompt: 'Then document it.' })

    const first = (await s.m.call('status', { task })) as Record<string, unknown>
    expect(first).not.toHaveProperty('notifies')
    expect((await cli(h.fx.env, ['show', '-C', h.fx.repoDir, task])).stdout).toContain('recent notifies:\n  Found the loop.\n  Fixing it.')
    expect(first).toMatchObject({ notifiesSinceLastCheck: 2, queue: { held: null, items: ['q1 follow-up: "Then document it."'] } })
    // The CLI looking doesn't count as the owner's check.
    expect((await cli(h.fx.env, ['show', '-C', h.fx.repoDir, task, '--json'])).json()).toMatchObject({ notifiesSinceLastCheck: 0, notifies: ['Found the loop.', 'Fixing it.'] })
    expect(await s.m.call('status', { task })).toMatchObject({ notifiesSinceLastCheck: 0 })
    expect((await cli(h.fx.env, ['show', '-C', h.fx.repoDir, task])).stdout).toContain('\nqueue:\n  q1 follow-up: "Then document it."\n')
  })
})
