// The Active Turn cap and the repo FIFO (spec §3.1, §8.1), limit failures (§3.2, §4.7) and the
// usage display (§8.3): a Turn over `limits.maxActiveTurns` waits as `awaiting-slot`, a freed slot
// goes to the head of the repo FIFO, the FIFO is persisted, and a usage-limit hit fails the Turn
// with its reset time and is never retried.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineScript } from '../fake-app-server/fake'
import { socketInbox } from '../../src/mcp/inbox'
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
async function session(h: TaskHarness): Promise<{ m: McpHarness; inbox: FakeInbox }> {
  const path = inboxPath()
  const inbox = await startFakeInbox(path)
  cleanups.push(() => inbox.close())
  const m = await mcpHarness(h, { inbox: socketInbox(path, null, h.clock) })
  cleanups.push(() => m.close())
  return { m, inbox }
}

function commitConfig(h: TaskHarness, config: unknown) {
  writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify(config))
  git(h.fx.repoDir, 'add', '.ccscx.json')
  git(h.fx.repoDir, 'commit', '-q', '-m', 'ccscx config')
}

/** Every Turn waits for the gate named by the first line of its prompt, then completes. */
const gatedByPrompt = defineScript({
  async onTurn(turn) {
    const gate = turn.text.split('\n')[0]!
    await turn.waitFor(gate)
    await turn.message(`Did ${gate}.`, 'final_answer')
  },
})

/** The first line of every `turn/start` input, in the order the fake got them. */
function started(h: TaskHarness): string[] {
  return h
    .fake()
    .wire.filter((w) => w.dir === 'in' && (w.msg as { method?: string }).method === 'turn/start')
    .map((w) => (w.msg as unknown as { params: { input: { text: string }[] } }).params.input[0]!.text.split('\n')[0]!)
}

async function launchRunning(h: TaskHarness, title: string, prompt: string): Promise<string> {
  const r = await h.launch({ title, prompt })
  await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
  return r.task
}

describe('the Active Turn cap', () => {
  it('makes a third Task wait as awaiting-slot, and gives it the freed slot ahead of a later request from a running Task', async () => {
    const h = await harness({ script: gatedByPrompt })
    commitConfig(h, { limits: { maxActiveTurns: 2 } })
    const a = await launchRunning(h, 'Task A', 'a1')
    await launchRunning(h, 'Task B', 'b1')
    // A asks for its next Turn while running: queued, and it only requests a slot when turn 1 ends.
    await h.client.request('send', { task: a, prompt: 'a2' })

    const c = await h.launch({ title: 'Task C', prompt: 'c1' })
    expect(c).toMatchObject({ status: 'starting', awaitingSlot: true, position: 1, active: '2/2' })
    await vi.waitFor(() => expect(h.doc(c.task).status).toBe('awaiting-slot'), WAIT)
    expect(h.doc(c.task).slotWait).toEqual({ reason: 'cap', requestedAt: expect.any(String) })
    expect(h.doc(c.task).turns).toEqual([])

    // A's turn 1 ends: its slot goes to C, the head of the FIFO; A's queued Turn waits behind it.
    h.fake().release('a1')
    await vi.waitFor(() => expect(h.doc(c.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    expect(h.doc(c.task)).toMatchObject({ status: 'running', slotWait: null })
    await vi.waitFor(() => expect(h.doc(a).status).toBe('awaiting-slot'), WAIT)
    expect(h.doc(a)).toMatchObject({ slotWait: { reason: 'cap' }, queue: { items: [{ id: 'q1', prompt: 'a2' }] } })
    expect(started(h)).toEqual(['a1', 'b1', 'c1'])

    // B ends: A gets its slot back for the queued Turn.
    h.fake().release('b1')
    await vi.waitFor(() => expect(h.doc(a).turns[1]?.codexTurnId).toBeTruthy(), WAIT)
    expect(h.doc(a)).toMatchObject({ status: 'running', slotWait: null, queue: { items: [] } })
    expect(started(h)).toEqual(['a1', 'b1', 'c1', 'a2'])
  })

  it('takes a Task cleaned up while awaiting-slot out of the FIFO, so the next one in line gets the slot (spec §5.5)', async () => {
    const h = await harness({ script: gatedByPrompt })
    commitConfig(h, { limits: { maxActiveTurns: 1 } })
    await launchRunning(h, 'Task A', 'a1')
    const b = await h.launch({ title: 'Task B', prompt: 'b1' })
    await vi.waitFor(() => expect(h.doc(b.task).status).toBe('awaiting-slot'), WAIT)
    const c = (await h.launch({ title: 'Task C', prompt: 'c1' })).task
    await vi.waitFor(() => expect(h.doc(c).status).toBe('awaiting-slot'), WAIT)

    expect(await h.client.request('cleanup', { task: b.task })).toMatchObject({ cleanedUp: true, worktreeRemoved: b.worktree })
    expect(h.doc(b.task)).toMatchObject({ status: 'cleaned-up', slotWait: null, turns: [] })

    h.fake().release('a1')
    await vi.waitFor(() => expect(h.doc(c).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    expect(started(h)).toEqual(['a1', 'c1'])
    expect(h.doc(b.task)).toMatchObject({ status: 'cleaned-up', turns: [] })
  })

  it('lets a hook-fix chain keep its slot from the root Turn through its fix-up Turns', async () => {
    const script = defineScript({
      async onTurn(turn) {
        if (turn.turnIndex === 0) await turn.waitFor(turn.text.split('\n')[0]!)
        writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), `${turn.turnIndex}\n`)
        await turn.message(turn.turnIndex === 0 ? 'Added the feature.' : 'Fixed the lint.', 'final_answer')
      },
    })
    const h = await harness({ script })
    commitConfig(h, { limits: { maxActiveTurns: 1 } })
    // pre-commit fails its first run only, so turn 1 needs one fix-up Turn.
    const hooks = join(h.fx.repoDir, '.git', 'hooks')
    const counter = join(hooks, 'runs')
    writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\nn=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${counter}"\n[ $n -gt 1 ] || { echo lint failed >&2; exit 1; }\n`, { mode: 0o755 })
    const a = await launchRunning(h, 'Task A', 'a1')
    const b = (await h.launch({ title: 'Task B', prompt: 'b1' })).task
    await vi.waitFor(() => expect(h.doc(b).status).toBe('awaiting-slot'), WAIT)

    h.fake().release('a1')
    await vi.waitFor(() => expect(h.doc(b).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    const runs = started(h)
    expect(runs[0]).toBe('a1')
    expect(runs[1]).not.toBe('b1') // A's fix-up Turn ran first, on A's slot
    expect(runs[2]).toBe('b1')
    expect(h.doc(a).turns.map((t) => t.kind)).toEqual(['initial', 'hook-fix'])
    expect(h.doc(a).turns[0]!.hookFixResult).toMatchObject({ result: 'committed' })
  })

  it('keeps the repo FIFO across a Supervisor restart, and status() shows each place in it', async () => {
    const h = await harness({ script: gatedByPrompt })
    commitConfig(h, { limits: { maxActiveTurns: 1 } })
    const a = await launchRunning(h, 'Task A', 'a1')
    const b = (await h.launch({ title: 'Task B', prompt: 'b1' })).task
    await vi.waitFor(() => expect(h.doc(b).status).toBe('awaiting-slot'), WAIT)
    const c = (await h.launch({ title: 'Task C', prompt: 'c1' })).task
    await vi.waitFor(() => expect(h.doc(c).status).toBe('awaiting-slot'), WAIT)
    const line = async (id: string) =>
      ((await h.client.request('status', {})) as { tasks: { task: string; status: string; slotPosition?: number }[] }).tasks.find((t) => t.task === id)
    expect(await line(a)).toMatchObject({ status: 'running' })
    expect(await line(b)).toMatchObject({ status: 'awaiting-slot', slotPosition: 1 })
    expect(await line(c)).toMatchObject({ status: 'awaiting-slot', slotPosition: 2 })
    const before = [h.doc(b).slotWait, h.doc(c).slotWait]

    await h.restart()
    expect([h.doc(b).slotWait, h.doc(c).slotWait]).toEqual(before)
    expect(await line(b)).toMatchObject({ status: 'awaiting-slot', slotPosition: 1 })
    expect(await line(c)).toMatchObject({ status: 'awaiting-slot', slotPosition: 2 })
    // A new request after the restart goes behind them.
    const d = await h.launch({ title: 'Task D', prompt: 'd1' })
    expect(d).toMatchObject({ awaitingSlot: true, position: 3, active: '1/1' })
    await vi.waitFor(() => expect(h.doc(d.task).status).toBe('awaiting-slot'), WAIT)
    expect(await line(d.task)).toMatchObject({ slotPosition: 3 })
    const list = (await cli(h.fx.env, ['list', '-C', h.fx.repoDir])).stdout
    expect(list).toContain(`${b} · awaiting-slot (1st) · turn - · owner: attached`)
    expect(list).toContain(`${c} · awaiting-slot (2nd) · `)
    expect(list).toContain(`${d.task} · awaiting-slot (3rd) · `)
  })
})

describe('a Task waiting for a slot', () => {
  it('has no active Turn to interrupt, queues a send behind its waiting Turn, and goes idle when that Turn is dropped', async () => {
    const h = await harness({ script: gatedByPrompt })
    commitConfig(h, { limits: { maxActiveTurns: 1 } })
    const a = await launchRunning(h, 'Task A', 'a1')
    const b = (await h.launch({ title: 'Task B', prompt: 'b1' })).task
    await vi.waitFor(() => expect(h.doc(b).status).toBe('awaiting-slot'), WAIT)

    await expect(h.client.request('interrupt', { task: b })).rejects.toMatchObject({
      code: 'no-active-turn',
      hint: [{ call: 'queue', args: { task: b, drop: '…' } }, ' drops the waiting Turn'],
    })
    expect(await h.client.request('send', { task: b, prompt: 'b2' })).toEqual({
      queued: true,
      item: 'q1',
      position: 1,
      startsAfter: 'turn 1 completes',
      awaitingSlot: true,
      slotPosition: 1,
      active: '1/1',
    })

    await h.client.request('queue', { task: b, drop: 'all' })
    expect(h.doc(b)).toMatchObject({ status: 'idle', slotWait: null, turns: [], queue: { items: [] } })
    h.fake().release('a1')
    await vi.waitFor(() => expect(h.doc(a).status).toBe('idle'), WAIT)
    expect(started(h)).toEqual(['a1'])
    expect(h.doc(b).status).toBe('idle')
  })

  it("says in the finished push that the Task's next queued Turn waits for a slot", async () => {
    const h = await harness({ script: gatedByPrompt })
    commitConfig(h, { limits: { maxActiveTurns: 1 } })
    const s = await session(h)
    const a = (await s.m.call('launch', { title: 'Task A', prompt: 'a1' })) as { task: string }
    await vi.waitFor(() => expect(h.doc(a.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await s.m.call('send', { task: a.task, prompt: 'a2' })
    const b = await h.launch({ title: 'Task B', prompt: 'b1' })
    await vi.waitFor(() => expect(h.doc(b.task).status).toBe('awaiting-slot'), WAIT)

    h.fake().release('a1')
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(1), WAIT)
    const push = s.inbox.contents()[0]!
    expect(push).toContain("\nNext: queued turn 2 waits for a slot (the repo's Active Turn cap is reached).\n")
    expect(push.split('\n').at(-1)).toBe(`→ status(task=${a.task}) to watch · queue(task=${a.task}, drop=<item>|"all") to drop it`)
    expect(h.doc(a.task)).toMatchObject({ status: 'awaiting-slot', queue: { items: [{ id: 'q1' }] } })
  })
})

/** 14:05 local time on the ManualClock's first day, as Codex's unix-seconds `resetsAt`. */
const RESETS = new Date(2026, 0, 1, 14, 5)
const resetsAtS = Math.floor(RESETS.getTime() / 1000)

function rateLimits(primary: { usedPercent: number; windowDurationMins: number; resetsAt: number } | null, secondary: typeof primary = null) {
  return {
    limitId: 'codex',
    limitName: null,
    normalModelSlug: null,
    primary,
    secondary,
    credits: null,
    individualLimit: null,
    spendControlReached: null,
    planType: null,
    rateLimitReachedType: null,
  } as const
}

describe('limits', () => {
  it('fails a usageLimitExceeded Turn as usage-limit with its reset time, holds the queue and never retries it', async () => {
    const script = defineScript({
      async onTurn(turn) {
        if (turn.turnIndex > 0) return
        await turn.waitFor('hit')
        await turn.notify({
          method: 'account/rateLimits/updated',
          params: { rateLimits: rateLimits({ usedPercent: 100, windowDurationMins: 300, resetsAt: resetsAtS }) as never },
        })
        return turn.fail('usageLimitExceeded', "You've hit your usage limit. Try again at 2:05 PM.")
      },
    })
    const h = await harness({ script })
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })) as { task: string }
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await s.m.call('send', { task, prompt: 'Then document it.' })
    h.fake().release('hit')

    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(1), WAIT)
    expect(s.inbox.contents()[0]).toContain("turn 1 failed (usage limit, resets 14:05): You've hit your usage limit. Try again at 2:05 PM. · ")
    expect(h.doc(task).turns[0]).toMatchObject({ outcome: 'failed', failureCause: 'usage-limit', resetsAt: RESETS.toISOString() })
    expect(h.doc(task)).toMatchObject({ status: 'idle', queue: { held: { reason: 'failed', atTurn: 1 }, items: [{ id: 'q1' }] } })
    expect(started(h)).toHaveLength(1)

    // Results warn until the reset; status() shows the usage header.
    const resumed = (await s.m.call('queue', { task, resume: true })) as { warnings?: string[] }
    expect(resumed.warnings).toEqual(['codex usage limit reached until 14:05'])
    expect(((await s.m.call('status', {})) as { usage?: string }).usage).toBe('codex usage: 5h 100% (resets 14:05)')
  })

  it('maps rateLimitExceeded to failed (rate limit), showing Progress retrying while Codex retries', async () => {
    const script = defineScript({
      async onTurn(turn) {
        await turn.retryableError('rateLimitExceeded', 'Reconnecting... 1/5')
        await turn.waitFor('give-up')
        return turn.fail('rateLimitExceeded', 'Rate limit reached.')
      },
    })
    const h = await harness({ script })
    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(async () => expect((await h.status(task)).progress?.retrying).toBe('attempt 1/5 (rate limit)'), WAIT)
    h.fake().release('give-up')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    expect(h.doc(task).turns[0]).toMatchObject({ outcome: 'failed', failureCause: 'rate-limit' })
    expect(h.doc(task).turns[0]!.resetsAt).toBeUndefined()
  })
})

describe('the usage display', () => {
  const read = (primary: Parameters<typeof rateLimits>[0], secondary: Parameters<typeof rateLimits>[1] = null) => ({
    ordinaryUsageAllowed: true,
    rateLimits: rateLimits(primary, secondary),
    rateLimitsByLimitId: null,
    rateLimitResetCredits: null,
    accountId: null,
    rateLimitUpsell: null,
  })

  it('reads usage when it connects, warns on launch at 90%, and shows the header in status() and ccscx list', async () => {
    // Far enough ahead to be in the future for the CLI's real clock too, so it reads as a weekday.
    const far = new Date(2030, 0, 1, 14, 5)
    const day = far.toLocaleDateString('en-US', { weekday: 'short' })
    const h = await harness({ fake: { rateLimits: read({ usedPercent: 92.2, windowDurationMins: 300, resetsAt: far.getTime() / 1000 }) as never } })
    const r = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    expect(r.warnings).toContain(`codex usage at 92% of the 5h window (resets ${day})`)
    const sent = h.fake().wire.find((w) => w.dir === 'in' && (w.msg as { method?: string }).method === 'account/rateLimits/read')
    expect((sent?.msg as { params?: unknown } | undefined)?.params).toEqual({ excludeResetCreditDetails: true })

    expect(((await h.client.request('status', {})) as { usage?: string }).usage).toBe(`codex usage: 5h 92% (resets ${day})`)
    // The snapshot is in $CCSCX_HOME, so the CLI finds it with no Supervisor running too.
    await h.close()
    cleanups.length = 0
    const list = await cli(h.fx.env, ['list', '-C', h.fx.repoDir])
    expect(list.stdout.split('\n')[0]).toBe(`codex usage: 5h 92% (resets ${day})`)
  })

  it('omits the header and the warnings under API-key auth', async () => {
    const h = await harness({ fake: { rateLimits: 'api-key' } })
    const r = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    expect(r.warnings ?? []).not.toContainEqual(expect.stringMatching(/usage/))
    expect(await h.client.request('status', {})).not.toHaveProperty('usage')
  })
})

describe('verbose status', () => {
  it('adds the Task-wide diff stat (first 50 files), the full current-Turn file list and the last few items; plain status caps the files', async () => {
    const diff = Array.from({ length: 20 }, (_, i) => `diff --git a/f${i}.txt b/f${i}.txt\n--- a/f${i}.txt\n+++ b/f${i}.txt\n@@ -0,0 +1 @@\n+x`).join('\n')
    const script = defineScript({
      async onTurn(turn) {
        if (turn.turnIndex === 0) {
          for (let i = 0; i < 52; i++) writeFileSync(join(turn.cwd, `n${String(i).padStart(2, '0')}.txt`), 'one\n')
          await turn.message('Wrote 52 files.', 'final_answer')
          return
        }
        await turn.command('npm test', { output: 'ok', exitCode: 0 })
        await turn.message('Looking at the tests now.', 'commentary')
        await turn.notify({ method: 'turn/diff/updated', params: { threadId: turn.threadId, turnId: turn.turnId, diff } })
        await turn.waitFor('done')
      },
    })
    const h = await harness({ script })
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Many files', prompt: 'Write them.' })) as { task: string }
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    await s.m.call('send', { task, prompt: 'Now test.' })
    await vi.waitFor(async () => expect(((await s.m.call('status', { task })) as { filesTouched?: string[] }).filesTouched).toBeDefined(), WAIT)

    const plain = (await s.m.call('status', { task })) as Record<string, any>
    expect(plain.filesTouched).toHaveLength(16)
    expect(plain.filesTouched[15]).toBe('…and 5 more (+5 −0 total)')
    expect(plain).not.toHaveProperty('diffStat')
    expect(plain).not.toHaveProperty('recentItems')

    const verbose = (await s.m.call('status', { task, verbose: true })) as Record<string, any>
    expect(verbose.filesTouched).toHaveLength(20)
    expect(verbose.diffStat).toHaveLength(51)
    expect(verbose.diffStat[0]).toBe('n00.txt (+1 −0)')
    expect(verbose.diffStat[50]).toBe('…and 2 more (+2 −0 total)')
    expect(verbose.recentItems).toEqual(['command: npm test (exit 0)', 'commentary: Looking at the tests now.'])
    h.fake().release('done')
  })
})
