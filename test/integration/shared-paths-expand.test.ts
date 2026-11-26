// Expanding `.ccscx.json` `sharedPaths` against the Main checkout (spec §5.2, §9.1): `*` and `**`
// only, every match a path to link, and a pattern that matches nothing skipped.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CcscxError } from '../../src/core/errors'
import { expandSharedPaths, linkSharedPaths } from '../../src/task/shared-paths'
import { git, makeRepo, tempDir } from '../helpers/git'

function tree(paths: string[]): string {
  const root = tempDir('ccscx-main-')
  for (const p of paths) {
    const abs = join(root, p)
    if (p.endsWith('/')) mkdirSync(abs, { recursive: true })
    else {
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, 'x')
    }
  }
  return root
}

describe('expandSharedPaths', () => {
  it('links literal paths that exist and skips the ones that do not', async () => {
    const main = tree(['node_modules/a/index.js', '.env'])
    expect(await expandSharedPaths(main, ['node_modules', '.env', '.env.local'])).toEqual({
      paths: ['.env', 'node_modules'],
      skipped: ['.env.local'],
    })
  })

  it('expands * within one path segment, dotfiles included', async () => {
    const main = tree(['.env', '.env.local', 'env.txt', 'config/.env.test'])
    expect(await expandSharedPaths(main, ['.env*'])).toEqual({ paths: ['.env', '.env.local'], skipped: [] })
  })

  it('expands ** across any number of directories, without entering .git or links', async () => {
    const main = tree([
      'node_modules/x.js',
      'packages/a/node_modules/y.js',
      'packages/b/c/node_modules/z.js',
      '.git/node_modules/',
      'other/',
    ])
    symlinkSync(join(main, 'packages'), join(main, 'other/loop'))
    expect(await expandSharedPaths(main, ['**/node_modules'])).toEqual({
      paths: ['node_modules', 'packages/a/node_modules', 'packages/b/c/node_modules'],
      skipped: [],
    })
    expect(await expandSharedPaths(main, ['packages/*/node_modules'])).toEqual({ paths: ['packages/a/node_modules'], skipped: [] })
  })

  it('skips a glob that matches nothing, and keeps only the outermost of nested matches', async () => {
    const main = tree(['node_modules/pkg/.env', 'apps/web/.env'])
    expect(await expandSharedPaths(main, ['*.log', 'node_modules', '**/.env'])).toEqual({
      paths: ['apps/web/.env', 'node_modules'],
      skipped: ['*.log'],
    })
  })
})

describe('linkSharedPaths', () => {
  const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e)

  it('fails with a ccscx error code: a tracked Shared path, or one already in the Worktree', async () => {
    const main = makeRepo()
    writeFileSync(join(main, '.env'), 'SECRET=1')
    git(main, 'add', '.env')
    git(main, 'commit', '-q', '-m', 'track .env')
    const ctx = { main, worktree: makeRepo(), env: process.env }

    const tracked = await failure(linkSharedPaths(ctx, { paths: ['.env'], skipped: [] }))
    expect(tracked).toBeInstanceOf(CcscxError)
    expect(tracked).toMatchObject({ code: 'shared-path-tracked', message: expect.stringContaining('.env is tracked by git') })

    writeFileSync(join(main, 'cache'), 'x')
    writeFileSync(join(ctx.worktree, 'cache'), 'already here')
    const exists = await failure(linkSharedPaths(ctx, { paths: ['cache'], skipped: [] }))
    expect(exists).toMatchObject({ code: 'shared-path-exists', message: 'Shared path cache already exists in the Worktree' })
  })
})
