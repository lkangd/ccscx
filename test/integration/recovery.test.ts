// Startup reconciliation and app-server death (spec §2.4 step 4, §11), in-process: a Supervisor
// restarts on the same repo and fake app-server (or a fresh one), and must pick its Tasks back up.
import { existsSync, mkdirSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import transcript from '../fixtures/model-not-found.json'
import { mcpHarness } from '../helpers/mcp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineScript, type FakeScript, textOf } from '../fake-app-server/fake'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import { git, tempDir } from '../helpers/git'
import { type TaskHarness, type TaskHarnessOptions, taskHarness } from '../helpers/tasks'

const harnesses: TaskHarness[] = []
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})

async function harness(opts: TaskHarnessOptions = {}) {
  const h = await taskHarness({ ...opts, fake: { stateDir: tempDir('ccscx-rollouts-'), ...opts.fake } })
  harnesses.push(h)
  return h
}

const WAIT = { timeout: 15_000, interval: 10 }

async function until(h: TaskHarness, id: string, status: string) {
  await vi.waitFor(() => expect(h.doc(id).status).toBe(status), WAIT)
  return h.doc(id)
}

/** Each Turn waits for gate `go<n>` (n from 1), then answers with a final message. */
const gatedTurns: FakeScript = defineScript({
  async onTurn(turn) {
    await turn.waitFor(`go${turn.turnIndex + 1}`)
    await turn.message(`Turn ${turn.turnIndex + 1} done.`, 'final_answer')
  },
})

/** The methods the fake received, in order, from the n-th client connection on (1-based). */
const methodsIn = (h: TaskHarness, fromConn = 1) =>
  h
    .fake()
    .wire.filter((w) => w.dir === 'in' && w.conn >= fromConn && 'method' in w.msg)
    .map((w) => (w.msg as { method: string }).method)

describe('after a Supervisor restart', () => {
  it('an idle Task takes a follow-up Turn, which cold-resumes its Codex session with the fixed settings first', async () => {
    const h = await harness({ script: gatedTurns })
    const { task } = await h.launch({ title: 'Idle then send', prompt: 'One.' })
    h.fake().release('go1')
    await until(h, task, 'idle')

    await h.restart()
    const conns = Math.max(...h.fake().wire.map((w) => w.conn))
    expect(await h.client.request('send', { task, prompt: 'Two.' })).toMatchObject({ started: true, turn: 2 })
    h.fake().release('go2')
    const doc = await until(h, task, 'idle')
    expect(doc.turns[1]).toMatchObject({ n: 2, outcome: 'completed', finalMessage: 'Turn 2 done.' })

    const after = methodsIn(h, conns + 1).filter((m) => m.startsWith('thread/') || m === 'turn/start')
    expect(after.slice(0, 2)).toEqual(['thread/resume', 'turn/start'])
    const resume = h.fake().wire.find((w) => w.dir === 'in' && w.conn > conns && 'method' in w.msg && w.msg.method === 'thread/resume')!
    expect((resume.msg as { params: unknown }).params).toMatchObject({
      threadId: doc.codexSessionId,
      cwd: doc.worktree.path,
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      config: { 'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': [doc.worktree.path] },
    })
  })

  // Ticket 22, from the 2026-12-02 acceptance run: Codex replays the thread's last token usage on
  // `thread/resume`, tagged with the previous Turn's id. Taken as the new Turn's id, it made the
  // Supervisor drop every real event of the new Turn, `turn/completed` included.
  it('a follow-up completes when thread/resume replays the previous Turn’s token usage first', async () => {
    const usage = (total: number) => ({ totalTokens: total, inputTokens: total, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 })
    const codexTurnIds: string[] = []
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          codexTurnIds.push(turn.turnId)
          const n = turn.turnIndex + 1
          const tokenUsage = { total: usage(1000 * n), last: usage(1000), modelContextWindow: 100_000 }
          await turn.notify({ method: 'thread/tokenUsage/updated', params: { threadId: turn.threadId, turnId: turn.turnId, tokenUsage } })
          await turn.waitFor(`go${n}`)
          await turn.message(`Turn ${n} done.`, 'final_answer')
        },
      }),
    })
    const { task } = await h.launch({ title: 'Replayed usage', prompt: 'One.' })
    h.fake().release('go1')
    await until(h, task, 'idle')

    await h.restart()
    expect(await h.client.request('send', { task, prompt: 'Two.' })).toMatchObject({ started: true, turn: 2 })
    h.fake().release('go2')
    const doc = await until(h, task, 'idle')
    expect(doc.turns[1]).toMatchObject({ n: 2, outcome: 'completed', finalMessage: 'Turn 2 done.' })
    expect(doc.turns.map((t) => t.codexTurnId)).toEqual(codexTurnIds)
    // The replayed usage is the thread's total before Turn 2, so Turn 2 counts its own tokens only.
    expect(doc.turns[1]!.tokens).toMatchObject({ total: 1000 })
  })
})

describe('a Turn that was running when the Supervisor went down', () => {
  /** Writes `<n>.txt`, asks if the prompt says ASK, waits for `go<n>`, then ends with the reply in its message. */
  const script = defineScript({
    async onTurn(turn) {
      const n = turn.turnIndex + 1
      writeFileSync(join(turn.cwd, `${n}.txt`), `turn ${n}\n`)
      let reply = ''
      if (turn.text.includes('ASK')) reply = ` Told: ${textOf(await turn.callTool('ask', { question: 'Which way?' }))}.`
      else await turn.waitFor(`go${n}`)
      await turn.message(`Turn ${n} done.${reply}`, 'final_answer')
    },
  })

  type Push = { kind: string; turn?: { n: number }; tasks?: { task: { id: string }; turns: { n: number }[] }[] }
  function pushes(h: TaskHarness) {
    const seen: Push[] = []
    h.client.onNotification((m, p) => m === 'push' && seen.push(p as Push))
    return seen
  }

  async function running(h: TaskHarness, prompt = 'Go.') {
    const { task } = await h.launch({ title: 'Survives a restart', prompt })
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeTruthy(), WAIT)
    await until(h, task, prompt.includes('ASK') ? 'awaiting-reply' : 'running')
    return task
  }

  const turnEnded = (h: TaskHarness) => vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeNull(), WAIT)

  it('one that completed while it was down is committed and pushed once it is back', async () => {
    const h = await harness({ script })
    const seen = pushes(h)
    const task = await running(h)
    await h.restart({
      whileDown: async () => {
        h.fake().release('go1')
        await turnEnded(h)
      },
    })
    // The first answer comes after reconciliation, so the Turn is already through the pipeline.
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'idle' })
    const doc = h.doc(task)
    expect(doc.turns[0]).toMatchObject({ n: 1, outcome: 'completed', finalMessage: 'Turn 1 done.' })
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%s', doc.worktree.branch)).toBe('Turn 1 done')
    expect(doc.turns[0]!.commit).toBe(git(h.fx.repoDir, "rev-parse", doc.worktree.branch))
    // Pushed at least once: as `finished` if the owner was back before the pipeline ran, and in the
    // reconnect catch-up while it is unacked (the MCP server drops the repeat).
    const aboutTurn1 = (p: Push) =>
      (p.kind === 'finished' && p.turn?.n === 1) || (p.kind === 'catch-up' && !!p.tasks?.some((t) => t.task.id === task && t.turns.some((x) => x.n === 1)))
    await vi.waitFor(() => expect(seen.some(aboutTurn1)).toBe(true), WAIT)
  })

  it('one still running on the adopted app-server is followed to its end', async () => {
    const h = await harness({ script })
    const task = await running(h)
    await h.restart()
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'running' })
    h.fake().release('go1')
    const doc = await until(h, task, 'idle')
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Turn 1 done.' })
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%s', doc.worktree.branch)).toBe('Turn 1 done')
    expect(h.launches()).toBe(1)
  })

  it('a pending Ask is replayed by thread/resume and not pushed again; the reply reaches Codex', async () => {
    const h = await harness({ script })
    const task = await running(h, 'ASK first.')
    const seen = pushes(h)
    await h.restart()
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'awaiting-reply' })
    await new Promise((r) => setTimeout(r, 50)) // the replayed call has arrived
    expect(h.doc(task).asks).toHaveLength(1)
    expect(seen.filter((p) => p.kind === 'asks')).toEqual([])
    await h.client.request('reply', { task, text: 'left' })
    const doc = await until(h, task, 'idle')
    expect(doc.turns[0]!.finalMessage).toBe('Turn 1 done. Told: left.')
  })

  it('a reply recorded but never sent is sent when thread/resume replays the Ask', async () => {
    const h = await harness({ script })
    const task = await running(h, 'ASK first.')
    await h.restart({
      whileDown: () => {
        // As if the Supervisor died between persisting the reply and answering Codex (spec §11).
        const doc = h.doc(task)
        Object.assign(doc.asks[0]!, { state: 'answered', reply: 'right', repliedAt: doc.asks[0]!.askedAt, repliedBy: 'owner' })
        doc.status = 'running'
        h.sup.registry.write(doc)
      },
    })
    const doc = await until(h, task, 'idle')
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Turn 1 done. Told: right.' })
  })

  it('a commit made but not recorded is found on the branch by its trailers and adopted, never made again', async () => {
    const h = await harness({ script })
    const task = await running(h)
    let made = ''
    await h.restart({
      whileDown: async () => {
        h.fake().release('go1')
        await turnEnded(h)
        // As if the Supervisor committed the Turn and died before writing the sha (spec §11).
        const { worktree, codexSessionId } = h.doc(task)
        git(worktree.path, 'add', '-A')
        git(worktree.path, 'commit', '-q', '-m', `Turn 1 done\n\nCcscx-Source: codex\nCcscx-Task: ${task}\nCcscx-Turn: 1\nCodex-Session: ${codexSessionId}`)
        made = git(worktree.path, 'rev-parse', 'HEAD')
      },
    })
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'idle' })
    const doc = h.doc(task)
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', commit: made, commitError: null, filesTouched: [{ path: '1.txt', added: 1, removed: 0 }] })
    expect(git(h.fx.repoDir, 'rev-parse', doc.worktree.branch)).toBe(made)
  })

  it('a Turn recorded but never acknowledged, which Codex did get, has its id adopted from the rollout', async () => {
    const h = await harness({ script })
    const task = await running(h)
    await h.restart({
      whileDown: () => {
        const doc = h.doc(task)
        doc.turns[0]!.codexTurnId = null // as if it died before saving turn/start's answer
        h.sup.registry.write(doc)
      },
    })
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'running' })
    const fakeTurn = h.fake().status().threads[0]!.activeTurnId
    expect(h.doc(task).turns[0]!.codexTurnId).toBe(fakeTurn)
    h.fake().release('go1')
    expect((await until(h, task, 'idle')).turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Turn 1 done.' })
    expect(methodsIn(h).filter((m) => m === 'turn/start')).toHaveLength(1)
  })

  it('a first Turn recorded but never sent is sent again, on a fresh thread since Codex never materialized it', async () => {
    let hold = true
    const h = await harness({ script, fake: { beforeRequest: (m) => (m === 'turn/start' && hold ? new Promise<void>(() => {}) : undefined) } })
    const { task } = await h.launch({ title: 'Never sent', prompt: 'Go.' })
    await vi.waitFor(() => expect(methodsIn(h)).toContain('turn/start'), WAIT)
    const firstThread = h.doc(task).codexSessionId
    hold = false
    await h.restart()
    await vi.waitFor(() => expect(h.fake().status().threads.some((t) => t.activeTurnId)).toBe(true), WAIT)
    const doc = h.doc(task)
    expect(doc.status).toBe('running')
    expect(doc.turns).toHaveLength(1)
    expect(doc.codexSessionId).not.toBe(firstThread)
    h.fake().release('go1')
    expect((await until(h, task, 'idle')).turns[0]).toMatchObject({ n: 1, kind: 'initial', outcome: 'completed' })
    const resent = h.fake().wire.filter((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'turn/start').at(-1)!
    expect(JSON.stringify(resent.msg)).toContain('Go.')
  })

  it('a follow-up Turn recorded but never sent is sent again on its resumed thread', async () => {
    let hold = false
    const h = await harness({ script, fake: { beforeRequest: (m) => (m === 'turn/start' && hold ? new Promise<void>(() => {}) : undefined) } })
    const task = await running(h)
    h.fake().release('go1')
    await until(h, task, 'idle')
    hold = true
    await h.client.request('send', { task, prompt: 'Second.' })
    await vi.waitFor(() => expect(methodsIn(h).filter((m) => m === 'turn/start')).toHaveLength(2), WAIT)
    hold = false
    await h.restart()
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeTruthy(), WAIT)
    h.fake().release('go2')
    const doc = await until(h, task, 'idle')
    expect(doc.turns.map((t) => [t.n, t.kind, t.outcome])).toEqual([
      [1, 'initial', 'completed'],
      [2, 'follow-up', 'completed'],
    ])
    expect(h.fake().status().threads).toHaveLength(1)
  })

  it('found dead at startup: a Turn the rollout shows finished keeps its real outcome', async () => {
    const h = await harness({ script })
    const task = await running(h)
    await h.restart({
      whileDown: async () => {
        h.fake().release('go1')
        await turnEnded(h)
        await h.fake().close()
      },
    })
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'idle' })
    expect(h.doc(task).turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Turn 1 done.' })
    expect(h.launches()).toBe(2)
  })

  it('found dead at startup: a Turn still in progress becomes interrupted (lost), with its commit attempt', async () => {
    const h = await harness({ script })
    const task = await running(h)
    await h.restart({ whileDown: () => h.fake().close() })
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'idle' })
    const doc = h.doc(task)
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost' })
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%s', doc.worktree.branch)).toBe('WIP: turn 1 interrupted (lost)')
  })
})

describe('a Task that had not started its first Turn', () => {
  it('in starting with no Codex session: failed "Supervisor stopped during start", and its owner is told once back', async () => {
    let hold = true
    const h = await harness({ fake: { beforeRequest: (m) => (m === 'thread/start' && hold ? new Promise<void>(() => {}) : undefined) } })
    const { task } = await h.launch({ title: 'Never got going', prompt: 'Go.' })
    await vi.waitFor(() => expect(methodsIn(h)).toContain('thread/start'), WAIT)
    hold = false
    const seen: { kind: string; failure?: unknown }[] = []
    h.client.onNotification((m, p) => m === 'push' && seen.push(p as never))
    await h.restart()
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'failed', failure: { message: 'Supervisor stopped during start' } })
    await vi.waitFor(() => expect(seen).toMatchObject([{ kind: 'failed', failure: { message: 'Supervisor stopped during start' } }]), WAIT)
    expect(methodsIn(h).filter((m) => m === 'thread/start')).toHaveLength(1)
  })

  /** Every Turn waits for the gate named by its prompt's first line. */
  const gatedByPrompt = defineScript({
    async onTurn(turn) {
      await turn.waitFor(turn.text.split('\n')[0]!)
      await turn.message(`Did ${turn.text.split('\n')[0]}.`, 'final_answer')
    },
  })
  const startedPrompts = (h: TaskHarness) =>
    h
      .fake()
      .wire.filter((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'turn/start')
      .map((w) => (w.msg as unknown as { params: { input: { text: string }[] } }).params.input[0]!.text)

  it('waiting for a slot: the waiters keep their FIFO places across a restart and start in order, a first Turn with its Steer', async () => {
    const h = await harness({ script: gatedByPrompt })
    writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify({ limits: { maxActiveTurns: 1 } }))
    git(h.fx.repoDir, 'add', '.ccscx.json')
    git(h.fx.repoDir, 'commit', '-q', '-m', 'cap')
    const a = (await h.launch({ title: 'Task A', prompt: 'a1' })).task
    await vi.waitFor(() => expect(h.doc(a).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    h.fake().release('a1')
    await until(h, a, 'idle')
    // A runs again; B's first Turn waits, then A's follow-up waits behind it.
    const c = (await h.launch({ title: 'Task C', prompt: 'c1' })).task
    await vi.waitFor(() => expect(h.doc(c).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    const b = (await h.launch({ title: 'Task B', prompt: 'b1' })).task
    await until(h, b, 'awaiting-slot')
    expect(await h.client.request('steer', { task: b, text: 'and b-steer' })).toMatchObject({ delivered: 'steered', turn: 1 })
    expect(await h.client.request('send', { task: a, prompt: 'a2' })).toMatchObject({ queued: true, awaitingSlot: true, slotPosition: 2 })
    expect(h.doc(b).firstTurn).toMatchObject({ prompt: 'b1', steers: [{ text: 'and b-steer' }] })

    await h.restart()
    expect(h.doc(b)).toMatchObject({ status: 'awaiting-slot', turns: [] })
    expect(h.doc(a)).toMatchObject({ status: 'awaiting-slot', queue: { items: [{ prompt: 'a2' }] } })
    h.fake().release('c1')
    await vi.waitFor(() => expect(h.doc(b).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    expect(h.doc(a).status).toBe('awaiting-slot')
    expect(h.doc(b).turns[0]).toMatchObject({ prompt: 'b1', steers: [{ text: 'and b-steer' }] })
    expect(h.doc(b).firstTurn).toBeUndefined()
    expect(startedPrompts(h).at(-1)).toContain('and b-steer')
    h.fake().release('b1')
    await vi.waitFor(() => expect(h.doc(a).turns[1]?.codexTurnId).toBeTruthy(), WAIT)
    h.fake().release('a2')
    expect((await until(h, a, 'idle')).turns.map((t) => t.outcome)).toEqual(['completed', 'completed'])
    expect((await until(h, b, 'idle')).turns.map((t) => t.outcome)).toEqual(['completed'])
  })
})

describe('the app-server dies mid-Turn (spec §11)', () => {
  /** Turn 1 writes a file (and asks, if told to), then waits; later Turns answer at once. */
  const writesThenWaits = defineScript({
    async onTurn(turn) {
      if (turn.turnIndex === 0) {
        writeFileSync(join(turn.cwd, 'half.txt'), 'half done\n')
        if (turn.text.includes('ASK')) await turn.callTool('ask', { question: 'Which way?' })
        await turn.waitFor('go1')
      }
      await turn.message(`Turn ${turn.turnIndex + 1} done.`, 'final_answer')
    },
  })

  it('ends the Turn interrupted (lost) with a commit attempt and a push, holds the queue, and the next Turn cold-resumes on a new app-server', async () => {
    const h = await harness({ script: writesThenWaits })
    const pushes: { kind: string; turn?: { n: number; outcome: string; interruptCause?: string } }[] = []
    h.client.onNotification((m, p) => m === 'push' && pushes.push(p as never))
    const { task } = await h.launch({ title: 'Dies mid turn', prompt: 'Start.' })
    await until(h, task, 'running')
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeTruthy(), WAIT)
    expect(await h.client.request('send', { task, prompt: 'Next.' })).toMatchObject({ queued: true, item: 'q1' })

    const dead = h.fake()
    await dead.close()
    const doc = await until(h, task, 'idle')
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost' })
    expect(doc.turns[0]!.commit).toBeTruthy()
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%B', doc.worktree.branch)).toContain('Ccscx-Outcome: interrupted (lost)')
    expect(doc.queue).toMatchObject({ held: { reason: 'interrupted', atTurn: 1 }, items: [{ id: 'q1' }] })
    await vi.waitFor(() => expect(pushes).toMatchObject([{ kind: 'finished', turn: { n: 1, outcome: 'interrupted', interruptCause: 'lost' } }]), WAIT)

    expect(await h.client.request('queue', { task, resume: true })).toMatchObject({ started: 'turn 2' })
    const done = await until(h, task, 'idle')
    expect(done.turns[1]).toMatchObject({ n: 2, outcome: 'completed', finalMessage: 'Turn 2 done.' })
    expect(h.launches()).toBe(2)
    expect(h.fake()).not.toBe(dead)
    expect(methodsIn(h).filter((m) => m === 'thread/resume' || m === 'turn/start' || m === 'thread/start')).toEqual(['thread/resume', 'turn/start'])
  })

  // Ticket 21, from the 2026-12-02 acceptance run: the hold was only recorded with items queued.
  it('holds the queue with nothing queued too: the next send waits for queue(resume)', async () => {
    const h = await harness({ script: writesThenWaits })
    const { task } = await h.launch({ title: 'Dies mid turn', prompt: 'Start.' })
    await until(h, task, 'running')
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeTruthy(), WAIT)

    await h.fake().close()
    const doc = await until(h, task, 'idle')
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost' })
    expect(doc.queue).toEqual({ held: { reason: 'interrupted', atTurn: 1 }, items: [] })
    // Looking at the queue doesn't lift the hold.
    expect(await h.client.request('queue', { task })).toEqual({ queue: { held: 'after turn 1 (interrupted)', items: [] } })

    expect(await h.client.request('send', { task, prompt: 'Next.' })).toEqual({
      queued: true,
      item: 'q1',
      position: 1,
      held: `the queue is held after turn 1 (interrupted); queue(task=${task}, resume=true) runs it`,
    })
    await new Promise((res) => setTimeout(res, 50))
    expect(h.doc(task).turns).toHaveLength(1)

    expect(await h.client.request('queue', { task, resume: true })).toMatchObject({ started: 'turn 2' })
    const done = await until(h, task, 'idle')
    expect(done.turns[1]).toMatchObject({ n: 2, outcome: 'completed', prompt: 'Next.' })
  })

  it('a Steer caught by the death does not hang: it becomes a late Steer behind the held queue', async () => {
    let h!: TaskHarness
    h = await harness({
      script: writesThenWaits,
      fake: { beforeRequest: async (method) => void (method === 'turn/steer' && (await h.fake().close())) },
    })
    const { task } = await h.launch({ title: 'Steer into death', prompt: 'Start.' })
    await until(h, task, 'running')
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeTruthy(), WAIT)
    const r = await h.client.request('steer', { task, text: 'Also do Y.' })
    expect(r).toMatchObject({ delivered: 'queued-follow-up-turn', item: 'q1', held: expect.stringContaining('held after turn 1 (interrupted)') })
    expect(h.doc(task).turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost', steers: [] })
  })

  it('closes the open Asks of the Turns it took', async () => {
    const h = await harness({ script: writesThenWaits })
    const { task } = await h.launch({ title: 'Dies on an ask', prompt: 'ASK first.' })
    await until(h, task, 'awaiting-reply')
    await h.fake().close()
    const doc = await until(h, task, 'idle')
    expect(doc.asks).toMatchObject([{ question: 'Which way?', state: 'closed' }])
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost' })
    await expect(h.client.request('reply', { task, text: 'Left.' })).rejects.toMatchObject({ code: 'no-open-ask' })
  })
})

describe('drift and half-done work found at startup (spec §11)', () => {
  const quick = defineScript({
    async onTurn(turn) {
      if (turn.text.includes('WAIT')) await turn.waitFor('go')
      await turn.message('Done.', 'final_answer')
    },
  })

  it('a Worktree that is gone fails its idle Task worktree-missing; the owner is told once back', async () => {
    const h = await harness({ script: quick })
    const { task } = await h.launch({ title: 'Lose the dir', prompt: 'x' })
    const doc = await until(h, task, 'idle')
    const seen: { kind: string; failure?: { stage: string } }[] = []
    h.client.onNotification((m, p) => m === 'push' && seen.push(p as never))
    await h.restart({ whileDown: () => rmSync(doc.worktree.path, { recursive: true, force: true }) })
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'failed', failure: { stage: 'worktree-missing' } })
    await vi.waitFor(() => expect(seen.filter((p) => p.kind === 'failed')).toMatchObject([{ failure: { stage: 'worktree-missing' } }]), WAIT)
  })

  it('a Turn still running in a Worktree that is gone is stopped and recorded, and the Task fails worktree-missing', async () => {
    const h = await harness({ script: quick })
    const { task } = await h.launch({ title: 'Lose it running', prompt: 'WAIT' })
    const doc = await until(h, task, 'running')
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeTruthy(), WAIT)
    await h.restart({ whileDown: () => rmSync(doc.worktree.path, { recursive: true, force: true }) })
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'failed', failure: { stage: 'worktree-missing' } })
    expect(h.doc(task).turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost', commitError: 'worktree-missing' })
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeNull(), WAIT)
  })

  it('a rollout that is gone fails the Task codex-session-missing at its next Turn; the work stays on the branch', async () => {
    const stateDir = tempDir('ccscx-rollouts-')
    const h = await harness({ script: quick, fake: { stateDir } })
    const { task } = await h.launch({ title: 'Lose the rollout', prompt: 'x' })
    await until(h, task, 'idle')
    await h.restart({
      whileDown: async () => {
        await h.fake().close()
        rmSync(stateDir, { recursive: true, force: true })
      },
    })
    await h.client.request('send', { task, prompt: 'more' })
    const doc = await until(h, task, 'failed')
    expect(doc.failure).toMatchObject({ stage: 'codex-session-missing' })
    expect(doc.turns[1]).toMatchObject({ n: 2, outcome: 'failed' })
  })

  it('an unreadable document is skipped: the other Tasks are reconciled and status() lists it as unreadable', async () => {
    const h = await harness({ script: quick })
    const { task } = await h.launch({ title: 'Fine one', prompt: 'WAIT' })
    // Codex has the Turn (`running` alone is written before turn/start), so it ends while down.
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await h.restart({
      whileDown: async () => {
        writeFileSync(join(h.sup.registry.tasksDir, 'broken-0001.json'), '{ not json')
        h.fake().release('go')
        await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeNull(), WAIT)
      },
    })
    const list = (await h.client.request('status', {})) as { tasks: { task: string; status: string }[] }
    expect(list.tasks).toEqual(
      expect.arrayContaining([expect.objectContaining({ task: 'broken-0001', status: 'unreadable' }), expect.objectContaining({ task, status: 'idle' })]),
    )
  })

  it('a forced cleanup cut short while interrupting: the Turn ends lost, silently, then the cleanup is finished', async () => {
    const h = await harness({ script: quick })
    const seen: { kind: string }[] = []
    h.client.onNotification((m, p) => m === 'push' && seen.push(p as never))
    const { task } = await h.launch({ title: 'Clean it', prompt: 'WAIT' })
    await until(h, task, 'running')
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeTruthy(), WAIT)
    await h.restart({
      whileDown: () => {
        // As if cleanup(force) wrote its intent and the requested interrupt, then died (ticket 12).
        const doc = h.doc(task)
        doc.cleanup = { state: 'intent', deleteBranch: false, forced: true, at: doc.updatedAt }
        Object.assign(doc.turns[0]!, { interruptCause: 'requested', interruptedBy: 'owner' })
        h.sup.registry.write(doc)
      },
    })
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'cleaned-up' })
    const doc = h.doc(task)
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost' })
    expect(doc.turns[0]!.endedAt).toBeTruthy()
    expect(doc.cleanup).toMatchObject({ state: 'done' })
    expect(h.fake().status().threads[0]?.activeTurnId).toBeNull()
    await new Promise((r) => setTimeout(r, 50))
    expect(seen.filter((p) => p.kind === 'finished')).toEqual([])
  })

  it('an unshare cut short leaves no temp clone: it is deleted, and the Shared path linked again', async () => {
    const h = await harness({ script: quick })
    writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify({ sharedPaths: ['cache'] }))
    writeFileSync(join(h.fx.repoDir, '.gitignore'), 'cache/\n')
    git(h.fx.repoDir, 'add', '.ccscx.json', '.gitignore')
    git(h.fx.repoDir, 'commit', '-q', '-m', 'share cache')
    mkdirSync(join(h.fx.repoDir, 'cache'))
    writeFileSync(join(h.fx.repoDir, 'cache', 'a.bin'), 'data')
    const { task } = await h.launch({ title: 'Half unshare', prompt: 'x' })
    const doc = await until(h, task, 'idle')
    const link = join(doc.worktree.path, 'cache')
    const temp = join(dirname(doc.worktree.path), `.unshare-${task}-deadbeef`)
    await h.restart({
      whileDown: () => {
        // As if unshare cloned the directory and unlinked the link, then died before the rename.
        mkdirSync(temp)
        writeFileSync(join(temp, 'a.bin'), 'data')
        unlinkSync(link)
      },
    })
    expect(await h.client.request('status', { task })).toMatchObject({ status: 'idle' })
    expect(existsSync(temp)).toBe(false)
    expect(readlinkSync(link)).toBe(join(realpathSync(h.fx.repoDir), 'cache'))
    expect(h.doc(task).worktree.sharedPaths).toMatchObject([{ path: 'cache', state: 'linked' }])
  })
})

describe('a thread in systemError', () => {
  it.each(['rollout', 'prior error', 'turn/completed'])('keeps the recorded model_not_found from the %s', async (source) => {
    const { message, codex_error_info } = transcript.payload.error
    const logs: Record<string, unknown>[] = []
    const h = await harness({
      logSink: { write: (line) => void logs.push(JSON.parse(line)) },
      fake: { dropNotification: (n) => (source !== 'prior error' && n.method === 'error') || (source === 'rollout' && n.method === 'turn/completed') },
      script: defineScript({
        async onTurn(turn) {
          if (source === 'prior error') {
            const error = { message, codexErrorInfo: codex_error_info, misalignment: null, additionalDetails: null }
            await turn.notify({ method: 'error', params: { threadId: turn.threadId, turnId: turn.turnId, willRetry: false, error } })
          }
          await turn.notify({ method: 'thread/status/changed', params: { threadId: turn.threadId, status: { type: 'systemError' } } })
          return turn.fail(codex_error_info, message)
        },
      }),
    })
    const m = await mcpHarness(h)
    try {
      const { task } = await m.call<{ task: string }>('launch', { title: 'Invalid model', prompt: 'x' })
      const { events } = await m.call<{ events: string[] }>('wait', { timeout: 60 })
      expect.soft(events[0]).toContain(`turn 1 failed (model-not-found): ${message}`)
      expect.soft(events[0]).not.toContain('(no final message)')
      expect.soft(events[0]).toMatch(/→ .*cleanup.*launch.*valid model/)
      expect.soft(h.doc(task).turns[0]).toMatchObject({ failureCause: 'model-not-found', failureMessage: message, codexErrorInfo: codex_error_info })
      const status = await m.call<{ lastTurn: string }>('status', { task, verbose: true })
      expect.soft(status.lastTurn).toBe(`1 failed (model-not-found): ${message} · no commit`)
      for (const event of ['thread.system-error', 'turn.ended']) expect.soft(logs.filter((line) => line.event === event)).toMatchObject([{ failureMessage: message }])
      expect(methodsIn(h).includes('thread/turns/list')).toBe(source !== 'prior error')
    } finally {
      await m.close()
    }
  })

  it('fails the Turn, and the next Turn resumes the thread first', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          if (turn.turnIndex === 0) {
            await turn.notify({ method: 'thread/status/changed', params: { threadId: turn.threadId, status: { type: 'systemError' } } })
            return
          }
          await turn.message('Fine now.', 'final_answer')
        },
      }),
    })
    const { task } = await h.launch({ title: 'System error', prompt: 'x' })
    const doc = await until(h, task, 'idle')
    expect(doc.turns[0]).toMatchObject({ outcome: 'failed', failureCause: 'error', failureMessage: 'the Codex session hit a system error' })
    await h.client.request('send', { task, prompt: 'again' })
    await h.client.request('queue', { task, resume: true }) // the failed Turn holds the queue
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.outcome).toBe('completed'), WAIT)
    expect(h.doc(task).turns[1]!.finalMessage).toBe('Fine now.')
    expect(methodsIn(h).filter((m) => ['thread/start', 'thread/resume', 'turn/start'].includes(m))).toEqual([
      'thread/start',
      'turn/start',
      'thread/resume',
      'turn/start',
    ])
  })
})

// Ticket 22's safety net: the rollout is the source of truth for Turn outcomes (spec §11), so a
// Turn whose `turn/completed` never reached the Supervisor is ended from it, without a restart.
describe('a Turn whose turn/completed never arrives', () => {
  it('is ended from the rollout a while after Codex reports the thread idle', async () => {
    let idleSeen = false
    const isIdle = (m: unknown) => (m as { method?: string; params?: { status?: { type?: string } } }).method === 'thread/status/changed' && (m as { params: { status: { type: string } } }).params.status.type === 'idle'
    const h = await harness({
      script: gatedTurns,
      fake: { dropNotification: (n) => n.method === 'turn/completed' },
      wireTap: () => (dir, msg) => void (dir === 'in' && isIdle(msg) && (idleSeen = true)),
    })
    const { task } = await h.launch({ title: 'Lost end', prompt: 'One.' })
    await until(h, task, 'running')
    h.fake().release('go1')
    await vi.waitFor(() => expect(idleSeen).toBe(true), WAIT)
    await h.clock.advanceAsync(DEFAULT_TIMINGS.turnEndCheckMs - 100)
    expect(h.doc(task).status).toBe('running')

    await h.clock.advanceAsync(100)
    const doc = await until(h, task, 'idle')
    expect(doc.turns[0]).toMatchObject({ n: 1, outcome: 'completed', finalMessage: 'Turn 1 done.' })
  })
})

describe('an orphaned app-server (spec §11)', () => {
  it('is adopted by the next Supervisor and stopped on its idle exit', async () => {
    const stopped: string[] = []
    const h = await harness({ stopAdopted: async () => void stopped.push('adopted') })
    const { task } = await h.launch({ title: 'Leave it', prompt: 'x' })
    await until(h, task, 'idle')
    await h.restart()
    await h.client.request('send', { task, prompt: 'adopts it' })
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.outcome).toBe('completed'), WAIT)
    expect(h.launches()).toBe(1)
    await h.tasks.close({ stopAppServer: true }) // what supervisor/main.ts does on an idle exit
    expect(stopped).toEqual(['adopted'])
  })
})
