// The command-table parity test (spec §13.4): each of the 9 twins runs in the same scenario through
// the MCP tool and through the CLI, and CLI `--json` deep-equals the tool's structured result; each
// error's hint maps to its CLI form. "The same scenario" is two Tasks brought to the same state, one
// for each surface, so the results differ only by the Task id, which is masked.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { socketInbox } from '../../src/mcp/inbox'
import { defineScript } from '../fake-app-server/fake'
import { cli } from '../helpers/cli'
import { inboxPath, startFakeInbox } from '../helpers/inbox'
import { mcpHarness } from '../helpers/mcp'
import { taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const WAIT = { timeout: 15_000, interval: 10 }

/** `ASK` in a prompt makes Codex ask, `HOLD` makes it wait for gate `go-<thread>`. */
const script = defineScript({
  async onTurn(turn) {
    if (turn.text.includes('ASK')) await turn.callTool('ask', { question: 'Which port?' })
    if (turn.text.includes('HOLD')) await turn.waitFor(`go-${turn.threadId}`)
    await turn.message('Done.', 'final_answer')
  },
})

async function scenario() {
  const h = await taskHarness({ script })
  cleanups.push(() => h.close())
  const path = inboxPath()
  const inbox = await startFakeInbox(path)
  cleanups.push(() => inbox.close())
  const m = await mcpHarness(h, { inbox: socketInbox(path, null, h.clock) })
  cleanups.push(() => m.close())
  const ccscx = (...args: string[]) => cli(h.fx.env, [...args, '--json', '-C', h.fx.repoDir])
  const status = (id: string, s: string) => vi.waitFor(() => expect(h.doc(id).status).toBe(s), WAIT)
  /** A Task the session launched, once it is in `state`: its first Turn running (acknowledged), awaiting a reply, or idle. */
  const task = async (state: 'running' | 'awaiting-reply' | 'idle'): Promise<string> => {
    const prompt = state === 'running' ? 'HOLD' : state === 'awaiting-reply' ? 'ASK' : 'Go.'
    const { task } = await m.call<{ task: string }>('launch', { title: 'Same thing', prompt })
    if (state === 'running') await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await status(task, state)
    return task
  }
  const release = (id: string) => h.fake().release(`go-${h.doc(id).codexSessionId}`)
  return { h, m, ccscx, status, task, release }
}

type Scenario = Awaited<ReturnType<typeof scenario>>

/** The same result with a Task's id (and so its branch and Worktree path) masked. */
const masked = (r: unknown, id: string) => JSON.parse(JSON.stringify(r).replaceAll(id, '<id>'))

/**
 * One twin: bring a Task to the case's state for each surface, then call the tool on one and the
 * CLI on the other. `mask` lists more per-Task values to mask (an Ask's callId).
 */
type Twin = {
  tool: string
  state: 'running' | 'awaiting-reply' | 'idle'
  /** Runs on both Tasks before the call. */
  before?: (s: Scenario, id: string) => Promise<void>
  args: (id: string) => Record<string, unknown>
  cli: (id: string) => string[]
  mask?: (s: Scenario, id: string) => string[]
  /** What the case must return, so the comparison isn't of two empty results. */
  expected: Record<string, unknown>
  /** Viewer-dependent text the spec defines differently per surface, rewritten from the tool's form to the CLI's. */
  asCli?: (r: Record<string, unknown>) => Record<string, unknown>
  after?: (s: Scenario, ids: string[]) => Promise<void>
}

const TWINS: Twin[] = [
  {
    tool: 'send',
    state: 'running',
    args: (task) => ({ task, prompt: 'Then document it.' }),
    cli: (id) => ['send', id, 'Then document it.'],
    expected: { queued: true, item: 'q1', position: 1, startsAfter: 'turn 1 completes' },
  },
  {
    tool: 'steer',
    state: 'running',
    args: (task) => ({ task, text: 'Use port 8080.' }),
    cli: (id) => ['steer', id, 'Use port 8080.'],
    expected: { delivered: 'steered', turn: 1 },
  },
  {
    tool: 'reply',
    state: 'awaiting-reply',
    args: (task) => ({ task, text: '8080' }),
    cli: (id) => ['reply', id, '8080'],
    mask: (s, id) => [s.h.doc(id).asks[0]!.id],
    expected: { answered: '<ask>', status: 'running' },
  },
  {
    tool: 'interrupt',
    state: 'running',
    args: (task) => ({ task }),
    cli: (id) => ['interrupt', id, '--yes'],
    expected: { interrupted: true, queue: { held: 'after turn 1 (interrupted)', items: [] } },
    // The Turn-ended body names who asked (spec §7.4): the owner's own interrupt, or the human's.
    asCli: (r) => ({ ...r, turnEnded: String(r.turnEnded).replace('interrupted (requested)', 'interrupted (requested by human)') }),
  },
  {
    tool: 'queue',
    state: 'running',
    before: async (s, task) => void (await s.m.call('send', { task, prompt: 'Then document it.' })),
    args: (task) => ({ task, drop: 'q1' }),
    cli: (id) => ['queue', id, '--drop', 'q1'],
    expected: { dropped: ['q1'], queue: { held: null, items: [] } },
  },
  {
    tool: 'cleanup',
    state: 'idle',
    args: (task) => ({ task }),
    cli: (id) => ['cleanup', id, '--yes'],
    expected: { cleanedUp: true, branch: expect.stringMatching(/^ccscx\/<id> kept at [0-9a-f]{7}$/) },
  },
]

describe('CLI --json and the MCP tools', () => {
  it('launch returns the same result', async () => {
    const { m, ccscx, status } = await scenario()
    const viaMcp = await m.call<{ task: string }>('launch', { title: 'Same thing', prompt: 'Do it.', network: true })
    const viaCli = await ccscx('launch', '--title', 'Same thing', '--network', 'on', 'Do it.')
    expect(viaCli.code).toBe(0)
    expect(masked(viaCli.json(), viaCli.json().task)).toEqual(masked(viaMcp, viaMcp.task))
    await status(viaMcp.task, 'idle')
    await status(viaCli.json().task, 'idle')
  })

  it('status(task) equals show, and status() equals list', async () => {
    const { m, ccscx, status } = await scenario()
    const { task } = await m.call<{ task: string }>('launch', { title: 'Look at me', prompt: 'Do it.' })
    const unowned = (await ccscx('launch', '--title', 'Unowned one', 'Do it too.')).json().task
    await status(task, 'idle')
    await status(unowned, 'idle') // both settled, so status() and list can't race a Task's status change

    const viaMcp = await m.call('status', { task, verbose: true })
    expect(viaMcp).toMatchObject({ task, status: 'idle', attached: true, lastTurn: '1 completed · no commit', summary: 'Done.' })
    expect(viaMcp).toMatchObject({ options: { network: false }, config: { shell: 'inherit' } })
    const viaCli = await ccscx('show', task, '--verbose')
    expect(viaCli.code).toBe(0)
    expect(viaCli.json()).toEqual(viaMcp)

    // The owner column is the viewer's (spec §7.1, §12): the owning session reads `you` where the
    // CLI, which owns nothing, reads `attached`. Everything else is the same.
    const all = await m.call<{ tasks: string[] }>('status')
    expect(all.tasks).toHaveLength(2)
    expect(all.tasks.find((l) => l.startsWith(task))).toMatch(/ · owner: you$/)
    const asCli = { tasks: all.tasks.map((l) => l.replace(' · owner: you', ' · owner: attached')) }
    expect((await ccscx('list')).json()).toEqual(asCli)
  })

  for (const t of TWINS) {
    it(`${t.tool} returns the same result`, async () => {
      const s = await scenario()
      const a = await s.task(t.state)
      const b = await s.task(t.state)
      for (const id of [a, b]) await t.before?.(s, id)
      const mask = (r: unknown, id: string) => {
        let out = masked(r, id)
        for (const v of t.mask?.(s, id) ?? []) out = JSON.parse(JSON.stringify(out).replaceAll(v, '<ask>'))
        return out
      }
      const viaMcp = mask(await s.m.call(t.tool, t.args(a)), a)
      const run = await s.ccscx(...t.cli(b))
      expect(run.stderr).toBe('')
      expect(run.code).toBe(0)
      const viaCli = mask(run.json(), b)
      expect(viaMcp).toMatchObject(t.expected)
      expect(viaCli).toEqual(t.asCli ? t.asCli(viaMcp) : viaMcp)
      // Let the Tasks settle so the harness closes on quiet Tasks.
      for (const id of [a, b]) if (s.h.doc(id).status === 'running') s.release(id)
    })
  }

  it('errors carry the same code and message, with the hint in each surface’s form', async () => {
    const s = await scenario()
    const running = await s.task('running')
    const idle = await s.task('idle')
    const cases: { tool: string; args: Record<string, unknown>; cli: string[]; error: string; toolHint: string; cliHint: string }[] = [
      {
        tool: 'status',
        args: { task: 'nope-0000' },
        cli: ['show', 'nope-0000'],
        error: 'unknown-task',
        toolHint: 'status() lists every Task',
        cliHint: 'ccscx list lists every Task',
      },
      {
        tool: 'cleanup',
        args: { task: running },
        cli: ['cleanup', running, '--yes'],
        error: 'task-busy',
        toolHint: `interrupt(task=${running}) first, or cleanup(task=${running}, force=true)`,
        cliHint: `ccscx interrupt ${running} first, or ccscx cleanup ${running} --force`,
      },
      {
        tool: 'queue',
        args: { task: running, drop: 'q9' },
        cli: ['queue', running, '--drop', 'q9'],
        error: 'unknown-item',
        toolHint: `status(task=${running}) lists the queue`,
        cliHint: `ccscx show ${running} lists the queue`,
      },
      {
        tool: 'reply',
        args: { task: idle, text: 'Yes.' },
        cli: ['reply', idle, 'Yes.'],
        error: 'no-open-ask',
        toolHint: `send(task=${idle}, prompt=…) starts a new Turn`,
        cliHint: `ccscx send ${idle} … starts a new Turn`,
      },
      {
        tool: 'steer',
        args: { task: 'nope-0000', text: 'Hi.' },
        cli: ['steer', 'nope-0000', 'Hi.'],
        error: 'unknown-task',
        toolHint: 'status() lists every Task',
        cliHint: 'ccscx list lists every Task',
      },
    ]
    for (const c of cases) {
      const viaMcp = await s.m.call<{ error: string; message: string; hint: string }>(c.tool, c.args)
      const viaCli = await s.ccscx(...c.cli)
      expect(viaCli.code).toBe(1)
      expect(viaMcp).toEqual({ error: c.error, message: expect.any(String), hint: c.toolHint })
      expect(viaCli.json()).toEqual({ ...viaMcp, hint: c.cliHint })
    }
    s.release(running)
    await s.status(running, 'idle')
  })
})
