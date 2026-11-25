// One commit point (spec §5.4), on a real repo: the Worktree and HEAD checks, the commit with
// hooks, and what a failure is. This is the helper every commit point goes through (end of Turn,
// before a Turn, cleanup).
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { systemClock } from '../../src/core/clock'
import { type CommitContext, commitWorktree } from '../../src/task/commit'
import { git, makeRepo, tempDir } from '../helpers/git'
import { ManualClock } from '../helpers/manual-clock'

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

/** A repo with a Worktree on `ccscx/t1`, as a Task has it. */
function setup(): { main: string; ctx: CommitContext } {
  const main = makeRepo()
  git(main, 'config', 'user.name', 'Repo Person')
  git(main, 'config', 'user.email', 'repo.person@example.invalid')
  const worktree = join(tempDir('ccscx-wt-'), 't1')
  git(main, 'worktree', 'add', '-q', '-b', 'ccscx/t1', worktree)
  return { main, ctx: { worktree, branch: 'ccscx/t1', env: ENV, excludes: [], timeoutMs: 60_000, clock: systemClock, shell: 'inherit' } }
}

function hook(main: string, name: string, body: string): void {
  const dir = join(main, '.git', 'hooks')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

const message = () => 'Did it\n\nCcscx-Source: codex\n'

describe('a commit point', () => {
  it('commits the Worktree with the hooks run, and reports what it staged', async () => {
    const { main, ctx } = setup()
    hook(main, 'pre-commit', `echo ran > "${join(main, 'hook-ran')}"`)
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    const r = await commitWorktree(ctx, message)
    expect(r).toMatchObject({ kind: 'committed', staged: [{ path: 'a.ts', added: 1, removed: 0 }] })
    expect(git(ctx.worktree, 'log', '-1', '--format=%s')).toBe('Did it')
    expect(git(main, 'show', '-s', '--format=%an', 'ccscx/t1')).toBe('Repo Person')
    expect(git(main, 'status', '--porcelain', '--untracked-files=all')).toContain('hook-ran')
    expect(git(ctx.worktree, 'status', '--porcelain')).toBe('')
  })

  it('makes no commit when nothing changed', async () => {
    const { ctx } = setup()
    expect(await commitWorktree(ctx, message)).toEqual({ kind: 'empty' })
  })

  it('tells a failing hook apart, by name, with its output', async () => {
    const { main, ctx } = setup()
    hook(main, 'pre-commit', 'echo "src/a.ts: 2 lint errors" >&2\necho "on stdout too"\nexit 1')
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    const r = await commitWorktree(ctx, message)
    expect(r).toMatchObject({ kind: 'hook-failed', hook: 'pre-commit', timedOut: false, staged: [{ path: 'a.ts' }] })
    expect(r.kind === 'hook-failed' && r.output).toContain('src/a.ts: 2 lint errors')
    expect(r.kind === 'hook-failed' && r.output).toContain('on stdout too')
    expect(git(ctx.worktree, 'rev-list', '--count', 'HEAD')).toBe('1')
  })

  it('names a commit-msg hook that rejects the message', async () => {
    const { main, ctx } = setup()
    hook(main, 'commit-msg', 'echo "subject must start with feat:" >&2\nexit 1')
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    expect(await commitWorktree(ctx, message)).toMatchObject({ kind: 'hook-failed', hook: 'commit-msg' })
  })

  it('counts a commit that runs past its timeout as a hook failure, and kills the hook', async () => {
    const { main, ctx } = setup()
    const clock = new ManualClock()
    const marker = join(main, 'hook-started')
    hook(main, 'pre-commit', `touch "${marker}"\nsleep 30`)
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    const pending = commitWorktree({ ...ctx, clock, timeoutMs: 600_000 }, message)
    await waitForFile(marker)
    await clock.advanceAsync(600_000)
    expect(await pending).toMatchObject({ kind: 'hook-failed', hook: 'pre-commit', timedOut: true })
  })

  it('reports any other git failure as an error with git’s message, not a hook failure', async () => {
    const { main, ctx } = setup()
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    const gitdir = git(ctx.worktree, 'rev-parse', '--absolute-git-dir')
    writeFileSync(join(gitdir, 'index.lock'), '')
    const r = await commitWorktree(ctx, message)
    expect(r.kind).toBe('error')
    expect(r.kind === 'error' && r.message).toMatch(/^fatal: Unable to create '.*index\.lock': File exists\.$/)
    void main
  })

  it('commits nothing when HEAD is not the Task branch', async () => {
    const { ctx } = setup()
    git(ctx.worktree, 'checkout', '-q', '-b', 'other')
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    expect(await commitWorktree(ctx, message)).toEqual({ kind: 'branch-switched', head: 'other' })
    git(ctx.worktree, 'checkout', '-q', '--detach')
    expect(await commitWorktree(ctx, message)).toEqual({ kind: 'branch-switched', head: null })
    expect(git(ctx.worktree, 'status', '--porcelain')).toContain('a.ts')
  })

  it('is fine with a branch that was reset or has commits added', async () => {
    const { ctx } = setup()
    writeFileSync(join(ctx.worktree, 'b.ts'), 'b\n')
    git(ctx.worktree, 'add', 'b.ts')
    git(ctx.worktree, 'commit', '-q', '-m', 'by hand')
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    expect(await commitWorktree(ctx, message)).toMatchObject({ kind: 'committed' })
  })

  it('reports a Worktree whose directory or git metadata is gone', async () => {
    const { main, ctx } = setup()
    const gitdir = git(ctx.worktree, 'rev-parse', '--absolute-git-dir')
    rmSync(gitdir, { recursive: true, force: true })
    expect(await commitWorktree(ctx, message)).toMatchObject({ kind: 'worktree-missing' })
    rmSync(ctx.worktree, { recursive: true, force: true })
    const r = await commitWorktree(ctx, message)
    expect(r).toMatchObject({ kind: 'worktree-missing' })
    expect(r.kind === 'worktree-missing' && r.message).toContain(ctx.worktree)
    void main
  })

  it('runs the commit, and so its hooks, under `$SHELL -lc` with `shell: login`', async () => {
    const { main, ctx } = setup()
    const bin = tempDir('ccscx-shell-')
    const shell = join(bin, 'login-sh')
    writeFileSync(shell, `#!/bin/sh\necho "$@" > "${join(bin, 'argv')}"\nexport FROM_PROFILE=yes\nexec /bin/sh "$@"\n`)
    chmodSync(shell, 0o755)
    hook(main, 'pre-commit', `echo "$FROM_PROFILE" > "${join(bin, 'hook-env')}"`)
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    expect(await commitWorktree({ ...ctx, shell: 'login', env: { ...ENV, SHELL: shell } }, message)).toMatchObject({ kind: 'committed' })
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(join(bin, 'argv'), 'utf8')).toMatch(/^-lc exec git .* commit /)
    expect(readFileSync(join(bin, 'hook-env'), 'utf8').trim()).toBe('yes')
  })

  it('skips the hooks only when told to (the forced cleanup commit)', async () => {
    const { main, ctx } = setup()
    hook(main, 'pre-commit', 'exit 1')
    writeFileSync(join(ctx.worktree, 'a.ts'), 'a\n')
    expect(await commitWorktree({ ...ctx, noVerify: true }, message)).toMatchObject({ kind: 'committed' })
  })
})

async function waitForFile(path: string): Promise<void> {
  const { existsSync } = await import('node:fs')
  for (let i = 0; i < 500 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 10))
  if (!existsSync(path)) throw new Error(`${path} never appeared`)
}
