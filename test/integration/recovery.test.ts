// Startup reconciliation and app-server death (spec §2.4 step 4, §11), in-process: a Supervisor
// restarts on the same repo and fake app-server (or a fresh one), and must pick its Tasks back up.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineScript, type FakeScript } from '../fake-app-server/fake'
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

const WAIT = { timeout: 5_000, interval: 10 }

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
