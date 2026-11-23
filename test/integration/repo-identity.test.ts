import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveRepo } from '../../src/core/repo'
import { git, makeRepo, tempDir } from '../helpers/git'

describe('repo identity', () => {
  it('is the canonical git common dir of the Main checkout', async () => {
    const repo = makeRepo()
    const r = await resolveRepo(repo)
    expect(r.identity).toBe(join(repo, '.git'))
    expect(r.hash).toMatch(/^[0-9a-f]{12}$/)
  })

  it('resolves the same from a subdirectory', async () => {
    const repo = makeRepo()
    mkdirSync(join(repo, 'a', 'b'), { recursive: true })
    expect(await resolveRepo(join(repo, 'a', 'b'))).toEqual(await resolveRepo(repo))
  })

  it('resolves the same from a linked worktree', async () => {
    const repo = makeRepo()
    const wt = join(tempDir('ccscx-wt-'), 'task')
    git(repo, 'worktree', 'add', '-q', '-b', 'ccscx/task', wt)
    const fromWorktree = await resolveRepo(wt)
    expect(fromWorktree.identity).toBe(join(repo, '.git'))
    expect(fromWorktree).toEqual(await resolveRepo(repo))
  })

  it('resolves the same through a symlinked path', async () => {
    const repo = makeRepo()
    const link = join(tempDir(), 'link')
    symlinkSync(repo, link)
    expect(await resolveRepo(link)).toEqual(await resolveRepo(repo))
  })

  it('fails with not-a-repo outside a repo', async () => {
    const dir = tempDir()
    await expect(resolveRepo(dir, { ...process.env, GIT_CEILING_DIRECTORIES: dir })).rejects.toMatchObject({
      code: 'not-a-repo',
    })
  })
})
