// Expanding `.ccscx.json` `sharedPaths` against the Main checkout (spec §5.2, §9.1): `*` and `**`
// only, every match a path to link, and a pattern that matches nothing skipped.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { expandSharedPaths } from '../../src/task/shared-paths'
import { tempDir } from '../helpers/git'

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
