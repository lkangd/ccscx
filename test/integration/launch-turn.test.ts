// The tracer bullet (spec §3.1, §3.2, §3.5, §4.3, §4.4, §5.1, §5.4): `launch` a Task through the
// Supervisor's client protocol, let the fake app-server run one scripted Turn, and check the
// commit, the Turn record and `status`.
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ccscxPaths } from '../../src/core/paths'
import { statusView } from '../../src/commands/status-view'
import type { TaskStatusFacts } from '../../src/task/status'
import { finishedEvent } from '../../src/push/supervisor'
import { defineScript, type FakeScript } from '../fake-app-server/fake'
import { git } from '../helpers/git'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const harnesses: TaskHarness[] = []
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})

async function harness(script?: FakeScript) {
  const h = await taskHarness({ script })
  harnesses.push(h)
  return h
}

/** Waits for the Task to reach `status` in the Registry. */
async function until(h: TaskHarness, id: string, status: string) {
  await vi.waitFor(() => expect(h.doc(id).status).toBe(status), { timeout: 15_000, interval: 10 })
  return h.doc(id)
}

const gated = defineScript({
  async onTurn(turn) {
    await turn.waitFor('go')
    await turn.message('Done.', 'final_answer')
  },
})

describe('launch', () => {
  it('creates the Task in starting, on branch ccscx/<id> in a locked Worktree at the canonical path, and returns at once', async () => {
    const h = await harness(gated)
    const head = git(h.fx.repoDir, 'rev-parse', 'HEAD')
    const r = await h.launch({ title: 'Fix the login redirect loop', prompt: 'Fix it.' })

    expect(r.task).toMatch(/^fix-the-login-[a-z0-9]{4}$/)
    expect(r.status).toBe('starting')
    expect(r.branch).toBe(`ccscx/${r.task}`)
    expect(r.base).toBe(`main @ ${head.slice(0, 7)}`)
    const paths = ccscxPaths(h.fx.homeInfo.home, h.fx.repo.hash)
    expect(r.worktree).toBe(join(realpathSync(paths.worktreesDir), r.task))
    expect(r.warnings).toBeUndefined()

    const doc = h.doc(r.task)
    expect(doc).toMatchObject({
      id: r.task,
      title: 'Fix the login redirect loop',
      ownerId: 'owner-1',
      worktree: { path: r.worktree, branch: r.branch, baseCommit: head, baseBranch: 'main', cwd: '' },
    })

    await until(h, r.task, 'running')
    expect(existsSync(join(r.worktree, 'README.md'))).toBe(true)
    expect(git(r.worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(r.branch)
    const list = git(h.fx.repoDir, 'worktree', 'list', '--porcelain')
    const entry = list.split('\n\n').find((e) => e.includes(`worktree ${r.worktree}`))
    expect(entry).toContain(`locked ccscx task ${r.task}`)
    h.fake().release('go')
  })

  it('warns about a dirty base checkout and leaves its changes out of the Worktree', async () => {
    const h = await harness(gated)
    writeFileSync(join(h.fx.repoDir, 'README.md'), 'edited\n')
    writeFileSync(join(h.fx.repoDir, 'notes.md'), 'untracked\n')
    const r = await h.launch({ title: 'Dirty base', prompt: 'x' })
    expect(r.warnings).toEqual(['base checkout has 2 uncommitted changes; they are not in the Worktree: README.md, notes.md'])
    await until(h, r.task, 'running')
    expect(existsSync(join(r.worktree, 'notes.md'))).toBe(false)
    h.fake().release('go')
  })

  it('branches from a given base, recording a detached base with no baseBranch', async () => {
    const h = await harness(gated)
    const first = git(h.fx.repoDir, 'rev-parse', 'HEAD')
    git(h.fx.repoDir, 'commit', '-q', '--allow-empty', '-m', 'second')
    const r = await h.launch({ title: 'Old base', prompt: 'x', base: first })
    expect(r.base).toBe(first.slice(0, 7))
    expect(h.doc(r.task).worktree).toMatchObject({ baseCommit: first, baseBranch: null })
    await until(h, r.task, 'running')
    expect(git(r.worktree, 'rev-parse', 'HEAD')).toBe(first)
    h.fake().release('go')
  })

  it('starts the thread and the first Turn with every fixed setting and the first-Turn facts', async () => {
    const h = await harness(gated)
    const repo = h.fx.repoDir
    git(repo, 'checkout', '-qb', 'topic')
    git(repo, 'commit', '--allow-empty', '-m', 'first example')
    git(repo, 'checkout', 'main')
    git(repo, 'merge', '--no-ff', 'topic', '-m', 'merge not an example')
    const examples = ['second example', 'third example', 'fourth example', 'fifth example']
    for (const subject of examples) git(repo, 'commit', '--allow-empty', '-m', subject)
    const r = await h.launch({ title: 'Settings', prompt: 'Make the tests pass.', network: true })
    await until(h, r.task, 'running')
    const sent = (method: string) =>
      h.fake().wire.find((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === method)?.msg as { params: Record<string, any> }
    await vi.waitFor(() => expect(sent('turn/start')).toBeDefined())

    const thread = sent('thread/start').params
    expect(thread).toMatchObject({
      cwd: r.worktree,
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      config: {
        'sandbox_workspace_write.network_access': true,
        'sandbox_workspace_write.writable_roots': [r.worktree],
        // An app-server started with them (an older ccscx's) still can't pass them on (spec §9.3).
        'shell_environment_policy.exclude': ['CLAUDE_*', 'CCSCX_*'],
      },
    })
    const env = thread.config['shell_environment_policy.set'] as Record<string, string>
    expect(env.PATH).toBe(process.env.PATH)
    expect(Object.keys(env).filter((k) => /^(CLAUDE|CCSCX)_/.test(k))).toEqual([])
    expect(thread.dynamicTools.map((t: { name: string }) => t.name)).toEqual(['ask', 'notify', 'unshare'])

    const turn = sent('turn/start').params
    expect(turn).toMatchObject({
      threadId: h.doc(r.task).codexSessionId,
      cwd: r.worktree,
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [r.worktree], networkAccess: true },
    })
    const text: string = turn.input[0].text
    expect(text.startsWith('Make the tests pass.')).toBe(true)
    expect(text).toMatch(/commits your changes after every turn/)
    expect(text).toMatch(/no git commands that write/)
    expect(text).toMatch(/`ask`/)
    expect(text).toMatch(/`notify`/)
    expect(text).toMatch(/`unshare`/)
    expect(text).toContain('Commit: <subject>')
    for (const subject of ['first example', ...examples]) expect(text).toContain(subject)
    expect(text).not.toContain('merge not an example')
    expect(text).not.toContain('initial')
    expect(h.doc(r.task).turns[0]).toMatchObject({ n: 1, kind: 'initial', prompt: 'Make the tests pass.' })
    h.fake().release('go')
  })

  it('runs the thread in the cwd subpath while the writable root stays the whole Worktree', async () => {
    const h = await harness(gated)
    const r = await h.launch({ title: 'Subdir', prompt: 'x', cwd: 'packages/app' })
    await until(h, r.task, 'running')
    const start = h.fake().wire.find((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'thread/start')!.msg as {
      params: Record<string, any>
    }
    expect(start.params.cwd).toBe(join(r.worktree, 'packages/app'))
    expect(start.params.config['sandbox_workspace_write.writable_roots']).toEqual([r.worktree])
    expect(h.doc(r.task).worktree.cwd).toBe('packages/app')
    h.fake().release('go')
  })
})

/** The commit at the tip of the Task's branch: message, author, committer and signature status. */
function tip(h: TaskHarness, branch: string) {
  const f = (fmt: string) => git(h.fx.repoDir, 'log', '-1', `--format=${fmt}`, branch)
  return { message: f('%B'), author: f('%an <%ae>'), committer: f('%cn <%ce>'), signature: f('%G?'), parents: f('%P') }
}

const IDENTITY = 'Repo Person <repo.person@example.invalid>'

describe('the end of a Turn', () => {
  it('caps a 19k commit body without cutting the finished event or verbose status summary', async () => {
    const summary = 'Route guards\n\n' + 'x'.repeat(19_000)
    const h = await harness(defineScript({
      async onTurn(turn) {
        writeFileSync(join(turn.cwd, 'routes.txt'), 'guarded\n')
        await turn.message(`${summary}\n\nCommit: feat(rbac): guard routes`, 'final_answer')
      },
    }))
    let pushed: string | null = null
    h.tasks.onTurnEnded((event) => { pushed = finishedEvent(event).turn.finalMessage })
    const r = await h.launch({ title: 'Guard routes', prompt: 'Guard routes' })
    await until(h, r.task, 'idle')
    expect(tip(h, r.branch).message.split('\n\nCcscx-Source:')[0]).toBe(
      `feat(rbac): guard routes\n\n${summary.slice(0, 2_000)}\n\nFull summary: ccscx show ${r.task} --verbose`,
    )
    expect(pushed).toBe(summary)
    const facts = await h.client.request<TaskStatusFacts>('status', { task: r.task, verbose: true })
    expect(statusView(facts, { now: h.clock.now(), verbose: true }).summary).toBe(summary)
  })

  it('commits a completed Turn once, with the subject, body and trailers from its final message', async () => {
    const h = await harness(
      defineScript({
        async onTurn(turn) {
          writeFileSync(join(turn.cwd, 'login.ts'), 'export const fixed = true\n')
          await turn.message('Looking at the redirect.', 'commentary')
          await turn.message('Fix the **login** redirect loop. The callback now keeps `next`.\n\nAlso added a test.', 'final_answer')
        },
      }),
    )
    const base = git(h.fx.repoDir, 'rev-parse', 'HEAD')
    const r = await h.launch({ title: 'Fix login', prompt: 'Fix the login loop.' })
    const doc = await until(h, r.task, 'idle')

    const c = tip(h, r.branch)
    expect(c.parents).toBe(base)
    expect(c.message).toBe(
      [
        'Fix the login redirect loop',
        '',
        'Fix the **login** redirect loop. The callback now keeps `next`.',
        '',
        'Also added a test.',
        '',
        `Full summary: ccscx show ${r.task} --verbose`,
        '',
        'Ccscx-Source: codex',
        `Ccscx-Task: ${r.task}`,
        'Ccscx-Turn: 1',
        'Ccscx-Outcome: completed',
        `Codex-Session: ${doc.codexSessionId}`,
      ].join('\n'),
    )
    expect(c.author).toBe(IDENTITY)
    expect(c.committer).toBe(IDENTITY)
    expect(c.signature).toBe('N')

    const sha = git(h.fx.repoDir, 'rev-parse', r.branch)
    expect(doc.turns).toHaveLength(1)
    expect(doc.turns[0]).toMatchObject({
      n: 1,
      outcome: 'completed',
      finalMessage: 'Fix the **login** redirect loop. The callback now keeps `next`.\n\nAlso added a test.',
      commit: sha,
      commitError: null,
      filesTouched: [{ path: 'login.ts', added: 1, removed: 0 }],
    })
    expect(doc.turns[0]!.codexTurnId).toEqual(expect.any(String))
    expect(doc.turns[0]!.endedAt).toEqual(expect.any(String))
    expect(git(r.worktree, 'status', '--porcelain')).toBe('')
  })

  it('makes no commit for a Turn with no changes and records commit: null', async () => {
    const h = await harness(defineScript({ onTurn: (turn) => turn.message('Nothing to change.', 'final_answer') }))
    const base = git(h.fx.repoDir, 'rev-parse', 'HEAD')
    const r = await h.launch({ title: 'No-op', prompt: 'Check it.' })
    const doc = await until(h, r.task, 'idle')
    expect(git(h.fx.repoDir, 'rev-parse', r.branch)).toBe(base)
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', commit: null, commitError: null, filesTouched: [] })
  })

  it('commits a Turn with no final message as WIP, with the plan and files in the body', async () => {
    const h = await harness(
      defineScript({
        async onTurn(turn) {
          await turn.plan([
            { step: 'Read the code', status: 'completed' },
            { step: 'Fix it', status: 'inProgress' },
            { step: 'Test it', status: 'pending' },
          ])
          writeFileSync(join(turn.cwd, 'a.txt'), 'one\ntwo\n')
          await turn.message('Still going.', 'commentary')
        },
      }),
    )
    const r = await h.launch({ title: 'No final', prompt: 'x' })
    const doc = await until(h, r.task, 'idle')
    expect(tip(h, r.branch).message).toBe(
      [
        'WIP: turn 1 completed',
        '',
        'Plan:',
        '✓ Read the code',
        '▸ Fix it',
        '· Test it',
        '',
        'Files:',
        'a.txt (+2 −0)',
        '',
        'Ccscx-Source: codex',
        `Ccscx-Task: ${r.task}`,
        'Ccscx-Turn: 1',
        'Ccscx-Outcome: completed',
        `Codex-Session: ${doc.codexSessionId}`,
      ].join('\n'),
    )
    expect(doc.turns[0]!.finalMessage).toBeNull()
  })

  it('attempts the commit after an interrupted Turn and returns the Task to idle', async () => {
    const h = await harness(
      defineScript({
        async onTurn(turn) {
          writeFileSync(join(turn.cwd, 'half.txt'), 'half done\n')
          await turn.waitFor('never')
        },
      }),
    )
    const r = await h.launch({ title: 'Interrupted', prompt: 'x' })
    await until(h, r.task, 'running')
    await vi.waitFor(() => expect(h.fake().status().threads[0]?.activeTurnId).toBeTruthy())
    // Something other than ccscx interrupts the Turn, so ccscx records it as lost.
    const { connectCodex } = await import('../../src/codex/adapter')
    const other = await connectCodex(h.fake().socketPath, { clientInfo: { name: 'other', title: null, version: '0' } })
    const thread = h.fake().status().threads[0]!
    await other.request('turn/interrupt', { threadId: thread.id, turnId: thread.activeTurnId! })
    other.close()

    const doc = await until(h, r.task, 'idle')
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost', commit: expect.any(String) })
    expect(tip(h, r.branch).message).toMatch(/^WIP: turn 1 interrupted \(lost\)\n[\s\S]*\nCcscx-Outcome: interrupted \(lost\)\n/)
  })

  it('attempts the commit after a failed Turn and records the failure cause', async () => {
    const h = await harness(
      defineScript({
        async onTurn(turn) {
          writeFileSync(join(turn.cwd, 'partial.txt'), 'partial\n')
          await turn.message('Got halfway: the parser is fixed.', 'final_answer')
          return turn.fail('usageLimitExceeded', 'You hit your usage limit.')
        },
      }),
    )
    const r = await h.launch({ title: 'Failed', prompt: 'x' })
    const doc = await until(h, r.task, 'idle')
    expect(doc.turns[0]).toMatchObject({ outcome: 'failed', failureCause: 'usage-limit', commit: expect.any(String) })
    expect(tip(h, r.branch).message).toMatch(/^Got halfway: the parser is fixed\n[\s\S]*\nCcscx-Outcome: failed\n/)
  })
})

describe('status', () => {
  it('shows plan, files touched, commentary, last command and tokens during a Turn, then lastTurn when idle', async () => {
    const h = await harness(
      defineScript({
        async onTurn(turn) {
          await turn.plan([
            { step: 'Find the bug', status: 'completed' },
            { step: 'Fix it', status: 'inProgress' },
          ])
          await turn.notify({
            method: 'turn/diff/updated',
            params: {
              threadId: turn.threadId,
              turnId: turn.turnId,
              diff: 'diff --git a/src/login.ts b/src/login.ts\n--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1,2 +1,3 @@\n-old\n+new\n+newer\n keep\n',
            },
          })
          await turn.message(`Checking the redirect handler. ${'x'.repeat(400)}`, 'commentary')
          await turn.command('npm test', { output: '1 failing', exitCode: 1 })
          const usage = (total: number) => ({ totalTokens: total, inputTokens: total, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 })
          await turn.notify({
            method: 'thread/tokenUsage/updated',
            params: { threadId: turn.threadId, turnId: turn.turnId, tokenUsage: { total: usage(48_000), last: usage(50_000), modelContextWindow: 250_000 } },
          })
          await turn.waitFor('go')
          await turn.message('Fixed the redirect.', 'final_answer')
        },
      }),
    )
    const r = await h.launch({ title: 'Status', prompt: 'x' })
    await vi.waitFor(async () => expect((await h.status(r.task)).progress?.tokens).toBeTruthy(), { timeout: 15_000, interval: 10 })

    const s = await h.status(r.task)
    expect(s).toMatchObject({ task: r.task, status: 'running', branch: r.branch, worktree: r.worktree, attached: true })
    expect(s.codexSession).toBe(h.doc(r.task).codexSessionId)
    expect(s.turn).toMatchObject({ n: 1, kind: 'initial' })
    expect(s.progress).toMatchObject({
      plan: [
        { step: 'Find the bug', status: 'completed' },
        { step: 'Fix it', status: 'inProgress' },
      ],
      filesTouched: [{ path: 'src/login.ts', added: 2, removed: 1 }],
      lastCommand: { command: 'npm test', exitCode: 1 },
      tokens: { total: 48_000, contextPct: 20 },
    })
    expect(s.progress!.commentary!.startsWith('Checking the redirect handler.')).toBe(true)
    expect(s.progress!.commentary!.length).toBeLessThanOrEqual(300)
    expect(s.lastTurn).toBeUndefined()

    h.fake().release('go')
    await until(h, r.task, 'idle')
    const after = await h.status(r.task)
    expect(after.status).toBe('idle')
    expect(after.turn).toBeUndefined()
    expect(after.lastTurn).toMatchObject({ n: 1, outcome: 'completed', finalMessage: 'Fixed the redirect.', tokens: { total: 48_000, contextPct: 20 } })
  })

  it('writes Progress to the Registry at most every progressWriteMs while a Turn runs', async () => {
    const h = await harness(
      defineScript({
        async onTurn(turn) {
          await turn.waitFor('plan')
          await turn.plan([{ step: 'One', status: 'inProgress' }])
          await turn.waitFor('go')
        },
      }),
    )
    const r = await h.launch({ title: 'Writes', prompt: 'x' })
    await until(h, r.task, 'running')
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]!.codexTurnId).toBeTruthy())
    h.fake().release('plan')
    await vi.waitFor(async () => expect((await h.status(r.task)).progress?.plan).toHaveLength(1))
    expect(h.doc(r.task).progress!.plan).toEqual([]) // the Turn-start write is too recent
    await h.clock.advanceAsync(2_000)
    expect(h.doc(r.task).progress!.plan).toEqual([{ step: 'One', status: 'inProgress' }])
    h.fake().release('go')
  })

  it('fails with unknown-task for a Task that does not exist', async () => {
    const h = await harness()
    await expect(h.status('nope-0000')).rejects.toMatchObject({ code: 'unknown-task' })
  })
})
