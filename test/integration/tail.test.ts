// `ccscx tail` (spec §2.3, §12): the last events per Task from the Registry, then, with
// `--follow`, the Supervisor's observer stream with progress deltas; `--until-idle` exits when the
// Task leaves `running`.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineScript } from '../fake-app-server/fake'
import { cli } from '../helpers/cli'
import { git } from '../helpers/git'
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

const ccscx = (h: TaskHarness, ...args: string[]) => cli(h.fx.env, [...args, '-C', h.fx.repoDir])

/** `HH:MM:SS <task> <verb> <text>` with the time masked. */
const lines = (out: string) =>
  out
    .trim()
    .split('\n')
    .map((l) => l.replace(/^\d\d:\d\d:\d\d /, 'T '))

describe('tail', () => {
  it('prints a finished Task’s history from the Registry', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await turn.message('Fixed the redirect loop.', 'final_answer')
        },
      }),
    })
    const { task } = await h.launch({ title: 'Fix login', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)

    const r = await ccscx(h, 'tail', task)
    expect(r.code).toBe(0)
    expect(lines(r.stdout)).toEqual([
      `T ${task} launched "Fix login" on ccscx/${task}`,
      `T ${task} started turn 1: Fix the loop.`,
      `T ${task} ended turn 1 completed · no commit · Fixed the redirect loop`,
    ])
  })

  it('without a task, interleaves every Task but the cleaned-up ones, keeping the last 20 events of each', async () => {
    const h = await harness()
    const a = (await h.launch({ title: 'First', prompt: 'One.' })).task
    await vi.waitFor(() => expect(h.doc(a).status).toBe('idle'), WAIT)
    for (let i = 0; i < 10; i++) {
      await h.client.request('send', { task: a, prompt: `Again ${i}.` })
      await vi.waitFor(() => expect(h.doc(a).turns.at(-1)?.outcome).toBe('completed'), WAIT)
      await vi.waitFor(() => expect(h.doc(a).status).toBe('idle'), WAIT)
    }
    h.clock.advance(1_000)
    const b = (await h.launch({ title: 'Second', prompt: 'Two.' })).task
    await vi.waitFor(() => expect(h.doc(b).status).toBe('idle'), WAIT)
    const c = (await h.launch({ title: 'Third', prompt: 'Three.' })).task
    await vi.waitFor(() => expect(h.doc(c).status).toBe('idle'), WAIT)
    await h.client.request('cleanup', { task: c })

    const out = lines((await ccscx(h, 'tail')).stdout)
    const ofA = out.filter((l) => l.startsWith(`T ${a} `))
    expect(ofA).toHaveLength(20)
    expect(ofA.at(-1)).toBe(`T ${a} ended turn 11 completed · no commit · Done`)
    expect(out.slice(-3)).toEqual([
      `T ${b} launched "Second" on ccscx/${b}`,
      `T ${b} started turn 1: Two.`,
      `T ${b} ended turn 1 completed · no commit · Done`,
    ])
    expect(out.some((l) => l.includes(c))).toBe(false)
  }, 240_000) // 13 Turns, each with its git work (commit point, hooks baseline): slow under a loaded full run
})

/** Each Turn waits for gate `go<i>`, then shows a plan, a command, commentary and a file, and finishes. */
const busy = defineScript({
  async onTurn(turn) {
    await turn.waitFor(`go${turn.turnIndex}`)
    await turn.plan([
      { step: 'Read the code', status: 'completed' },
      { step: 'Fix it', status: 'inProgress' },
    ])
    await turn.command('npm test', { exitCode: 0 })
    await turn.message('Found the loop in auth.ts.', 'commentary')
    const diff = 'diff --git a/auth.ts b/auth.ts\n--- a/auth.ts\n+++ b/auth.ts\n@@ -1 +1 @@\n-a\n+b\n'
    await turn.notify({ method: 'turn/diff/updated', params: { threadId: turn.threadId, turnId: turn.turnId, diff } })
    await turn.message(`Did turn ${turn.turnIndex + 1}.`, 'final_answer')
  },
})

/** Resolves once a client besides the harness's own owner is connected: the observer. */
const observing = (h: TaskHarness) => vi.waitFor(() => expect(h.sup.connections().length).toBeGreaterThan(1), WAIT)

describe('tail --follow --until-idle', () => {
  it('streams the Turn’s progress and exits 0 when it completes', async () => {
    const h = await harness({ script: busy })
    const { task } = await h.launch({ title: 'Fix login', prompt: 'Fix the loop.' })
    const run = ccscx(h, 'tail', task, '-f', '--until-idle')
    await observing(h)
    h.fake().release('go0')
    const r = await run
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(lines(r.stdout)).toEqual([
      `T ${task} launched "Fix login" on ccscx/${task}`,
      `T ${task} started turn 1: Fix the loop.`,
      `T ${task} plan Read the code → completed`,
      `T ${task} plan Fix it → inProgress`,
      `T ${task} command npm test`,
      `T ${task} commentary Found the loop in auth.ts.`,
      `T ${task} file auth.ts`,
      `T ${task} ended turn 1 completed · no commit · Did turn 1`,
      `${task} is idle`,
    ])
  })

  it('after a CLI launch, exits 1 when the Task fails', async () => {
    const h = await harness()
    writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify({ setup: { command: 'echo no deps; exit 3' } }))
    git(h.fx.repoDir, 'add', '.ccscx.json')
    git(h.fx.repoDir, 'commit', '-q', '-m', 'ccscx config')
    const launched = await ccscx(h, 'launch', '--title', 'Broken setup', '--json', 'Do it.')
    expect(launched.code).toBe(0)
    const task = launched.json().task

    const r = await ccscx(h, 'tail', task, '-f', '--until-idle')
    expect(r.code).toBe(1)
    expect(lines(r.stdout).slice(-2)).toEqual([`T ${task} failed setup: setup command \`echo no deps; exit 3\` exited 3`, `${task} is failed`])
  })

  it('exits 0 with the Ask printed when the Task awaits a reply, and --json is NDJSON', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          await turn.waitFor('go')
          await turn.callTool('ask', { question: 'Which port?' })
          await turn.message('Done.', 'final_answer')
        },
      }),
    })
    const { task } = await h.launch({ title: 'Pick a port', prompt: 'Serve it.' })
    const run = ccscx(h, 'tail', task, '--follow', '--until-idle', '--json')
    await observing(h)
    h.fake().release('go')
    const r = await run
    expect(r.code).toBe(0)
    const out = r.stdout.trim().split('\n').map((l) => JSON.parse(l))
    const ask = h.doc(task).asks[0]!.id
    expect(out.map((e) => e.verb ?? e.status)).toEqual(['launched', 'started', 'asked', 'awaiting-reply'])
    expect(out[2]).toEqual({ at: expect.any(String), task, verb: 'asked', text: `${ask}: Which port?` })
    expect(out.at(-1)).toEqual({ task, status: 'awaiting-reply', openAsks: [{ ask, question: 'Which port?' }] })

    const human = await ccscx(h, 'tail', task, '-f', '--until-idle')
    expect(human.code).toBe(0)
    expect(human.stdout.trim().split('\n').slice(-2)).toEqual([`${task} awaits a reply to ${ask}: Which port?`, `→ ccscx reply ${task} <text>`])
  })

  it('needs --follow and a task', async () => {
    const h = await harness()
    expect((await ccscx(h, 'tail', '--until-idle')).code).toBe(2)
    expect((await ccscx(h, 'tail', '-f', '--until-idle')).code).toBe(2)
  })
})
