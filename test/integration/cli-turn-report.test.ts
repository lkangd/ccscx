// What `ccscx tail` and `ccscx show` say about an ended Turn (spec §5.4, §7.4, §12): the same
// commit and hook status as the Turn record in the Registry and the `finished` push, for a plain
// Turn, a hook-fix chain that committed or gave up, and a Turn after a manual-changes commit, and
// never a Turn that reads as ended before its commit is recorded.
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { socketInbox } from '../../src/mcp/inbox'
import { defineScript, type FakeScript } from '../fake-app-server/fake'
import { cli } from '../helpers/cli'
import { git, tempDir } from '../helpers/git'
import { type FakeInbox, inboxPath, startFakeInbox } from '../helpers/inbox'
import { type McpHarness, mcpHarness } from '../helpers/mcp'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const WAIT = { timeout: 8_000, interval: 10 }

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

const ccscx = (h: TaskHarness, ...args: string[]) => cli(h.fx.env, [...args, '-C', h.fx.repoDir])

/** `HH:MM:SS <task> <verb> <text>` with the time masked and the Task id as `<id>`. */
const lines = (out: string, task: string) =>
  out
    .trim()
    .split('\n')
    .map((l) => l.replace(/^\d\d:\d\d:\d\d /, 'T ').replaceAll(task, '<id>'))

/** A hook in the Main checkout's hooks dir, which every Worktree of the repo runs. */
function hook(h: TaskHarness, name: string, body: string): void {
  const dir = join(h.fx.repoDir, '.git', 'hooks')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

/** A pre-commit hook that fails its first `times` runs, printing a lint error, then passes. */
function failingHook(h: TaskHarness, times: number): void {
  const counter = join(tempDir('ccscx-hook-'), 'runs')
  hook(
    h,
    'pre-commit',
    `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${counter}"
if [ $n -le ${times} ]; then echo "src/a.ts:14:10 error Missing return type (run $n)" >&2; exit 1; fi`,
  )
}

/** A pre-commit hook that marks `started`, then holds the commit until the file `go` exists. */
function slowHook(h: TaskHarness): { started: string; go: string } {
  const dir = tempDir('ccscx-hook-')
  const started = join(dir, 'started')
  const go = join(dir, 'go')
  hook(h, 'pre-commit', `touch "${started}"\ni=0; while [ ! -f "${go}" ] && [ $i -lt 400 ]; do sleep 0.02; i=$((i+1)); done`)
  return { started, go }
}

/** Each Turn writes `turn-<i>.txt`; the first waits for gate `go` when `gated`. */
const working = (gated = false): FakeScript =>
  defineScript({
    async onTurn(turn) {
      if (gated && turn.turnIndex === 0) await turn.waitFor('go')
      writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), `${turn.turnIndex}\n`)
      await turn.message(turn.turnIndex === 0 ? 'Added the feature. All done.' : `Fixed it (attempt ${turn.turnIndex}).`, 'final_answer')
    },
  })

/** Resolves once a client besides the harness's own owner and the session is connected: the observer. */
const observing = (h: TaskHarness, others: number) => vi.waitFor(() => expect(h.sup.connections().length).toBeGreaterThan(others), WAIT)

async function idle(h: TaskHarness, id: string) {
  await vi.waitFor(() => expect(h.doc(id).status).toBe('idle'), WAIT)
  return h.doc(id)
}

/** The first line of the one `finished` push, after `finished: `. */
async function pushedTurnLine(inbox: FakeInbox): Promise<string[]> {
  await vi.waitFor(() => expect(inbox.contents().length).toBeGreaterThan(0), WAIT)
  await new Promise((res) => setTimeout(res, 100))
  return inbox.contents().map((p) => p.split('\n')[0]!.replace(/^.* finished: /, ''))
}

const short = (sha: string) => sha.slice(0, 7)

describe('a Turn reads as ended only with its commit recorded', () => {
  it('tail never shows the Turn ended without its commit, even when the Task is written during the commit', async () => {
    const h = await harness({ script: working() })
    const gate = slowHook(h)
    const { task } = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(existsSync(gate.started)).toBe(true), WAIT)

    const follow = ccscx(h, 'tail', task, '-f', '--until-idle')
    await observing(h, 1)
    // A write while the end-of-Turn commit runs its hooks: a queued follow-up.
    expect(await h.client.request('send', { task, prompt: 'Then document it.' })).toMatchObject({ queued: true })
    const during = lines((await ccscx(h, 'tail', task)).stdout, task)
    expect(during.filter((l) => l.includes(' ended '))).toEqual([])
    writeFileSync(gate.go, '')

    const r = await follow
    expect(r.code).toBe(0)
    const doc = await idle(h, task)
    const [one, two] = doc.turns.map((t) => short(t.commit!))
    const ended = lines(r.stdout, task).filter((l) => l.includes(' ended '))
    expect(ended).toEqual([
      `T <id> ended turn 1 completed · commit ${one} · Added the feature`,
      `T <id> ended turn 2 completed · commit ${two} · Fixed it (attempt 1)`,
    ])
  })
})

describe('tail and show agree with the Turn record and the finished push', () => {
  it('a completed Turn with a commit', async () => {
    const h = await harness({ script: working() })
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string }
    const doc = await idle(h, task)
    const sha = short(doc.turns[0]!.commit!)

    expect(await pushedTurnLine(s.inbox)).toEqual([`turn 1 completed · commit ${sha} on ccscx/${task}`])
    expect(lines((await ccscx(h, 'tail', task)).stdout, task).at(-1)).toBe(`T <id> ended turn 1 completed · commit ${sha} · Added the feature`)
    const show = (await ccscx(h, 'show', task)).stdout
    expect(show).toContain(`last turn: 1 completed · commit ${sha}\n`)
    expect(show).toContain('task files:\n  turn-0.txt (+1 −0)\n')
  })

  it('a hook-fix chain that committed reads as one Turn, with the chain’s commit, in tail -f, tail and show', async () => {
    const h = await harness({ script: working(true) })
    failingHook(h, 1)
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string }
    const follow = ccscx(h, 'tail', task, '-f', '--until-idle')
    await observing(h, 2)
    h.fake().release('go')
    const r = await follow
    expect(r.code).toBe(0)
    const doc = await idle(h, task)
    const sha = short(doc.turns[1]!.commit!)

    expect(await pushedTurnLine(s.inbox)).toEqual([`turn 1 + fix-up turn 2 completed · commit ${sha} on ccscx/${task}`])
    const history = [
      `T <id> launched "Add feature" on ccscx/<id>`,
      'T <id> started turn 1: Add it.',
      'T <id> hook-failed turn 1: the commit hooks failed; a fix-up turn follows',
      'T <id> started turn 2 (fix-up 1 for turn 1)',
      `T <id> ended turn 1 + fix-up turn 2 completed · commit ${sha} · Added the feature`,
    ]
    expect(lines((await ccscx(h, 'tail', task)).stdout, task)).toEqual(history)
    // The stream says the same, between the progress lines.
    const streamed = lines(r.stdout, task).filter((l) => /^T <id> (launched|started|hook-failed|ended) /.test(l))
    expect(streamed).toEqual(history)

    const show = (await ccscx(h, 'show', task)).stdout
    expect(show).toContain(`last turn: 1 + fix-up turn 2 completed · commit ${sha}\n`)
    expect(show).toContain('hooks: pre-commit failed, and fix-up turn fixed it.\n')
    expect((await ccscx(h, 'show', task, '--verbose')).stdout).toContain('Fixed it (attempt 1).')
    expect(show).toContain('task files:\n  turn-0.txt (+1 −0)\n  turn-1.txt (+1 −0)\n')
  })

  it('a hook-fix chain that gave up reads as one Turn, NOT committed, with the hold', async () => {
    const h = await harness({ script: working() })
    failingHook(h, 99)
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string }
    await vi.waitFor(() => expect(h.doc(task).turns[2]?.endedAt).toBeTruthy(), WAIT)
    await idle(h, task)

    expect(await pushedTurnLine(s.inbox)).toEqual(['turn 1 + fix-up turns 2–3 completed · NOT committed (hook-failed); the work is in the Worktree'])
    expect(lines((await ccscx(h, 'tail', task)).stdout, task).slice(1)).toEqual([
      'T <id> started turn 1: Add it.',
      'T <id> hook-failed turn 1: the commit hooks failed; a fix-up turn follows',
      'T <id> started turn 2 (fix-up 1 for turn 1)',
      'T <id> hook-failed turn 2: the commit hooks failed; a fix-up turn follows',
      'T <id> started turn 3 (fix-up 2 for turn 1)',
      'T <id> ended turn 1 + fix-up turns 2–3 completed · NOT committed (hook-failed) · src/a.ts:14:10 error Missing return type (run 3)',
      'T <id> held the queue after turn 3 (hook-fix-gave-up)',
    ])
    const show = (await ccscx(h, 'show', task)).stdout
    expect(show).toContain('last turn: 1 + fix-up turns 2–3 completed · not committed: hook-failed\n')
    expect(show).toContain('hooks: pre-commit still fails after 2 fix-up turn(s):\n  src/a.ts:14:10 error Missing return type (run 3)\n')
    expect(show).toContain('uncommitted:\n  turn-0.txt (+1 −0)\n  turn-1.txt (+1 −0)\n  turn-2.txt (+1 −0)\n')
    expect(show).not.toContain('task files:')
  })

  it('a Turn after a manual-changes commit shows both commits', async () => {
    const h = await harness({ script: working() })
    const s = await session(h)
    const { task } = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string }
    let doc = await idle(h, task)
    await pushedTurnLine(s.inbox)
    writeFileSync(join(doc.worktree.path, 'manual.txt'), 'by hand\n')
    await s.m.call('send', { task, prompt: 'Now polish it.' })
    await vi.waitFor(() => expect(h.doc(task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    doc = await idle(h, task)
    const manual = short(doc.turns[1]!.preTurnCommit!)
    const sha = short(doc.turns[1]!.commit!)
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%s', manual)).toBe('Manual changes before turn 2')

    await vi.waitFor(() => expect(s.inbox.contents().length).toBe(2), WAIT)
    expect(s.inbox.contents()[1]!.split('\n')[0]).toContain(`finished: turn 2 completed · commit ${sha} on ccscx/${task}`)
    expect(lines((await ccscx(h, 'tail', task)).stdout, task).slice(-3)).toEqual([
      'T <id> started turn 2 (follow-up): Now polish it.',
      `T <id> manual changes before turn 2 committed as ${manual}`,
      `T <id> ended turn 2 completed · commit ${sha} · Fixed it (attempt 1)`,
    ])
    const show = (await ccscx(h, 'show', task)).stdout
    expect(show).toContain(`last turn: 2 completed · commit ${sha}\n`)
    expect(show).toContain(`manual commit: ${manual} (changes before turn 2)\n`)
    expect(show).toContain('task files:\n  manual.txt (+1 −0)\n  turn-0.txt (+1 −0)\n  turn-1.txt (+1 −0)\n')
  })

  it('show caps the task files at 15, as the push does', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          for (let i = 0; i < 17; i++) writeFileSync(join(turn.cwd, `f${String(i).padStart(2, '0')}.txt`), 'a\nb\n')
          await turn.message('Wrote many files.', 'final_answer')
        },
      }),
    })
    const { task } = await h.launch({ title: 'Many files', prompt: 'Write.' })
    await idle(h, task)
    const show = (await ccscx(h, 'show', task)).stdout
    expect(show).toContain('  f14.txt (+2 −0)\n  …and 2 more (+4 −0 total)\n')
    expect(show).not.toContain('f15.txt')
  })
})
