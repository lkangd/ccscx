import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerNotification } from '../../src/codex/protocol'
import { run } from '../../src/dispatch'
import type { TranscriptFrame } from '../../src/supervisor/transcript-protocol'
import { defineScript } from '../fake-app-server/script'
import { cli } from '../helpers/cli'
import { git, tempDir } from '../helpers/git'
import { startTestSupervisor } from '../helpers/supervisor'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const WAIT = { timeout: 5_000, interval: 10 }

async function harness(opts: Parameters<typeof taskHarness>[0] = {}): Promise<TaskHarness> {
  const harness = await taskHarness(opts)
  cleanups.push(() => harness.close())
  return harness
}

function follow(harness: TaskHarness, task: string) {
  const controller = new AbortController()
  let stdout = ''
  let stderr = ''
  const done = run(['transcript', task, '--follow', '--json', '-C', harness.fx.repoDir], {
    env: harness.fx.env,
    signal: controller.signal,
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  }).then((code) => ({ code, stderr }))
  cleanups.push(async () => {
    controller.abort()
    await done
  })
  const frames = () => parseFrames(stdout)
  const live = () => vi.waitFor(() => expect(frames()).toContainEqual(expect.objectContaining({ type: 'live' })), WAIT)
  return { done, frames, live }
}

const parseFrames = (text: string): TranscriptFrame[] => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
const firstTurnRunning = (harness: TaskHarness, task: string) => vi.waitFor(() => {
  expect(harness.doc(task)).toMatchObject({
    status: 'running',
    turns: [{ n: 1, codexTurnId: expect.any(String) }],
  })
}, WAIT)
const idle = (harness: TaskHarness, task: string, turn: number) => vi.waitFor(() => {
  expect(harness.doc(task)).toMatchObject({ status: 'idle' })
  expect(harness.doc(task).turns.at(-1)).toMatchObject({ n: turn, outcome: 'completed' })
}, WAIT)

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
  }, 60_000)

  it('streams messages and command output, then stays open for a follow-up and ends on cleanup', async () => {
    const fixture = await harness({ script: defineScript({
      async onTurn(turn) {
        if (turn.turnIndex === 0) {
          await turn.waitFor('go')
          await turn.streamReasoning(['Not emitted in this ticket.'])
          await turn.streamMessage(['Checking ', 'now.'])
          await turn.streamCommand('npm test', ['one\n', 'two\n'], { exitCode: 1 })
          await turn.fileChange([{ path: 'result.txt', kind: { type: 'add' }, diff: '+done\n' }])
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
    const [command, message, first, second, completed] = output
    expect(output).toHaveLength(5)
    expect(command).toMatchObject({ kind: 'command', status: 'completed', output: 'before\nduring\n' })
    expect(command!.seq).toBeLessThan(stream.frames().find((frame) => frame.type === 'live')!.seq)
    expect(message).toMatchObject({ kind: 'message', text: '' })
    expect(first).toMatchObject({ type: 'append', field: 'text', text: 'during ' })
    expect(second).toMatchObject({ type: 'append', field: 'text', text: 'after' })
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
