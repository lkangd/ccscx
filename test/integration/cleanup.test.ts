// `cleanup(task, deleteBranch?, force?)` (spec §5.5, §7.1, §12): the final commit with hooks, the
// Worktree removed, the branch kept (with its last tip recorded) unless `deleteBranch` finds its work
// already in `baseBranch`, and the CLI twin with its Attached-owner guard and `cleaned up` push.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { socketInbox } from '../../src/mcp/inbox'
import { defineScript } from '../fake-app-server/fake'
import { cli } from '../helpers/cli'
import { git } from '../helpers/git'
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

/** Each Turn writes `turn-<i>.txt` and says so. */
const working = defineScript({
  async onTurn(turn) {
    writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), `${turn.turnIndex}\n`)
    await turn.message(`Wrote turn ${turn.turnIndex + 1}.`, 'final_answer')
  },
})

/** Launches from the session and waits for the first Turn to end. */
async function launchedIdle(h: TaskHarness, m: McpHarness): Promise<{ task: string; branch: string; worktree: string }> {
  const r = (await m.call('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })) as { task: string; branch: string; worktree: string }
  await vi.waitFor(() => expect(h.doc(r.task).status).toBe('idle'), WAIT)
  return r
}

const short = (sha: string) => sha.slice(0, 7)

describe('cleanup', () => {
  it('removes the Worktree, keeps the branch by default and records its last tip', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const { task, branch, worktree } = await launchedIdle(h, s.m)
    const tip = git(h.fx.repoDir, 'rev-parse', branch)

    expect(await s.m.call('cleanup', { task })).toEqual({ cleanedUp: true, worktreeRemoved: worktree, branch: `${branch} kept at ${short(tip)}` })

    expect(existsSync(worktree)).toBe(false)
    expect(git(h.fx.repoDir, 'worktree', 'list', '--porcelain')).not.toContain(worktree)
    expect(git(h.fx.repoDir, 'rev-parse', branch)).toBe(tip)
    const doc = h.doc(task)
    expect(doc.status).toBe('cleaned-up')
    expect(doc.cleanup).toMatchObject({ state: 'done', deleteBranch: false, forced: false, branchTip: tip, branchDeleted: false })
  })
})

/** A hook in the Main checkout's hooks dir, which every Worktree of the repo runs. */
function hook(h: TaskHarness, name: string, body: string): void {
  const dir = join(h.fx.repoDir, '.git', 'hooks')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

describe('the final commit', () => {
  it('commits stray changes with hooks before the Worktree goes', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const { task, branch, worktree } = await launchedIdle(h, s.m)
    writeFileSync(join(worktree, 'notes.md'), 'by hand\n')

    const r = (await s.m.call('cleanup', { task })) as { branch: string }
    const tip = git(h.fx.repoDir, 'rev-parse', branch)
    expect(r.branch).toBe(`${branch} kept at ${short(tip)}`)
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%B', branch)).toBe(
      `Changes at cleanup\n\nFiles:\nnotes.md (+1 −0)\n\nCcscx-Source: cleanup\nCcscx-Task: ${task}`,
    )
    expect(h.doc(task).cleanup?.branchTip).toBe(tip)
  })

  it('is refused with uncommitted: hook-failed, listing the paths; force commits them with --no-verify', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const { task, branch, worktree } = await launchedIdle(h, s.m)
    hook(h, 'pre-commit', 'echo "lint failed" >&2; exit 1')
    writeFileSync(join(worktree, 'notes.md'), 'by hand\n')
    writeFileSync(join(worktree, 'b.txt'), 'b\n')
    const before = git(h.fx.repoDir, 'rev-parse', branch)

    expect(await s.m.call('cleanup', { task, force: true })).toMatchObject({ error: 'force-without-refusal' })
    expect(git(h.fx.repoDir, 'rev-parse', branch)).toBe(before)

    expect(await s.m.call('cleanup', { task })).toEqual({
      error: 'uncommitted',
      message: 'hook-failed: pre-commit refused the cleanup commit of b.txt, notes.md. Nothing was removed.',
      hint: `fix it in the Worktree, send(task=${task}, prompt=…) to have Codex fix it, or cleanup(task=${task}, force=true) to commit it with --no-verify`,
    })
    expect(existsSync(worktree)).toBe(true)
    expect(git(h.fx.repoDir, 'rev-parse', branch)).toBe(before)
    expect(h.doc(task)).toMatchObject({ status: 'idle', cleanup: null })

    expect(await s.m.call('cleanup', { task, force: true })).toMatchObject({ cleanedUp: true })
    expect(git(h.fx.repoDir, 'log', '-1', '--format=%B', branch)).toBe(
      `WIP (hooks skipped): changes at cleanup\n\nFiles:\nb.txt (+1 −0)\nnotes.md (+1 −0)\n\nCcscx-Source: cleanup\nCcscx-Task: ${task}\nCcscx-Hooks: skipped`,
    )
    expect(existsSync(worktree)).toBe(false)
    expect(h.doc(task).cleanup).toMatchObject({ state: 'done', forced: true })
  })
})

describe('cleanup(deleteBranch)', () => {
  it('accepts first-call force when ordinary cleanup would delete the branch', async () => {
    const h = await harness({ script: working })
    const { m } = await session(h)
    const { task, branch } = await launchedIdle(h, m)
    git(h.fx.repoDir, 'merge', '--ff-only', branch)
    expect(await m.call('cleanup', { task, deleteBranch: true, force: true })).toMatchObject({ branch: `${branch} deleted` })
  })

  it('is refused while the branch has work not in baseBranch, and deletes it once merged', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const { task, branch, worktree } = await launchedIdle(h, s.m)

    expect(await s.m.call('cleanup', { task, deleteBranch: true })).toEqual({
      error: 'unmerged',
      message: `1 commit(s) on ${branch} are not in main. Nothing was removed.`,
      hint: `merge it into main first, cleanup(task=${task}) keeps the branch, or cleanup(task=${task}, deleteBranch=true, force=true) deletes it anyway`,
    })
    expect(existsSync(worktree)).toBe(true)
    expect(h.doc(task)).toMatchObject({ status: 'idle', cleanup: null })

    git(h.fx.repoDir, 'merge', '-q', '--no-ff', '-m', 'Merge the Task', branch)
    const tip = git(h.fx.repoDir, 'rev-parse', branch)
    expect(await s.m.call('cleanup', { task, deleteBranch: true })).toEqual({ cleanedUp: true, worktreeRemoved: worktree, branch: `${branch} deleted` })
    expect(existsSync(worktree)).toBe(false)
    expect(git(h.fx.repoDir, 'branch', '--list', branch)).toBe('')
    expect(h.doc(task).cleanup).toMatchObject({ state: 'done', deleteBranch: true, branchTip: tip, branchDeleted: true })
  })

  it('counts work cherry-picked into baseBranch as merged', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const { task, branch } = await launchedIdle(h, s.m)
    git(h.fx.repoDir, 'cherry-pick', branch)
    expect(await s.m.call('cleanup', { task, deleteBranch: true })).toMatchObject({ cleanedUp: true, branch: `${branch} deleted` })
  })

  it('deletes an unmerged branch with force, and needs force when there is no base branch', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const forced = await launchedIdle(h, s.m)
    const args = { task: forced.task, deleteBranch: true }
    const tip = git(h.fx.repoDir, 'rev-parse', forced.branch)
    expect(await s.m.call('cleanup', { ...args, force: true })).toMatchObject({
      error: 'force-without-refusal',
      hint: `Call cleanup(task=${forced.task}, deleteBranch=true) without force first.`,
    })
    expect(existsSync(forced.worktree)).toBe(true)
    expect(git(h.fx.repoDir, 'rev-parse', forced.branch)).toBe(tip)
    expect(h.doc(forced.task)).toMatchObject({ status: 'idle', cleanup: null })
    expect(await s.m.call('cleanup', args)).toMatchObject({ error: 'unmerged' })
    expect(await s.m.call('cleanup', { task: forced.task, deleteBranch: true, force: true })).toMatchObject({ branch: `${forced.branch} deleted` })
    expect(git(h.fx.repoDir, 'branch', '--list', forced.branch)).toBe('')

    const head = git(h.fx.repoDir, 'rev-parse', 'HEAD')
    const r = (await s.m.call('launch', { title: 'Detached', prompt: 'Do it.', base: head })) as { task: string; branch: string }
    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('idle'), WAIT)
    expect(await s.m.call('cleanup', { task: r.task, deleteBranch: true })).toMatchObject({
      error: 'unmerged',
      message: `${r.branch} can't be checked for unmerged work: it was launched from a commit, not a branch. Nothing was removed.`,
    })
    expect(await s.m.call('cleanup', { task: r.task, deleteBranch: true, force: true })).toMatchObject({ branch: `${r.branch} deleted` })
  })
})

/** Each Turn writes `turn-<i>.txt`, then waits for gate `go<i>` (after an Ask if its prompt says ASK). */
const gated = defineScript({
  async onTurn(turn) {
    writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), turn.text)
    if (turn.text.includes('ASK')) await turn.callTool('ask', { question: 'Which one?' })
    await turn.waitFor(`go${turn.turnIndex}`)
    await turn.message(`Did turn ${turn.turnIndex + 1}.`, 'final_answer')
  },
})

describe('cleanup of a busy Task', () => {
  it('allows first-call force to interrupt a running Task', async () => {
    const h = await harness({ script: gated })
    const { m } = await session(h)
    const { task } = await m.call<{ task: string }>('launch', { title: 'Stop me', prompt: 'Wait for the gate.' })
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    expect(await m.call('cleanup', { task, force: true })).toMatchObject({ cleanedUp: true })
    expect(h.doc(task).turns[0]?.outcome).toBe('interrupted')
  })

  it('is refused with task-busy while a Turn runs; force interrupts it first, silently, and commits its work', async () => {
    const h = await harness({ script: gated })
    const s = await session(h)
    const r = (await s.m.call('launch', { title: 'Fix login redirect', prompt: 'Fix the loop.' })) as { task: string; branch: string }
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT)
    await s.m.call('send', { task: r.task, prompt: 'Then document it.' })

    expect(await s.m.call('cleanup', { task: r.task })).toEqual({
      error: 'task-busy',
      message: `Task ${r.task} is running.`,
      hint: `interrupt(task=${r.task}) first, or cleanup(task=${r.task}, force=true)`,
    })

    const result = (await s.m.call('cleanup', { task: r.task, force: true })) as { branch: string }
    const doc = h.doc(r.task)
    expect(doc.status).toBe('cleaned-up')
    expect(doc.turns).toHaveLength(1) // the queued Turn never started
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'requested', interruptedBy: 'owner' })
    expect(doc.turns[0]!.commit).toBeTruthy()
    expect(result.branch).toBe(`${r.branch} kept at ${short(doc.turns[0]!.commit!)}`)
    expect(git(h.fx.repoDir, 'show', '--name-only', '--format=', r.branch)).toBe('turn-0.txt')
    expect(doc.delivery.turnsDelivered).toBe(1)
    await new Promise((res) => setTimeout(res, 100))
    expect(s.inbox.contents()).toEqual([])
  })

  it('interrupts a Task awaiting a reply with force, closing its Ask', async () => {
    const h = await harness({ script: gated })
    const s = await session(h)
    const r = (await s.m.call('launch', { title: 'Ask first', prompt: 'ASK then work.' })) as { task: string }
    await vi.waitFor(() => expect(h.doc(r.task).status).toBe('awaiting-reply'), WAIT)
    expect(await s.m.call('cleanup', { task: r.task })).toMatchObject({ error: 'task-busy', message: `Task ${r.task} is awaiting-reply.` })
    expect(await s.m.call('cleanup', { task: r.task, force: true })).toMatchObject({ cleanedUp: true })
    expect(h.doc(r.task).asks[0]?.state).toBe('closed')
  })

  it('refuses every later call on the Task with cleaned-up', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const { task } = await launchedIdle(h, s.m)
    await s.m.call('cleanup', { task })
    for (const [tool, args] of [
      ['cleanup', {}],
      ['send', { prompt: 'More.' }],
      ['steer', { text: 'More.' }],
    ] as const)
      expect(await s.m.call(tool, { task, ...args })).toMatchObject({ error: 'cleaned-up' })
  })
})

describe('the CLI twin', () => {
  it('allows --force on the first call for an unmerged branch', async () => {
    const h = await harness({ script: working })
    const { m } = await session(h)
    const { task, branch } = await launchedIdle(h, m)
    const result = await cli(h.fx.env, ['cleanup', '-C', h.fx.repoDir, task, '--yes', '--delete-branch', '--force', '--json'])
    expect(result.json()).toMatchObject({ cleanedUp: true, branch: `${branch} deleted` })
  })

  it('asks for --yes while the owner is Attached, then the owner gets cleaned up', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const { task, branch, worktree } = await launchedIdle(h, s.m)
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(1), WAIT) // turn 1's finished

    const refused = await cli(h.fx.env, ['cleanup', '-C', h.fx.repoDir, task, '--delete-branch'])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toBe(
      `ccscx: needs-confirmation: Task ${task} belongs to a Planning session that is attached; cleaning it up from here needs --yes\n→ ccscx cleanup ${task} --yes\n`,
    )
    expect(existsSync(worktree)).toBe(true)

    const unmerged = await cli(h.fx.env, ['cleanup', '-C', h.fx.repoDir, task, '--delete-branch', '--yes'])
    expect(unmerged.code).toBe(1)
    expect(unmerged.stderr).toBe(
      `ccscx: unmerged: 1 commit(s) on ${branch} are not in main. Nothing was removed.\n` +
        `→ merge it into main first, ccscx cleanup ${task} keeps the branch, or ccscx cleanup ${task} --delete-branch --force deletes it anyway\n`,
    )

    const tip = git(h.fx.repoDir, 'rev-parse', branch)
    const r = await cli(h.fx.env, ['cleanup', '-C', h.fx.repoDir, task, '--yes'])
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(`${task} cleaned up: worktree ${worktree} removed; branch ${branch} kept at ${short(tip)}\n`)
    await vi.waitFor(() => expect(s.inbox.contents()).toHaveLength(2), WAIT)
    expect(s.inbox.contents()[1]).toBe(
      `[ccscx] Task ${task} "Fix login redirect" cleaned up: the human cleaned up this Task from the CLI. Its Worktree is removed; branch ${branch} kept at ${short(tip)}.`,
    )
  })

  it('needs no --yes and pushes nothing when nobody owns the Task', async () => {
    const h = await harness({ script: working })
    const launched = await cli(h.fx.env, ['launch', '-C', h.fx.repoDir, '--title', 'From the CLI', 'Do it.', '--json'])
    const { task } = launched.json() as { task: string }
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
    const r = await cli(h.fx.env, ['cleanup', '-C', h.fx.repoDir, task, '--json'])
    expect(r.code).toBe(0)
    expect(r.json()).toMatchObject({ cleanedUp: true, branch: expect.stringMatching(/ kept at [0-9a-f]{7}$/) })
  })
})

describe('cleanup of a worktree-missing Task', () => {
  it('skips the commit, prunes git’s record of the Worktree and keeps the branch', async () => {
    const h = await harness({ script: working })
    const s = await session(h)
    const { task, branch, worktree } = await launchedIdle(h, s.m)
    rmSync(worktree, { recursive: true, force: true })
    const tip = git(h.fx.repoDir, 'rev-parse', branch)

    expect(await s.m.call('cleanup', { task })).toEqual({ cleanedUp: true, worktreeRemoved: worktree, branch: `${branch} kept at ${short(tip)}` })
    expect(git(h.fx.repoDir, 'worktree', 'list', '--porcelain')).not.toContain(worktree)
    expect(h.doc(task).status).toBe('cleaned-up')
  })
})
