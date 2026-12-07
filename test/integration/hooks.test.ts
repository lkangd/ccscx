// Hooks and commit failures through a real Task (spec §4.4, §5.4, §7.4): a hook that fails after a
// completed Turn starts a hook-fix chain of fix-up Turns, pushed once when it ends; the other
// failure rows; the pre-Turn manual-edits commit; and the commit-point checks.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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

/** Each Turn writes `turn-<i>.txt`; the first says it added the feature, fix-ups that they fixed the lint. */
const working: FakeScript = defineScript({
  async onTurn(turn) {
    writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), `${turn.turnIndex}\n`)
    const summary = turn.turnIndex === 0 ? 'Added the feature. All done.' : `Fixed the lint errors (attempt ${turn.turnIndex}).`
    await turn.message(`${summary}\n\nCommit: feat: add feature v${turn.turnIndex}`, 'final_answer')
  },
})

/** The `in` requests of one method, as the fake received them. */
function received(h: TaskHarness, method: string): Record<string, any>[] {
  return h
    .fake()
    .wire.filter((w) => w.dir === 'in' && (w.msg as { method?: string }).method === method)
    .map((w) => (w.msg as unknown as { params: Record<string, any> }).params)
}

async function idle(h: TaskHarness, id: string) {
  await vi.waitFor(() => expect(h.doc(id).status).toMatch(/^(idle|failed)$/), WAIT)
  return h.doc(id)
}

describe('the hook-fix chain', () => {
  const missingCommand = 'error Command "husky-run" not found.'
  const missingHook = `echo '${missingCommand}' >&2; exit 1`

  it('holds missing-command work uncommitted without starting a fix-up Turn', async () => {
    const h = await harness({ script: working })
    hook(h, 'commit-msg', missingHook)
    const s = await session(h)
    const r = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string }
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(1), WAIT)
    const doc = await idle(h, r.task)
    expect(doc.turns).toMatchObject([{ commit: null, commitError: 'hook-env', hookFixResult: { result: 'hook-env', attempts: 0 } }])
    expect(doc.queue).toMatchObject({ held: { atTurn: 1 }, items: [] })
    expect(received(h, 'turn/start')).toHaveLength(1)
    expect(git(doc.worktree.path, 'rev-parse', 'HEAD')).toBe(doc.worktree.baseCommit)
    expect(git(doc.worktree.path, 'status', '--porcelain')).toContain('turn-0.txt')
    expect(s.inbox.contents()[0]).toContain(missingCommand)
    expect(s.inbox.contents()[0]).toMatch(/\n→ .*sharedPaths.*setup\.command/)
  })

  it.each([['a', 'failed'], ['an', 'interrupted']])('reports the missing hook dependency after %s %s Turn', async (_article, outcome) => {
    const h = await harness({ script: defineScript({ async onTurn(turn) {
      writeFileSync(join(turn.cwd, 'feature'), 'new work')
      if (outcome === 'failed') return turn.fail(null, 'model error')
      await turn.waitFor('go')
    } }) })
    hook(h, 'commit-msg', missingHook)
    const s = await session(h)
    const { task } = await s.m.call<{ task: string }>('launch', { title: 'Feature', prompt: 'Add it.' })
    if (outcome === 'interrupted') {
      await vi.waitFor(() => expect(existsSync(join(h.doc(task).worktree.path, 'feature'))).toBe(true), WAIT)
      expect((await cli(h.fx.env, ['interrupt', '--yes', '-C', h.fx.repoDir, task])).code).toBe(0)
    }
    await vi.waitFor(() => expect(s.inbox.contents().join('')).toContain('NOT committed (hook-env)'), WAIT)
    expect(s.inbox.contents()[0]).toMatch(/→ .*sharedPaths.*setup\.command/)
    expect(h.doc(task).turns).toMatchObject([{ outcome, commitError: 'hook-env' }])
  })

  it('starts a fix-up for the same missing command with commit.fixUpEnvFailures enabled', async () => {
    const h = await harness({ script: working })
    writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify({ commit: { fixUpEnvFailures: true, hookFixAttempts: 1 } }))
    hook(h, 'commit-msg', missingHook)
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    const doc = await idle(h, r.task)
    expect(doc.turns[1]).toMatchObject({ kind: 'hook-fix', prompt: expect.stringContaining(missingCommand) })
    expect(doc.turns[0]!.hookFixResult).toMatchObject({ result: 'gave-up', attempts: 1 })
  })

  it('runs fix-up Turns until the hook passes, then commits once and pushes once for the chain', async () => {
    const h = await harness({ script: working })
    failingHook(h, 2)
    const s = await session(h)
    const r = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string; branch: string }
    await vi.waitFor(() => expect(h.doc(r.task).turns[2]?.endedAt).toBeTruthy(), WAIT)
    const doc = await idle(h, r.task)

    expect(doc.turns.map((t) => [t.n, t.kind, t.outcome, t.commitError, t.hookFix])).toEqual([
      [1, 'initial', 'completed', 'hook-failed', null],
      [2, 'hook-fix', 'completed', 'hook-failed', { rootTurn: 1, attempt: 1 }],
      [3, 'hook-fix', 'completed', null, { rootTurn: 1, attempt: 2 }],
    ])
    expect(doc.turns[0]!.hookFixResult).toMatchObject({ attempts: 2, result: 'committed' })
    expect(doc.queue).toEqual({ held: null, items: [] })

    // The fix-up Turns ran in the same Codex session, told the hook output and that they may Ask.
    const starts = received(h, 'turn/start')
    expect(starts).toHaveLength(3)
    expect(new Set(starts.map((p) => p.threadId)).size).toBe(1)
    const fixup = starts[1]!.input[0].text as string
    expect(fixup).toContain('src/a.ts:14:10 error Missing return type (run 1)')
    expect(fixup).toContain('`pre-commit`')
    expect(fixup).toContain('Commit: <subject>')
    expect(fixup).toContain(git(h.fx.repoDir, 'log', '-1', '--format=%s', doc.worktree.baseCommit))
    expect(fixup).toMatch(/fix it.*or use `ask`/is)
    expect(starts[2]!.input[0].text).toContain('(run 2)')

    // One commit, from the last fix-up, with all the chain's work in it.
    const sha = doc.turns[2]!.commit!
    expect(git(h.fx.repoDir, 'rev-list', '--count', `${doc.worktree.baseCommit}..${r.branch}`)).toBe('1')
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%B', r.branch).split('\n\nCcscx-Source:')[0]).toBe(
      `feat: add feature v2\n\nAdded the feature. All done.\n\nFull summary: ccscx show ${r.task} --verbose`,
    )
    expect(git(h.fx.repoDir, 'show', '--name-only', '--format=', sha).split('\n').sort()).toEqual(['turn-0.txt', 'turn-1.txt', 'turn-2.txt'])
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%B', r.branch)).toContain('Ccscx-Turn: 3')

    // One push, for the chain.
    await vi.waitFor(() => expect(s.inbox.contents().length).toBeGreaterThan(0), WAIT)
    await new Promise((res) => setTimeout(res, 100))
    const pushes = s.inbox.contents()
    expect(pushes).toHaveLength(1)
    const lines = pushes[0]!.split('\n')
    expect(lines[0]).toBe(
      `[ccscx] Task ${r.task} "Add feature" finished: turn 1 + fix-up turns 2–3 completed · commit ${sha.slice(0, 7)} on ${r.branch}`,
    )
    expect(lines[1]).toBe('Summary: Added the feature. All done.')
    expect(pushes[0]).not.toMatch(/Hooks:|Fixed the lint errors/)
    expect(await s.m.call('status', { task: r.task, verbose: true })).toMatchObject({ hooks: 'pre-commit failed, and fix-up turns fixed it.', summary: 'Added the feature. All done.', fixUpMessage: 'Fixed the lint errors (attempt 2).' })
    const show = await cli(h.fx.env, ['show', '-C', h.fx.repoDir, r.task, '--verbose'])
    expect(show.stdout).toContain('fix-up message: Fixed the lint errors (attempt 2).')
    expect(show.stdout).toContain('\n\nAdded the feature. All done.\n')
    expect(lines).toContain('Task is idle.')
  })

  it('gives up after commit.hookFixAttempts fix-ups, leaves the work uncommitted and holds the queue', async () => {
    const h = await harness({ script: gatedFirst })
    failingHook(h, 99)
    const s = await session(h)
    const r = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string; branch: string }
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    // A follow-up queued behind the root Turn waits behind the fix-ups too.
    expect(await s.m.call('send', { task: r.task, prompt: 'Then document it.' })).toMatchObject({ queued: true, item: 'q1' })
    h.fake().release('go')
    await vi.waitFor(() => expect(h.doc(r.task).turns[2]?.endedAt).toBeTruthy(), WAIT)
    const doc = await idle(h, r.task)

    expect(doc.turns.map((t) => [t.n, t.kind, t.commitError])).toEqual([
      [1, 'initial', 'hook-failed'],
      [2, 'hook-fix', 'hook-failed'],
      [3, 'hook-fix', 'hook-failed'],
    ])
    expect(doc.turns[0]!.hookFixResult).toMatchObject({ attempts: 2, result: 'gave-up', hook: 'pre-commit' })
    expect(doc.turns[0]!.hookFixResult!.hookOutputTail).toContain('(run 3)')
    expect(doc.queue).toMatchObject({ held: { reason: 'hook-fix-gave-up', atTurn: 3 }, items: [{ id: 'q1', kind: 'follow-up' }] })
    expect(git(h.fx.repoDir, 'rev-list', '--count', `${doc.worktree.baseCommit}..${r.branch}`)).toBe('0')
    expect(git(doc.worktree.path, 'status', '--porcelain', '-z').split('\0').filter(Boolean).map((l) => l.slice(3)).sort()).toEqual([
      'turn-0.txt',
      'turn-1.txt',
      'turn-2.txt',
    ])

    await vi.waitFor(() => expect(s.inbox.contents().length).toBeGreaterThan(0), WAIT)
    await new Promise((res) => setTimeout(res, 100))
    expect(s.inbox.contents()).toHaveLength(1)
    const push = s.inbox.contents()[0]!
    expect(push.split('\n')[0]).toContain('finished: turn 1 + fix-up turns 2–3 completed · NOT committed (hook-failed); the work is in the Worktree')
    expect(push).toContain('\nHooks: pre-commit still fails after 2 fix-up turn(s):\n')
    expect(push).toContain('src/a.ts:14:10 error Missing return type (run 3)')
    expect(push).toContain('\nQueue held: 1 queued turn(s) wait for you.\n')
    expect(received(h, 'turn/start')).toHaveLength(3)
  })

  // Ticket 21, from the 2026-12-02 acceptance run: the hold was only recorded with items queued.
  it('holds the queue after a chain that gave up with nothing queued: the next send waits for queue(resume)', async () => {
    const h = await harness({ script: working })
    failingHook(h, 3)
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[2]?.endedAt).toBeTruthy(), WAIT)
    const doc = await idle(h, r.task)
    expect(doc.turns[0]!.hookFixResult).toMatchObject({ result: 'gave-up' })
    expect(doc.queue).toEqual({ held: { reason: 'hook-fix-gave-up', atTurn: 3 }, items: [] })

    expect(await h.client.request('send', { task: r.task, prompt: 'Fix the return type.' })).toEqual({
      queued: true,
      item: 'q1',
      position: 1,
      held: `the queue is held after turn 3 (hook-fix-gave-up); queue(task=${r.task}, resume=true) runs it`,
    })
    await new Promise((res) => setTimeout(res, 50))
    expect(h.doc(r.task).turns).toHaveLength(3)

    expect(await h.client.request('queue', { task: r.task, resume: true })).toMatchObject({ started: 'turn 4' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[3]?.endedAt).toBeTruthy(), WAIT)
    expect(h.doc(r.task).turns[3]).toMatchObject({ kind: 'follow-up', prompt: 'Fix the return type.', outcome: 'completed' })
  })

  it('pushes an Ask from a fix-up at once, steers into the fix-up, and an interrupt ends the chain gave-up', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), `${turn.turnIndex}\n`)
          if (turn.turnIndex === 0) return void (await turn.message('Added the feature.', 'final_answer'))
          await turn.callTool('ask', { question: 'May I disable the lint rule?' })
          await turn.nextSteer()
          await turn.waitFor('never')
        },
      }),
    })
    failingHook(h, 99)
    const s = await session(h)
    const r = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string; branch: string }
    await vi.waitFor(() => expect(h.doc(r.task).asks).toHaveLength(1), WAIT)
    // The Ask is pushed straight away, while the chain's push waits.
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(1), WAIT)
    expect(s.inbox.contents()[0]).toContain('asks: May I disable the lint rule?')
    expect(h.doc(r.task).turns[1]).toMatchObject({ kind: 'hook-fix', hookFix: { rootTurn: 1, attempt: 1 } })
    expect(await s.m.call('status', { task: r.task })).toMatchObject({ hookFix: 'fix-up attempt 1 of 2 for turn 1' })
    await s.m.call('reply', { task: r.task, text: 'No.' })

    expect(await s.m.call('steer', { task: r.task, text: 'Fix the types instead.' })).toMatchObject({ delivered: 'steered', turn: 2 })
    const steer = received(h, 'turn/steer')[0]!
    expect(steer.expectedTurnId).toBe(h.doc(r.task).turns[1]!.codexTurnId)
    expect(h.doc(r.task).turns[1]!.steers).toMatchObject([{ text: 'Fix the types instead.', by: 'owner' }])

    const ended = (await s.m.call('interrupt', { task: r.task })) as { interrupted: boolean; turnEnded: string }
    expect(ended.interrupted).toBe(true)
    expect(ended.turnEnded.split('\n')[0]).toBe('turn 1 + fix-up turn 2 interrupted (requested) · NOT committed (hook-failed); the work is in the Worktree')
    expect(ended.turnEnded).toContain('\nHooks: pre-commit still fails after 1 fix-up turn(s):\n')
    const doc = await idle(h, r.task)
    expect(doc.turns).toHaveLength(2)
    expect(doc.turns[0]!.hookFixResult).toMatchObject({ attempts: 1, result: 'gave-up' })
    await new Promise((res) => setTimeout(res, 100))
    expect(s.inbox.contents()).toHaveLength(1) // the owner's own interrupt: in its result, not pushed
  })

  it('makes one commit attempt and no fix-up after an interrupted or failed Turn', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), `${turn.turnIndex}\n`)
          return turn.fail(null, 'model error')
        },
      }),
    })
    failingHook(h, 1)
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    let doc = await idle(h, r.task)
    expect(doc.turns).toHaveLength(1)
    expect(doc.turns[0]).toMatchObject({ outcome: 'failed', commit: null, commitError: 'hook-failed', hookFix: null })
    expect(doc.turns[0]!.hookFixResult).toBeUndefined()
    // The next commit point retries: here, the pre-Turn commit of the next Turn.
    // The failed Turn holds the queue.
    await h.client.request('send', { task: r.task, prompt: 'Try again.' })
    await h.client.request('queue', { task: r.task, resume: true })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    doc = await idle(h, r.task)
    expect(git(h.fx.repoDir, 'show', '--name-only', '--format=', doc.turns[1]!.preTurnCommit!)).toBe('turn-0.txt')
  })

  it('has no chain with commit.hookFixAttempts 0: the hook failure is recorded and the queue moves on', async () => {
    const h = await harness({ script: gatedFirst })
    writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify({ commit: { hookFixAttempts: 0 } }))
    git(h.fx.repoDir, 'add', '.ccscx.json')
    git(h.fx.repoDir, 'commit', '-q', '-m', 'config')
    failingHook(h, 99)
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await h.client.request('send', { task: r.task, prompt: 'Then document it.' })
    h.fake().release('go')
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    const doc = await idle(h, r.task)
    expect(doc.turns.map((t) => t.kind)).toEqual(['initial', 'follow-up'])
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', commit: null, commitError: 'hook-failed', hookFix: null })
    expect(doc.turns[0]!.hookFixResult).toBeUndefined()
    expect(doc.queue).toEqual({ held: null, items: [] })
  })

  it('ends the chain gave-up when a fix-up Turn is interrupted, even if its hooks then pass', async () => {
    const h = await harness({
      script: defineScript({
        async onTurn(turn) {
          writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), `${turn.turnIndex}\n`)
          if (turn.turnIndex === 0) return void (await turn.message('Added the feature.', 'final_answer'))
          await turn.waitFor('never')
        },
      }),
    })
    failingHook(h, 1) // fails the root Turn's commit only
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.codexTurnId).toBeTruthy(), WAIT)
    await h.client.request('send', { task: r.task, prompt: 'Then document it.' })
    const ended = await h.client.request<{ turnEnded: string }>('interrupt', { task: r.task })
    expect(ended.turnEnded.split('\n')[0]).toMatch(/^turn 1 \+ fix-up turn 2 interrupted \(requested\) · commit [0-9a-f]+ on /)
    expect(ended.turnEnded).toContain('\nHooks: the hook-fix chain ended when fix-up turn 2 was interrupted.\n')
    const doc = await idle(h, r.task)
    expect(doc.turns).toHaveLength(2)
    expect(doc.turns[0]!.hookFixResult).toMatchObject({ attempts: 1, result: 'gave-up' })
    expect(doc.queue.held).toMatchObject({ atTurn: 2 })
  })
})

describe('the pre-Turn commit', () => {
  it('commits edits made in the Worktree between Turns as `Manual changes before turn <n>`, and tells Codex', async () => {
    const h = await harness({ script: working })
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    let doc = await idle(h, r.task)
    writeFileSync(join(doc.worktree.path, 'manual.txt'), 'by hand\n')
    await h.client.request('send', { task: r.task, prompt: 'Now polish it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    doc = await idle(h, r.task)

    expect(git(h.fx.repoDir, 'log', '--format=%s', r.branch).split('\n').slice(0, 3)).toEqual([
      'feat: add feature v1',
      'Manual changes before turn 2',
      'feat: add feature v0',
    ])
    const manual = doc.turns[1]!.preTurnCommit!
    expect(manual).toBe(git(h.fx.repoDir, 'rev-parse', `${r.branch}~1`))
    const body = git(h.fx.repoDir, 'show', '-s', '--format=%B', manual)
    expect(body).toContain(`Ccscx-Source: manual\nCcscx-Task: ${r.task}\nCcscx-Turn: 2`)
    expect(git(h.fx.repoDir, 'show', '--name-only', '--format=', manual)).toBe('manual.txt')
    expect(git(h.fx.repoDir, 'show', '--name-only', '--format=', doc.turns[1]!.commit!)).toBe('turn-1.txt')
    const input = received(h, 'turn/start')[1]!.input[0].text as string
    expect(input.startsWith('Now polish it.')).toBe(true)
    expect(input).toContain(`committed those changes as ${manual.slice(0, 7)}`)
    expect(input).toContain('manual.txt')
  })

  it('starts the Turn anyway when the hooks refuse the manual edits, says so, and the Turn’s commit takes them', async () => {
    const h = await harness({ script: working })
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    let doc = await idle(h, r.task)
    failingHook(h, 1) // fails the pre-Turn commit only
    writeFileSync(join(doc.worktree.path, 'manual.txt'), 'by hand\n')
    await h.client.request('send', { task: r.task, prompt: 'Now polish it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    doc = await idle(h, r.task)

    expect(doc.turns).toHaveLength(2) // no hook-fix chain from manual changes
    expect(doc.turns[1]).toMatchObject({ preTurnCommit: null, commitError: null })
    expect(git(h.fx.repoDir, 'show', '--name-only', '--format=', doc.turns[1]!.commit!).split('\n').sort()).toEqual(['manual.txt', 'turn-1.txt'])
    const input = received(h, 'turn/start')[1]!.input[0].text as string
    expect(input).toContain('the worktree has uncommitted manual changes that failed `pre-commit`:')
    expect(input).toContain('Missing return type (run 1)')
  })
})

describe('the commit-point checks', () => {
  it('commits nothing while HEAD is off the Task branch (`branch-switched`), and the next commit point checks again', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const r = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string; branch: string }
    let doc = await idle(h, r.task)
    const tip = git(h.fx.repoDir, 'rev-parse', r.branch)
    git(doc.worktree.path, 'checkout', '-q', '-b', 'elsewhere')
    writeFileSync(join(doc.worktree.path, 'manual.txt'), 'by hand\n')

    await s.m.call('send', { task: r.task, prompt: 'Now polish it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    doc = await idle(h, r.task)
    expect(doc.turns[1]).toMatchObject({ outcome: 'completed', preTurnCommit: null, commit: null, commitError: 'branch-switched' })
    expect(git(h.fx.repoDir, 'rev-parse', r.branch)).toBe(tip)
    expect(git(h.fx.repoDir, 'rev-parse', 'elsewhere')).toBe(tip)
    expect(doc.status).toBe('idle')
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(2), WAIT)
    expect(s.inbox.contents()[1]!.split('\n')[0]).toContain('turn 2 completed · NOT committed (branch-switched); the work is in the Worktree')

    git(doc.worktree.path, 'checkout', '-q', r.branch)
    await s.m.call('send', { task: r.task, prompt: 'And finish.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[2]?.endedAt).toBeTruthy(), WAIT)
    doc = await idle(h, r.task)
    expect(doc.turns[2]!.preTurnCommit).toBeTruthy()
    expect(git(h.fx.repoDir, 'show', '--name-only', '--format=', doc.turns[2]!.preTurnCommit!).split('\n').sort()).toEqual(['manual.txt', 'turn-1.txt'])
  })

  it('fails the Task `worktree-missing` when the Worktree is gone at the end of a Turn', async () => {
    const h = await harness({ script: defineScript({ async onTurn(turn) {
      await turn.callTool('notify', { message: 'verified dependency' })
      await turn.waitFor('go')
      await turn.message('Done.', 'final_answer')
    } }) })
    const s = await session(h)
    const r = (await s.m.call('launch', { title: 'Add feature', prompt: 'Add it.' })) as { task: string; branch: string }
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    const gitdir = git(h.doc(r.task).worktree.path, 'rev-parse', '--absolute-git-dir')
    rmSync(gitdir, { recursive: true, force: true })
    h.fake().release('go')
    const doc = await idle(h, r.task)
    expect(doc.status).toBe('failed')
    expect(doc.failure).toMatchObject({ stage: 'worktree-missing' })
    expect(doc.failure!.message).toContain("git's worktree metadata")
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', commit: null, commitError: 'worktree-missing' })
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(1), WAIT)
    expect(s.inbox.contents()[0]).toContain('failed: the Worktree is gone; the work so far is on its branch.')
    expect(s.inbox.contents()[0]).toContain('Notes during the turn:\n- verified dependency')
    await vi.waitFor(() => expect(h.doc(r.task).delivery.turnsDelivered).toBe(1), WAIT)
    expect(await s.m.call('attach', { task: r.task })).toMatchObject({ turnsWhileAway: [], notifies: { new: 0 } })
  })
})

describe('the Worktree check before a Turn', () => {
  it('fails the Task `worktree-missing` instead of starting a Turn in a Worktree that is gone', async () => {
    const h = await harness({ script: working })
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    const doc = await idle(h, r.task)
    rmSync(doc.worktree.path, { recursive: true, force: true })
    // Ticket 21: the first send after the Worktree went is refused, not queued.
    await expect(h.client.request('send', { task: r.task, prompt: 'Now polish it.' })).rejects.toMatchObject({
      code: 'worktree-missing',
      message: expect.stringContaining(`its work is on ${r.branch}`),
    })
    const after = h.doc(r.task)
    expect(after.status).toBe('failed')
    expect(after.failure).toMatchObject({ stage: 'worktree-missing' })
    expect(after.queue.items).toEqual([])
    expect(after.turns).toHaveLength(1)
    expect(received(h, 'turn/start')).toHaveLength(1)
  })

  it('refuses a late Steer on an idle Task whose Worktree is gone', async () => {
    const h = await harness({ script: working })
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    const doc = await idle(h, r.task)
    rmSync(doc.worktree.path, { recursive: true, force: true })
    await expect(h.client.request('steer', { task: r.task, text: 'Also polish it.' })).rejects.toMatchObject({ code: 'worktree-missing' })
    expect(h.doc(r.task)).toMatchObject({ status: 'failed', failure: { stage: 'worktree-missing' }, queue: { items: [] } })
    expect(received(h, 'turn/start')).toHaveLength(1)
  })

  it('refuses queue(resume) on a held Task whose Worktree is gone, and keeps its queue', async () => {
    const h = await harness({ script: working })
    failingHook(h, 3)
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[2]?.endedAt).toBeTruthy(), WAIT)
    await idle(h, r.task)
    await h.client.request('send', { task: r.task, prompt: 'Fix the return type.' })
    rmSync(h.doc(r.task).worktree.path, { recursive: true, force: true })
    await expect(h.client.request('queue', { task: r.task, resume: true })).rejects.toMatchObject({ code: 'worktree-missing' })
    expect(h.doc(r.task)).toMatchObject({ status: 'failed', failure: { stage: 'worktree-missing' }, queue: { items: [{ id: 'q1' }] } })
    expect(received(h, 'turn/start')).toHaveLength(3)
  })
})

/** Like `working`, but the first Turn waits for gate `go` before it writes anything. */
const gatedFirst: FakeScript = defineScript({
  async onTurn(turn) {
    if (turn.turnIndex === 0) await turn.waitFor('go')
    writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), `${turn.turnIndex}\n`)
    await turn.message(turn.turnIndex === 0 ? 'Added the feature. All done.' : `Fixed the lint errors (attempt ${turn.turnIndex}).`, 'final_answer')
  },
})
