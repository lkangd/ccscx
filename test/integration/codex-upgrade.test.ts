// Changing the pin (spec §4.6): a Supervisor that adopts an app-server on another Codex version
// drains it. Its running Turns finish there, new Turns wait in `awaiting-slot` reason
// `codex-upgrade`, and once it has no Active Turns it is swapped for the pinned server.
import { mkdirSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CodexConnection, connectCodex } from '../../src/codex/adapter'
import { CODEX_VERSION } from '../../src/codex/pin'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import { defineScript, type FakeAppServer, startFakeAppServer } from '../fake-app-server/fake'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const WAIT = { timeout: 5_000, interval: 10 }
const OLD_VERSION = '0.167.0'

let h: TaskHarness | undefined
let old: FakeAppServer | undefined
let earlier: CodexConnection | undefined
afterEach(async () => {
  earlier?.close()
  await h?.close()
  await old?.close()
  h = old = earlier = undefined
})

/** A harness whose app-server socket already has an old-version server on it, as a crashed Supervisor leaves. */
async function withOldServer() {
  const stopped: string[] = []
  h = await taskHarness({
    stopAdopted: async () => {
      stopped.push(OLD_VERSION)
      await old?.close()
    },
  })
  mkdirSync(h.sup.paths.runDir, { recursive: true })
  old = await startFakeAppServer({
    socketPath: h.sup.paths.appServerSock,
    version: OLD_VERSION,
    codexHome: h.sup.paths.codexHome,
    script: defineScript({
      async onTurn(turn) {
        await turn.waitFor('finish')
        await turn.message('Old Turn done.', 'final_answer')
      },
    }),
  })
  return { h, old, stopped }
}

/** Starts a Turn on the old server, as the previous Supervisor did before it went away. */
async function runningTurnOn(server: FakeAppServer, cwd: string) {
  earlier = await connectCodex(server.socketPath, { clientInfo: { name: 'ccscx', title: null, version: '0.0.1' } })
  const { thread } = await earlier.request('thread/start', { cwd })
  await earlier.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'old work', text_elements: [] }] })
  return thread.id
}

const threadStarts = (server: FakeAppServer) => server.wire.filter((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'thread/start')

describe('an adopted app-server on another Codex version', () => {
  it('keeps its running Turn, queues new Turns as codex-upgrade, then is swapped for the pinned one', async () => {
    const { h, old, stopped } = await withOldServer()
    await runningTurnOn(old, h.fx.repoDir)

    const r = await h.launch({ title: 'Fix login', prompt: 'Fix it.' })

    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('awaiting-slot'), WAIT)
    expect(h.doc(r.task).slotWait).toMatchObject({ reason: 'codex-upgrade' })
    expect(threadStarts(old)).toHaveLength(1) // only the old Supervisor's: the new Task waits
    expect(h.launches()).toBe(0)

    // Still busy at the next check: nothing is cut short.
    await h.clock.advanceAsync(DEFAULT_TIMINGS.codexDrainPollMs)
    expect(stopped).toEqual([])
    expect(old.status().threads[0]?.activeTurnId).toBeTruthy()

    // The old Turn ends on the old server; the next check swaps.
    old.release('finish')
    await vi.waitFor(() => expect(old.status().threads[0]?.activeTurnId).toBeNull(), WAIT)
    expect(old.status().threads[0]?.turns).toBe(1)
    await h.clock.advanceAsync(DEFAULT_TIMINGS.codexDrainPollMs)

    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('idle'), WAIT)
    expect(stopped).toEqual([OLD_VERSION])
    expect(h.launches()).toBe(1)
    expect(threadStarts(h.fake())).toHaveLength(1)
    expect(h.doc(r.task).codexVersion).toBe(CODEX_VERSION)
    expect(h.doc(r.task).slotWait).toBeNull()
  })

  it('lets a waiting Task be cleaned up; it never starts once the slot comes (spec §5.5)', async () => {
    const { h, old } = await withOldServer()
    await runningTurnOn(old, h.fx.repoDir)
    const r = await h.launch({ title: 'Fix login', prompt: 'Fix it.' })
    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('awaiting-slot'), WAIT)

    expect(await h.client.request('cleanup', { task: r.task })).toMatchObject({ cleanedUp: true, worktreeRemoved: r.worktree })
    expect(h.doc(r.task)).toMatchObject({ status: 'cleaned-up', slotWait: null, codexSessionId: null })

    old.release('finish')
    await vi.waitFor(() => expect(old.status().threads[0]?.activeTurnId).toBeNull(), WAIT)
    await h.clock.advanceAsync(DEFAULT_TIMINGS.codexDrainPollMs)
    await vi.waitFor(() => expect(h.launches()).toBe(1), WAIT)
    await new Promise((res) => setTimeout(res, 50))
    expect(threadStarts(h.fake())).toHaveLength(0)
    expect(h.doc(r.task)).toMatchObject({ status: 'cleaned-up', turns: [] })
  })

  it('is swapped at once when it has no Active Turns', async () => {
    const { h, stopped } = await withOldServer()

    const r = await h.launch({ title: 'Fix login', prompt: 'Fix it.' })

    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('idle'), WAIT)
    expect(stopped).toEqual([OLD_VERSION])
    expect(h.doc(r.task).turns).toHaveLength(1)
    expect(h.doc(r.task).codexVersion).toBe(CODEX_VERSION)
  })
})
