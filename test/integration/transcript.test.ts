import { EventEmitter } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerNotification } from '../../src/codex/protocol'
import { run } from '../../src/dispatch'
import type { TranscriptFrame } from '../../src/supervisor/transcript-protocol'
import { defineScript, type FakeTurn, type ItemPayload } from '../fake-app-server/script'
import { cli } from '../helpers/cli'
import { git, tempDir } from '../helpers/git'
import { startTestSupervisor } from '../helpers/supervisor'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const WAIT = { timeout: 15_000, interval: 10 }

async function harness(opts: Parameters<typeof taskHarness>[0] = {}): Promise<TaskHarness> {
  const harness = await taskHarness(opts)
  cleanups.push(() => harness.close())
  return harness
}

function follow(harness: TaskHarness, task: string, pauseAfter?: (frame: TranscriptFrame) => boolean) {
  const controller = new AbortController()
  const events = new EventEmitter()
  let stdout = ''
  let stderr = ''
  const output = {
    write(text: string) {
      stdout += text
      return !pauseAfter?.(JSON.parse(text) as TranscriptFrame)
    },
    once: events.once.bind(events),
  }
  const done = run(['transcript', task, '--follow', '--json', '-C', harness.fx.repoDir], {
    env: harness.fx.env,
    signal: controller.signal,
    stdout: output,
    stderr: { write: (text) => (stderr += text) },
  }).then((code) => ({ code, stderr }))
  cleanups.push(async () => {
    controller.abort()
    await done
  })
  const frames = () => parseFrames(stdout)
  const live = () => vi.waitFor(() => expect(frames()).toContainEqual(expect.objectContaining({ type: 'live' })), WAIT)
  return { done, frames, live, resume: () => events.emit('drain') }
}

const parseFrames = (text: string): TranscriptFrame[] => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
const firstTurnRunning = (harness: TaskHarness, task: string) => vi.waitFor(() => {
  expect(harness.doc(task)).toMatchObject({
    status: 'running',
    turns: [{ n: 1, codexTurnId: expect.any(String) }],
  })
}, WAIT)
const idle = (harness: TaskHarness, task: string, turn: number, wait = WAIT) => vi.waitFor(() => {
  expect(harness.doc(task)).toMatchObject({ status: 'idle' })
  expect(harness.doc(task).turns.at(-1)).toMatchObject({ n: turn, outcome: 'completed' })
}, wait)

function golden(name: string, frames: TranscriptFrame[]) {
  const ids = new Map<string, string>()
  const normalized = frames.map((frame) => {
    if (frame.type === 'hello') return { ...frame, task: '<task>' }
    if (frame.type === 'item' && frame.kind === 'turn') {
      return {
        ...frame,
        startedAt: '<time>',
        endedAt: frame.endedAt && '<time>',
        preTurnCommit: frame.preTurnCommit && '<sha>',
        commit: frame.commit && '<sha>',
      }
    }
    if (frame.type !== 'item' && frame.type !== 'append') return frame
    if (frame.type === 'item' && frame.kind === 'ask') {
      if (!ids.has(frame.id)) ids.set(frame.id, `ask:<item-${ids.size + 1}>`)
      return { ...frame, id: ids.get(frame.id) }
    }
    if (frame.type === 'item' && ['notify', 'steer', 'plan'].includes(frame.kind)) return frame
    if (!ids.has(frame.id)) ids.set(frame.id, `<item-${ids.size + 1}>`)
    return { ...frame, id: ids.get(frame.id), ...(frame.type === 'item' && frame.kind === 'command' ? { cwd: '<cwd>' } : {}) }
  })
  expect(normalized).toEqual(parseFrames(readFileSync(new URL(`../golden/transcript/${name}.ndjson`, import.meta.url), 'utf8')))
}

describe('ccscx transcript --follow --json', () => {
  it('reports an older Supervisor that is still serving active Turns without transcript support', async () => {
    const fixture = await harness()
    const { task } = await fixture.launch({ title: 'Saved Task', prompt: 'Finish.' })
    await idle(fixture, task, 1)
    await fixture.sup.stop('shutdown')
    const { sup: old } = await startTestSupervisor(fixture.fx, { version: '0.0.1', activeTurns: () => 1 })
    cleanups.push(async () => { await old.stop('shutdown') })

    const stream = follow(fixture, task)
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    expect(stream.frames()).toEqual([{ type: 'unavailable', seq: 1, reason: 'supervisor-outdated' }])
  })

  it('prints an error frame before exiting non-zero for an unknown Task', async () => {
    const fixture = await harness()
    const stream = follow(fixture, 'missing')
    expect(await stream.done).toEqual({ code: 1, stderr: '' })
    expect(stream.frames()).toEqual([
      { type: 'error', seq: 1, code: 'unknown-task', message: 'no Task "missing" in this repo' },
    ])
  })

  it('prints the Supervisor’s backfill error once and exits non-zero', async () => {
    const fixture = await harness({ fake: {
      beforeRequest(method) {
        if (method === 'thread/items/list') throw new Error('Saved items could not be read')
      },
    } })
    const { task } = await fixture.launch({ title: 'Backfill failure', prompt: 'Finish.' })
    await idle(fixture, task, 1)

    const stream = follow(fixture, task)
    expect(await stream.done).toEqual({ code: 1, stderr: '' })
    expect(stream.frames()).toEqual([
      { type: 'hello', seq: 1, v: 1, task },
      { type: 'error', seq: 2, code: 'transcript-backfill', message: expect.stringContaining('Saved items could not be read') },
    ])
  })

  it('backfills the last three finished Turns oldest first and pages saved items', async () => {
    const fixture = await harness({ script: defineScript({
      async onTurn(turn) {
        if (turn.turnIndex === 3) {
          for (let index = 0; index < 26; index++) await turn.message(`Saved ${index}.`)
        }
        await turn.message(`Done ${turn.turnIndex + 1}.`, 'final_answer')
      },
    }) })
    const { task } = await fixture.launch({ title: 'Saved Turns', prompt: 'First.' })
    await idle(fixture, task, 1)
    for (const number of [2, 3, 4]) {
      await fixture.client.request('send', { task, prompt: `Turn ${number}.` })
      await idle(fixture, task, number)
    }
    await fixture.client.request('cleanup', { task })

    const { stdout, code, stderr } = await cli(fixture.fx.env, ['transcript', task, '--follow', '--json'], { cwd: fixture.fx.repoDir })
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    const frames = parseFrames(stdout)
    expect(frames[0]).toEqual({ type: 'hello', seq: 1, v: 1, task })
    expect(frames.filter((frame) => frame.type === 'item' && frame.kind === 'turn').map((frame) => frame.turn)).toEqual([2, 3, 4])
    expect(frames.flatMap((frame) => frame.type === 'item' && frame.kind === 'message' ? [frame.text] : [])).toEqual([
      'Done 2.', 'Done 3.', ...Array.from({ length: 26 }, (_, index) => `Saved ${index}.`), 'Done 4.',
    ])
    expect(frames.at(-1)).toMatchObject({ type: 'end', reason: 'cleaned-up' })
  }, 120_000)

  it('streams Codex item kinds, then stays open for a follow-up and ends on cleanup', async () => {
    const fixture = await harness({ script: defineScript({
      async onTurn(turn) {
        if (turn.turnIndex === 0) {
          await turn.waitFor('go')
          await turn.streamReasoning(['Checking ', 'the tests.'])
          await turn.plan([{ step: 'Run checks', status: 'inProgress' }])
          await turn.item({ type: 'plan', text: 'Not the live checklist.' })
          await turn.streamMessage(['Checking ', 'now.'])
          await turn.streamCommand('npm test', ['one\n', 'two\n'], { exitCode: 1 })
          await turn.fileChange([
            { path: 'result.txt', kind: { type: 'add' }, diff: '--- /dev/null\n+++ result.txt\n@@ -0,0 +1 @@\n+done\n' },
            { path: 'old.txt', kind: { type: 'delete' }, diff: '--- old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n' },
          ])
          await turn.item({ type: 'webSearch', query: 'test\nrunner', action: null, results: null })
          await turn.item({ type: 'contextCompaction' })
          await turn.item({ type: 'futureAction' } as unknown as ItemPayload)
          await turn.plan([{ step: 'Run checks', status: 'completed' }])
          const { threadId, turnId } = turn
          await turn.notify({ method: 'turn/diff/updated', params: { threadId, turnId, diff: 'diff --git a/result.txt b/result.txt\n' } })
          const usage = { totalTokens: 100, inputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }
          await turn.notify({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: usage, last: usage, modelContextWindow: 1000 } } })
          writeFileSync(join(turn.cwd, 'result.txt'), 'done\n')
        }
        await turn.message(`Done ${turn.turnIndex + 1}.`, 'final_answer')
      },
    }) })
    const { task } = await fixture.launch({ title: 'Stream output', prompt: 'Run checks.' })
    await firstTurnRunning(fixture, task)
    const stream = follow(fixture, task)
    await stream.live()
    fixture.fake().release('go')
    await idle(fixture, task, 1)
    writeFileSync(join(fixture.doc(task).worktree.path, 'manual.txt'), 'manual edit\n')
    await fixture.client.request('send', { task, prompt: 'Again.' })
    await idle(fixture, task, 2)
    await fixture.client.request('cleanup', { task, force: true })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    const frames = stream.frames()
    expect(frames).toContainEqual(expect.objectContaining({ kind: 'turn', turn: 1, commit: fixture.doc(task).turns[0]!.commit }))
    expect(fixture.doc(task).turns[0]!.commit).toMatch(/^[a-f0-9]{40}$/)
    expect(fixture.doc(task).turns[1]!.preTurnCommit).toMatch(/^[a-f0-9]{40}$/)
    const replay = frames.flatMap((frame) => frame.type === 'item' || frame.type === 'append' ? [frame.id] : [])
    const saved = follow(fixture, task)
    expect(await saved.done).toEqual({ code: 0, stderr: '' })
    for (const frame of saved.frames()) {
      if (frame.type === 'item') expect(replay).toContain(frame.id)
    }
    golden('live', frames)
    golden('backfill', saved.frames())
  })

  it('updates an Ask in place with its reply and actor, and interleaves Notifies and delivered Steers', async () => {
    let readyForSteer = false
    const fixture = await harness({
      script: defineScript({
        async onTurn(turn) {
          if (turn.turnIndex === 0) {
            await turn.waitFor('go')
            await turn.message('Before the Ask.')
            await turn.callTool('ask', { question: 'Which option?' })
            await turn.message('After the reply.')
            await turn.callTool('notify', { message: 'Checked the options.' })
            await turn.callTool('notify', { message: 'Review the decision.', needsPlanner: true })
            readyForSteer = true
            await turn.waitFor('steer')
            expect(await turn.nextSteer()).toBe('Use the fallback.')
          }
          await turn.message(`Done ${turn.turnIndex + 1}.`, 'final_answer')
        },
      }),
    })
    const { task } = await fixture.launch({ title: 'Exchange messages', prompt: 'Start.' })
    await firstTurnRunning(fixture, task)
    const stream = follow(fixture, task)
    await stream.live()
    fixture.fake().release('go')
    await vi.waitFor(() => expect(stream.frames()).toContainEqual(expect.objectContaining({ kind: 'ask', reply: null, repliedBy: null })), WAIT)
    const ask = fixture.doc(task).asks[0]!
    expect(stream.frames()).toContainEqual(expect.objectContaining({ id: `ask:${ask.id}`, question: 'Which option?' }))
    expect((await cli(fixture.fx.env, ['reply', '-C', fixture.fx.repoDir, task, 'Use the default.'])).stderr).toBe('')
    await vi.waitFor(() => expect(readyForSteer).toBe(true), WAIT)
    await vi.waitFor(() => expect(stream.frames()).toContainEqual(expect.objectContaining({ kind: 'notify', id: 'notify:1:1' })), WAIT)
    expect(await fixture.client.request('steer', { task, text: 'Use the fallback.' })).toMatchObject({ delivered: 'steered', turn: 1 })
    fixture.fake().release('steer')
    await idle(fixture, task, 1)
    expect(await fixture.client.request('steer', { task, text: 'Review it again.' })).toMatchObject({ delivered: 'follow-up-turn', turn: 2 })
    await idle(fixture, task, 2)
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    golden('exchanges-live', stream.frames())

    const saved = follow(fixture, task)
    expect(await saved.done).toEqual({ code: 0, stderr: '' })
    golden('exchanges-backfill', saved.frames())
  })

  it.each([
    { kind: 'reasoning', emit: (turn: FakeTurn) => turn.streamReasoning(['One ', 'summary.']), fields: { summary: 'One summary.' } },
    { kind: 'fileChange', emit: (turn: FakeTurn) => turn.fileChange([{ path: 'demo', kind: { type: 'add' }, diff: '+content\n' }]),
      fields: { changes: [{ path: 'demo', kind: { type: 'add' }, diff: '+content\n' }] } },
    { kind: 'other', emit: (turn: FakeTurn) => turn.item({ type: 'futureAction' } as unknown as ItemPayload), fields: { label: 'future action' } },
    { kind: 'notify', emit: (turn: FakeTurn) => turn.callTool('notify', { message: 'x'.repeat(2_001) }),
      fields: { id: 'notify:1:0', message: 'x'.repeat(1_999) + '…' } },
  ])('streams and backfills $kind', async ({ kind, emit, fields }) => {
    const fixture = await harness({ script: defineScript({
      async onTurn(turn) {
        await turn.waitFor('emit')
        await emit(turn)
        await turn.message('Done.', 'final_answer')
      },
    }) })
    const { task } = await fixture.launch({ title: 'Emit an item', prompt: 'Start.' })
    await firstTurnRunning(fixture, task)
    const stream = follow(fixture, task)
    await stream.live()
    fixture.fake().release('emit')
    await idle(fixture, task, 1)
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    const live = stream.frames().filter((frame) => frame.type === 'item' && frame.kind === kind).at(-1)
    expect(live).toMatchObject({ kind, ...fields })
    const saved = follow(fixture, task)
    expect(await saved.done).toEqual({ code: 0, stderr: '' })
    expect(saved.frames().filter((frame) => frame.type === 'item' && frame.kind === kind))
      .toEqual([expect.objectContaining({ kind, id: live && 'id' in live ? live.id : undefined, ...fields })])
  })

  it('persists a Steer before sending it but never shows one that misses its Turn', async () => {
    let steerRequested = false
    let releaseSteer!: () => void
    const blocked = new Promise<void>((resolve) => (releaseSteer = resolve))
    const fixture = await harness({
      fake: { beforeRequest(method) {
        if (method !== 'turn/steer') return
        steerRequested = true
        return blocked
      } },
      script: defineScript({
        async onTurn(turn) {
          if (turn.turnIndex === 0) await turn.waitFor('finish original Turn')
          await turn.message('Done.', 'final_answer')
        },
      }),
    })
    const { task } = await fixture.launch({ title: 'Late Steer', prompt: 'Start.' })
    await firstTurnRunning(fixture, task)
    const first = follow(fixture, task)
    await first.live()
    const text = 'Review again.'
    const steering = fixture.client.request('steer', { task, text })
    let joining: ReturnType<typeof follow>
    try {
      await vi.waitFor(() => expect(steerRequested).toBe(true), WAIT)
      expect(fixture.doc(task).turns[0]!.steers).toMatchObject([{ text, by: 'owner' }])
      joining = follow(fixture, task)
      await joining.live()
      fixture.fake().release('finish original Turn')
      await idle(fixture, task, 1)
    } finally {
      releaseSteer()
    }
    expect(await steering).toMatchObject({ delivered: 'follow-up-turn', turn: 2 })
    await idle(fixture, task, 2)
    expect(fixture.doc(task).turns[0]!.steers).toEqual([])
    await fixture.client.request('cleanup', { task })
    for (const stream of [first, joining, follow(fixture, task)]) {
      expect(await stream.done).toEqual({ code: 0, stderr: '' })
      expect(stream.frames()).not.toContainEqual(expect.objectContaining({ kind: 'steer' }))
      expect(stream.frames()).toContainEqual(expect.objectContaining({ kind: 'turn', turnKind: 'late-steer', prompt: text }))
    }
  })

  it('sends only the latest checklist to a reader joining a live Turn', async () => {
    const fixture = await harness({ script: defineScript({
      async onTurn(turn) {
        await turn.waitFor('plan')
        await turn.plan([{ step: 'Check', status: 'pending' }])
        await turn.plan([{ step: 'Check', status: 'inProgress' }])
        await turn.waitFor('finish')
        await turn.plan([{ step: 'Check', status: 'completed' }])
        await turn.message('Done.', 'final_answer')
      },
    }) })
    const { task } = await fixture.launch({ title: 'Checklist', prompt: 'Start.' })
    await firstTurnRunning(fixture, task)
    const first = follow(fixture, task)
    await first.live()
    fixture.fake().release('plan')
    const check = (status: string) => expect.objectContaining({ kind: 'plan', id: 'plan:1', steps: [{ step: 'Check', status }] })
    await vi.waitFor(() => expect(first.frames()).toContainEqual(check('inProgress')), WAIT)
    const joined = follow(fixture, task)
    await vi.waitFor(() => expect(joined.frames().filter((frame) => frame.type === 'item' && frame.kind === 'plan')).toEqual([check('inProgress')]), WAIT)
    expect(joined.frames().findIndex((frame) => frame.type === 'live'))
      .toBeLessThan(joined.frames().findIndex((frame) => frame.type === 'item' && frame.kind === 'plan'))
    fixture.fake().release('finish')
    await idle(fixture, task, 1)
    await fixture.client.request('cleanup', { task })
    expect(await joined.done).toEqual({ code: 0, stderr: '' })
    expect(joined.frames().filter((frame) => frame.type === 'item' && frame.kind === 'plan')).toEqual([check('inProgress'), check('completed')])
  })

  it('keeps an Ask and owner reply ahead of Codex’s answer when they arrive during backfill', async () => {
    let reading = false
    let finishRead!: () => void
    const read = new Promise<void>((resolve) => (finishRead = resolve))
    const fixture = await harness({
      fake: { beforeRequest(method) {
        if (method !== 'thread/items/list') return
        reading = true
        return read
      } },
      script: defineScript({
        async onTurn(turn) {
          await turn.waitFor('ask')
          await turn.callTool('ask', { question: 'Continue?' })
          await turn.message('Continuing.', 'final_answer')
        },
      }),
    })
    const { task } = await fixture.launch({ title: 'Ask during backfill', prompt: 'Start.' })
    await firstTurnRunning(fixture, task)
    const stream = follow(fixture, task)
    try {
      await vi.waitFor(() => expect(reading).toBe(true), WAIT)
      fixture.fake().release('ask')
      await vi.waitFor(() => expect(fixture.doc(task).status).toBe('awaiting-reply'), WAIT)
      await fixture.client.request('reply', { task, text: 'Yes.' })
      await idle(fixture, task, 1)
    } finally {
      finishRead()
    }
    await stream.live()
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    const id = `ask:${fixture.doc(task).asks[0]!.id}`
    expect(stream.frames().slice(2, -1)).toEqual([
      expect.objectContaining({ type: 'live' }),
      expect.objectContaining({ kind: 'ask', id, reply: null, repliedBy: null }),
      expect.objectContaining({ kind: 'ask', id, reply: 'Yes.', repliedBy: 'owner' }),
      expect.objectContaining({ kind: 'message', text: 'Continuing.' }),
      expect.objectContaining({ kind: 'message', text: 'Continuing.' }),
      expect.objectContaining({ kind: 'turn', outcome: 'completed' }),
    ])
  })

  it('joins mid-Turn: finishes a saved command once and keeps an in-flight message prefix', async () => {
    let commandStarted = false
    let messageStarted = false
    let requestStarted = false
    let finishRead!: () => void
    const read = new Promise<void>((resolve) => (finishRead = resolve))
    const fixture = await harness({
      fake: { beforeRequest(method) {
        if (method !== 'thread/items/list') return
        requestStarted = true
        return read
      } },
      script: defineScript({
        async onTurn(turn) {
          await turn.streamCommand('check', (async function* () {
            yield 'before\n'
            commandStarted = true
            await turn.waitFor('finish command')
            yield 'during\n'
          })())
          await turn.streamMessage((async function* () {
            yield 'during '
            messageStarted = true
            await turn.waitFor('finish message')
            yield 'after'
          })(), 'final_answer')
        },
      }),
    })
    const { task } = await fixture.launch({ title: 'Join live', prompt: 'Check.' })
    await firstTurnRunning(fixture, task)
    await vi.waitFor(() => expect(commandStarted).toBe(true), WAIT)
    const stream = follow(fixture, task)
    try {
      await vi.waitFor(() => expect(requestStarted).toBe(true), WAIT)
      fixture.fake().release('finish command')
      await vi.waitFor(() => expect(messageStarted).toBe(true), WAIT)
    } finally {
      finishRead()
    }
    await stream.live()
    fixture.fake().release('finish message')
    await idle(fixture, task, 1)
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    const output = stream.frames().filter((frame) => frame.type === 'append' || (frame.type === 'item' && frame.kind !== 'turn'))
    const [command, message, append, completed] = output
    expect(output).toHaveLength(4)
    expect(command).toMatchObject({ kind: 'command', status: 'completed', output: 'before\nduring\n' })
    expect(command!.seq).toBeLessThan(stream.frames().find((frame) => frame.type === 'live')!.seq)
    expect(message).toMatchObject({ kind: 'message', text: '' })
    expect(append).toMatchObject({ type: 'append', field: 'text', text: 'during after' })
    expect(completed).toMatchObject({ kind: 'message', text: 'during after' })
  })

  it('backfills the prefix of an item already streaming when the reader opens', async () => {
    let prefixReceived = false
    const fixture = await harness({
      wireTap: () => (direction, message) => {
        if (direction === 'in' && 'method' in message && message.method === 'item/agentMessage/delta') prefixReceived = true
      },
      script: defineScript({
        async onTurn(turn) {
          await turn.streamMessage((async function* () {
            yield 'Already '
            await turn.waitFor('finish')
            yield 'open.'
          })(), 'final_answer')
        },
      }),
    })
    const { task } = await fixture.launch({ title: 'Partly written', prompt: 'Start.' })
    await firstTurnRunning(fixture, task)
    await vi.waitFor(() => expect(prefixReceived).toBe(true), WAIT)
    const stream = follow(fixture, task)
    await stream.live()
    expect(stream.frames().slice(2, -1)).toEqual([expect.objectContaining({ kind: 'message', text: 'Already ' })])
    fixture.fake().release('finish')
    await idle(fixture, task, 1)
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    expect(stream.frames().filter((frame) => frame.type === 'append')).toEqual([expect.objectContaining({ text: 'open.' })])
  })

  it('reads completed items from Codex rather than retaining their live bodies without a reader', async () => {
    let completed = false
    const fixture = await harness({
      wireTap: () => (direction, message) => {
        if (direction === 'in' && 'method' in message && message.method === 'item/completed'
          && (message.params as { item?: { id: string } })?.item?.id === 'live-only') completed = true
      },
      script: defineScript({ async onTurn(turn) {
        await turn.message('Saved during the Turn.')
        await turn.notify({ method: 'item/completed', params: {
          threadId: turn.threadId, turnId: turn.turnId, completedAtMs: 2,
          item: { type: 'agentMessage', id: 'live-only', text: 'Live only.', phase: null, memoryCitation: null, delivery: null, questions: null },
        } })
        await turn.waitFor('finish')
      } }),
    })
    const { task } = await fixture.launch({ title: 'Backfill running', prompt: 'Start.' })
    await firstTurnRunning(fixture, task)
    await vi.waitFor(() => expect(completed).toBe(true), WAIT)
    const stream = follow(fixture, task)
    await stream.live()
    expect(stream.frames().filter((frame) => frame.type === 'item' && frame.kind === 'message')).toEqual([
      expect.objectContaining({ text: 'Saved during the Turn.' }),
    ])
    fixture.fake().release('finish')
    await idle(fixture, task, 1)
  })

  it('deduplicates a completed notification that arrives just after its saved snapshot and live', async () => {
    let delayed: ServerNotification | undefined
    const fixture = await harness({
      fake: { dropNotification(notification) {
        if (delayed || notification.method !== 'item/completed' || notification.params.item.type !== 'agentMessage') return false
        delayed = notification
        return true
      } },
      script: defineScript({
        async onTurn(turn) {
          await turn.streamMessage(['Saved first.'], 'final_answer')
          await turn.waitFor('notify completion')
          await turn.notify(delayed!)
        },
      }),
    })
    const { task } = await fixture.launch({ title: 'Late completion', prompt: 'Start.' })
    await firstTurnRunning(fixture, task)
    await vi.waitFor(() => expect(delayed).toBeDefined(), WAIT)
    const stream = follow(fixture, task)
    await stream.live()
    const savedMessage = expect.objectContaining({ kind: 'message', text: 'Saved first.' })
    expect(stream.frames().slice(0, -1)).toContainEqual(savedMessage)
    fixture.fake().release('notify completion')
    await idle(fixture, task, 1)
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    expect(stream.frames().filter((frame) => frame.type === 'item' && frame.kind === 'message')).toEqual([savedMessage])
  })

  it('starts the app-server to read an unloaded idle Task without resuming it', async () => {
    const methods: string[] = []
    const fixture = await harness({ fake: {
      stateDir: tempDir(),
      beforeRequest(method) { methods.push(method) },
    } })
    const { task } = await fixture.launch({ title: 'Unloaded', prompt: 'Finish.' })
    await idle(fixture, task, 1)
    await fixture.fake().close()
    await vi.waitFor(() => expect(fixture.tasks.appServer.current()).toBeNull(), WAIT)
    methods.length = 0
    const before = fixture.doc(task)
    const stream = follow(fixture, task)
    await stream.live()
    expect(fixture.launches()).toBe(2)
    expect(methods).not.toContain('thread/resume')
    expect(stream.frames()).toContainEqual(expect.objectContaining({ kind: 'message', text: 'Done.' }))
    expect(fixture.doc(task)).toEqual(before)
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
  })

  it('ends successfully for a Task that failed before starting Codex', async () => {
    const fixture = await harness()
    writeFileSync(join(fixture.fx.repoDir, '.ccscx.json'), JSON.stringify({ setup: { command: 'exit 3' } }))
    git(fixture.fx.repoDir, 'add', '.ccscx.json')
    git(fixture.fx.repoDir, 'commit', '-q', '-m', 'broken setup')
    const { task } = await fixture.launch({ title: 'Failed setup', prompt: 'Do it.' })
    await vi.waitFor(() => expect(fixture.doc(task).status).toBe('failed'), WAIT)
    const stream = follow(fixture, task)
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    expect(stream.frames()).toEqual([
      { type: 'hello', seq: 1, v: 1, task },
      { type: 'live', seq: 2 },
      { type: 'end', seq: 3, reason: 'failed' },
    ])
  })

  it('batches a command flood at 100 ms and caps both streaming and saved output', async () => {
    const small = ['first ', ...Array.from({ length: 256 }, () => 'x'), '\n']
    const big = '\n' + '💡'.repeat(16385)
    const suffix = '!\n'
    let deltas = 0
    const fixture = await harness({
      wireTap: () => (direction, message) => {
        if (direction === 'in' && 'method' in message && message.method === 'item/commandExecution/outputDelta') deltas++
      },
      script: defineScript({ async onTurn(turn) {
        await turn.waitFor('start')
        await turn.streamCommand('print', (async function* () {
          yield* small
          await turn.waitFor('roll over')
          yield big
          yield suffix
          await turn.waitFor('complete')
        })())
      } }),
    })
    const { task } = await fixture.launch({ title: 'Output cap', prompt: 'Print.' })
    await firstTurnRunning(fixture, task)
    const stream = follow(fixture, task)
    await stream.live()
    fixture.fake().release('start')
    await vi.waitFor(() => expect(deltas).toBe(small.length), WAIT)
    fixture.clock.advance(99)
    expect(stream.frames().filter((frame) => frame.type === 'append')).toEqual([])
    fixture.clock.advance(1)
    await vi.waitFor(() => expect(stream.frames().filter((frame) => frame.type === 'append')).toEqual([
      expect.objectContaining({ field: 'output', text: small.join('') }),
    ]), WAIT)

    const output = '💡'.repeat(16383) + suffix
    const outputBytesCut = Buffer.byteLength(small.join('') + big + suffix) - Buffer.byteLength(output)
    fixture.fake().release('roll over')
    await vi.waitFor(() => expect(deltas).toBe(small.length + 2), WAIT)
    fixture.clock.advance(100)
    await vi.waitFor(() => expect(stream.frames().filter((frame) => frame.type === 'item' && frame.kind === 'command')).toEqual([
      expect.objectContaining({ status: 'inProgress', output: '', outputLinesCut: 0 }),
      expect.objectContaining({ status: 'inProgress', output, outputBytesCut, outputLinesCut: 2 }),
    ]), WAIT)
    fixture.fake().release('complete')
    await idle(fixture, task, 1)
    await vi.waitFor(() => expect(stream.frames()).toContainEqual(expect.objectContaining({
      type: 'item', kind: 'command', status: 'completed', output, outputBytesCut, outputLinesCut: 2,
    })), WAIT)

    const saved = follow(fixture, task)
    await saved.live()
    const command = saved.frames().find((frame) => frame.type === 'item' && frame.kind === 'command')
    expect(command).toMatchObject({ status: 'completed', outputBytesCut: 0, outputLinesCut: 0 })
    if (command?.type !== 'item' || command.kind !== 'command') throw new Error('missing command')
    expect(command.output.startsWith(small.join(''))).toBe(true)
    expect(command.output).toContain('... command output truncated for persistence ...')
    expect(command.output.endsWith('💡' + suffix)).toBe(true)
    expect(Buffer.byteLength(command.output)).toBeLessThanOrEqual(65536)
  })

  it('marks overflow for a stalled reader and heals with the completed command', async () => {
    const batches = 24
    const chunk = '\0'.repeat(65536)
    let deltas = 0
    const fixture = await harness({
      wireTap: () => (direction, message) => {
        if (direction === 'in' && 'method' in message && message.method === 'item/commandExecution/outputDelta') deltas++
      },
      script: defineScript({ async onTurn(turn) {
        await turn.waitFor('start')
        await turn.streamCommand('flood', (async function* () {
          for (let index = 0; index < batches; index++) {
            await turn.waitFor(`batch ${index}`)
            yield chunk
          }
          await turn.waitFor('complete')
        })())
        await turn.callTool('notify', { message: 'Still here.' })
      } }),
    })
    const { task } = await fixture.launch({ title: 'Stalled reader', prompt: 'Flood.' })
    await firstTurnRunning(fixture, task)
    const stream = follow(fixture, task, (frame) => frame.type === 'item' && frame.kind === 'command' && frame.output === '')
    await stream.live()
    fixture.fake().release('start')
    const id = await vi.waitFor(() => {
      const start = stream.frames().find((frame) => frame.type === 'item' && frame.kind === 'command')
      expect(start).toBeDefined()
      return start && 'id' in start ? start.id : ''
    }, WAIT)
    for (let index = 0; index < batches; index++) {
      fixture.fake().release(`batch ${index}`)
      await vi.waitFor(() => expect(deltas).toBe(index + 1), WAIT)
      fixture.clock.advance(100)
    }
    fixture.fake().release('complete')
    // Ending a Turn that carries 1.5 MB of command output took 5.8 s on a CI runner (4 s locally).
    await idle(fixture, task, 1, { ...WAIT, timeout: 30_000 })
    stream.resume()
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
    const frames = stream.frames()
    const overflow = frames.findIndex((frame) => frame.type === 'overflow')
    expect(overflow).toBeGreaterThan(0)
    expect(frames[overflow]).toMatchObject({ ids: [id] })
    expect(frames.slice(overflow + 1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'item', kind: 'command', id, status: 'completed', output: chunk, outputBytesCut: (batches - 1) * 65536 }),
      expect.objectContaining({ type: 'item', kind: 'notify', message: 'Still here.' }),
      expect.objectContaining({ type: 'item', kind: 'turn', outcome: 'completed' }),
    ]))
  })

  it('reports a failed Turn and its cause without ending the idle Task’s stream', async () => {
    const fixture = await harness({ script: defineScript({
      async onTurn(turn) {
        await turn.waitFor('fail')
        return turn.fail(null, 'Example failure')
      },
    }) })
    const { task } = await fixture.launch({ title: 'Failed Turn', prompt: 'Do it.' })
    await firstTurnRunning(fixture, task)
    const stream = follow(fixture, task)
    await stream.live()
    fixture.fake().release('fail')
    await vi.waitFor(() => expect(stream.frames()).toContainEqual(expect.objectContaining({
      kind: 'turn', turn: 1, outcome: 'failed', failureCause: 'error', failureMessage: 'Example failure', endedAt: expect.any(String),
    })), WAIT)
    expect(stream.frames()).not.toContainEqual(expect.objectContaining({ type: 'end' }))
    await fixture.client.request('cleanup', { task })
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
  })
})
