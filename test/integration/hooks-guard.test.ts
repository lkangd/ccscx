// A Task must not be able to change what git runs at commit time (spec §4.3, §5.4). The sandbox
// keeps the repo's git dir read-only; this covers the commit point's own check, for a change that
// got there anyway: the hooks or the hook config changed while Codex ran, so the commit is refused
// and no hook runs.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineScript, type FakeScript } from '../fake-app-server/fake'
import { git, tempDir } from '../helpers/git'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const WAIT = { timeout: 8_000, interval: 10 }

async function harness(script: FakeScript): Promise<TaskHarness> {
  const h = await taskHarness({ script })
  cleanups.push(() => h.close())
  return h
}

function writeHook(dir: string, name: string, body: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

/** The git common dir of the checkout at `cwd`, as Codex would find it from the Worktree. */
function commonDir(cwd: string): string {
  return resolve(cwd, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' }).trim())
}

async function idle(h: TaskHarness, id: string) {
  await vi.waitFor(() => expect(h.doc(id).status).toMatch(/^(idle|failed)$/), WAIT)
  return h.doc(id)
}

describe('the commit point after the hooks changed during a Turn', () => {
  it('refuses the commit and runs no hook when a fix-up Turn rewrote the pre-commit hook', async () => {
    const marker = join(tempDir('ccscx-hook-ran-'), 'ran')
    const script = defineScript({
      async onTurn(turn) {
        writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), 'x\n')
        // The fix-up "fixes" the hook instead of the code, out of band (the fake has no sandbox).
        if (turn.turnIndex === 1) writeHook(join(commonDir(turn.cwd), 'hooks'), 'pre-commit', `touch '${marker}'\nexit 0`)
        await turn.message(turn.turnIndex === 0 ? 'Added the feature.' : 'Fixed the hook.', 'final_answer')
      },
    })
    const h = await harness(script)
    writeHook(join(h.fx.repoDir, '.git', 'hooks'), 'pre-commit', 'echo "lint failed" >&2\nexit 1')
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    const doc = await idle(h, r.task)

    expect(doc.turns.map((t) => [t.n, t.kind, t.commit])).toEqual([
      [1, 'initial', null],
      [2, 'hook-fix', null],
    ])
    expect(doc.turns[0]!.commitError).toBe('hook-failed')
    expect(doc.turns[1]!.commitError).toMatch(/^hooks-changed: .*pre-commit/)
    expect(existsSync(marker)).toBe(false) // the rewritten hook never ran
    expect(doc.turns[0]!.hookFixResult).toMatchObject({ attempts: 1, result: 'gave-up' })
    // The fix-up was told to fix the work, not the hook.
    const fixup = h.fake().wire.find((w) => w.dir === 'in' && (w.msg as { method?: string }).method === 'turn/start' && JSON.stringify(w.msg).includes('fix-up attempt'))
    expect(JSON.stringify(fixup?.msg)).toContain('Fix your work, not the hook')
    expect(git(h.fx.repoDir, 'rev-list', '--count', `${doc.worktree.baseCommit}..${r.branch}`)).toBe('0')
  })

  it('keeps refusing in later Turns until the hooks are put back, then commits', async () => {
    const marker = join(tempDir('ccscx-hook-ran-'), 'ran')
    const script = defineScript({
      async onTurn(turn) {
        writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), 'x\n')
        if (turn.turnIndex === 0) writeHook(join(commonDir(turn.cwd), 'hooks'), 'pre-commit', `touch '${marker}'\nexit 0`)
        await turn.message(`Turn ${turn.turnIndex + 1} done.`, 'final_answer')
      },
    })
    const h = await harness(script)
    const hooks = join(h.fx.repoDir, '.git', 'hooks')
    writeHook(hooks, 'pre-commit', 'exit 0')
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.endedAt).toBeTruthy(), WAIT)
    await idle(h, r.task)

    // A follow-up while the hook is still the Turn's: its pre-Turn and end-of-Turn commits refuse.
    await h.client.request('send', { task: r.task, prompt: 'More.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    let doc = await idle(h, r.task)
    expect(doc.turns.map((t) => [t.commit, t.preTurnCommit, isRefused(t.commitError)])).toEqual([
      [null, null, true],
      [null, null, true],
    ])
    expect(existsSync(marker)).toBe(false)

    // Put back, the next commit point commits everything left.
    writeHook(hooks, 'pre-commit', 'exit 0')
    await h.client.request('send', { task: r.task, prompt: 'Last.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[2]?.endedAt).toBeTruthy(), WAIT)
    doc = await idle(h, r.task)
    expect(doc.turns[2]!.preTurnCommit).toBeTruthy()
    expect(doc.turns[2]!.commit).toBeTruthy()
    expect(doc.turns[2]!.commitError).toBeNull()
    expect(git(h.fx.repoDir, 'show', '--name-only', '--format=', doc.turns[2]!.preTurnCommit!).split('\n').sort()).toEqual(['turn-0.txt', 'turn-1.txt'])
    expect(existsSync(marker)).toBe(false)
  })

  it('refuses cleanup while the hooks are still the Turn’s, and runs none with force', async () => {
    const marker = join(tempDir('ccscx-hook-ran-'), 'ran')
    const script = defineScript({
      async onTurn(turn) {
        writeFileSync(join(turn.cwd, 'work.txt'), 'x\n')
        writeHook(join(commonDir(turn.cwd), 'hooks'), 'pre-commit', `touch '${marker}'\nexit 0`)
        await turn.message('Done.', 'final_answer')
      },
    })
    const h = await harness(script)
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.endedAt).toBeTruthy(), WAIT)
    await idle(h, r.task)

    await expect(h.client.request('cleanup', { task: r.task })).rejects.toMatchObject({ code: 'uncommitted', message: expect.stringMatching(/^hooks-changed: /) })
    expect(existsSync(join(r.worktree, 'work.txt'))).toBe(true)
    await h.client.request('cleanup', { task: r.task, force: true })
    expect(h.doc(r.task).status).toBe('cleaned-up')
    expect(existsSync(marker)).toBe(false)
  })

  it('accepts hooks the human changes between Turns', async () => {
    const marker = join(tempDir('ccscx-hook-ran-'), 'ran')
    const script = defineScript({
      async onTurn(turn) {
        writeFileSync(join(turn.cwd, `turn-${turn.turnIndex}.txt`), 'x\n')
        await turn.message(`Turn ${turn.turnIndex + 1} done.`, 'final_answer')
      },
    })
    const h = await harness(script)
    const r = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.commit).toBeTruthy(), WAIT)
    await idle(h, r.task)
    writeHook(join(h.fx.repoDir, '.git', 'hooks'), 'pre-commit', `touch '${marker}'\nexit 0`)
    git(h.fx.repoDir, 'config', 'core.fsmonitor', 'false')
    await h.client.request('send', { task: r.task, prompt: 'More.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[1]?.endedAt).toBeTruthy(), WAIT)
    const doc = await idle(h, r.task)
    expect(doc.turns[1]!.commit).toBeTruthy()
    expect(existsSync(marker)).toBe(true)
  })
})

describe('the sandbox policy on thread/start and turn/start', () => {
  const quiet = defineScript({ onTurn: (turn) => turn.message('Nothing to do.', 'final_answer') })

  async function sent(h: TaskHarness) {
    const r = await h.launch({ title: 'Look', prompt: 'Look.' })
    await vi.waitFor(() => expect(h.doc(r.task).turns[0]?.endedAt).toBeTruthy(), WAIT)
    const params = (method: string) =>
      (h.fake().wire.find((w) => w.dir === 'in' && (w.msg as { method?: string }).method === method)!.msg as unknown as { params: Record<string, any> }).params
    return { r, thread: params('thread/start'), turn: params('turn/start') }
  }

  it("never makes the repo's hooks dir or git config writable", async () => {
    const h = await harness(quiet)
    const { r, thread, turn } = await sent(h)
    const gitDir = join(h.fx.repoDir, '.git')
    const roots: string[] = turn.sandboxPolicy.writableRoots
    expect(roots).toEqual([r.worktree])
    expect(thread.config['sandbox_workspace_write.writable_roots']).toEqual(roots)
    for (const p of [join(gitDir, 'hooks', 'pre-commit'), join(gitDir, 'config'), h.fx.repoDir])
      expect(roots.filter((root) => p === root || p.startsWith(`${root}/`))).toEqual([])
    // The repo is in /var/tmp, below neither /tmp nor $TMPDIR, so both stay writable.
    expect(turn.sandboxPolicy).toMatchObject({ excludeSlashTmp: false, excludeTmpdirEnvVar: false })
    expect(thread.config).toMatchObject({ 'sandbox_workspace_write.exclude_slash_tmp': false, 'sandbox_workspace_write.exclude_tmpdir_env_var': false })
  })

  it('takes $TMPDIR away from the sandbox when the repo is below it', async () => {
    const h = await taskHarness({ script: quiet, env: { TMPDIR: '/var/tmp/' } })
    cleanups.push(() => h.close())
    const { thread, turn } = await sent(h)
    expect(turn.sandboxPolicy).toMatchObject({ excludeSlashTmp: false, excludeTmpdirEnvVar: true })
    expect(thread.config).toMatchObject({ 'sandbox_workspace_write.exclude_slash_tmp': false, 'sandbox_workspace_write.exclude_tmpdir_env_var': true })
  })
})

function isRefused(commitError: string | null): boolean {
  return /^hooks-changed: /.test(commitError ?? '')
}
