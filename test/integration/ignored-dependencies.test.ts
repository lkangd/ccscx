import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runDoctor } from '../../src/doctor/doctor'
import { ignoredDependencyWarnings } from '../../src/task/ignored-dependencies'
import { git, tempDir } from '../helpers/git'

let main: string
beforeEach(() => {
  main = tempDir()
  git(main, 'init', '-q')
  writeFileSync(join(main, '.gitignore'), 'node_modules/\n')
  mkdirSync(join(main, 'node_modules'))
})
afterEach(() => rmSync(main, { recursive: true, force: true }))

const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const warnings = (patterns: string[] = [], subpath = '') => ignoredDependencyWarnings(main, subpath, patterns, env)

it('gives the exact config edit and suggests generated directories, without predicting commit failure', async () => {
  expect(await warnings()).toEqual(['The Worktree will lack gitignored node_modules. In .ccscx.json, set "sharedPaths": ["node_modules"]. Add any ignored generated directories the Task needs, too.'])
})

it.each(['package.json', '.git/hooks/commit-msg', '.husky', 'lefthook.yml', '.pre-commit-config.yaml'])('warns commits will fail for %s', async (marker) => {
  if (marker === '.husky') mkdirSync(join(main, marker))
  else writeFileSync(join(main, marker), marker === 'package.json' ? '{"husky":{"hooks":{"commit-msg":"lint"}}}' : 'husky-run', { mode: 0o755 })
  expect((await warnings())[0]).toContain('commits will fail')
})

it('detects a Husky script behind a symlink', async () => {
  writeFileSync(join(main, 'hook-script'), 'husky-run')
  symlinkSync('../../hook-script', join(main, '.git/hooks/commit-msg'))
  expect((await warnings())[0]).toContain('commits will fail')
})

it('ignores covered, nonignored and absent directories', async () => {
  expect(await warnings(['node_modules'])).toEqual([])
  writeFileSync(join(main, '.gitignore'), '')
  expect(await warnings()).toEqual([])
  rmSync(join(main, 'node_modules'), { recursive: true })
  writeFileSync(join(main, '.gitignore'), 'node_modules/\n')
  expect(await warnings()).toEqual([])
})

it('checks the cwd package root, preserving other patterns and respecting glob or ancestor coverage', async () => {
  mkdirSync(join(main, 'packages/app/src'), { recursive: true })
  mkdirSync(join(main, 'packages/app/node_modules'))
  writeFileSync(join(main, 'packages/app/package.json'), '{}')
  const subpath = 'packages/app/src'
  expect(await warnings(['node_*'], subpath)).toEqual([expect.stringContaining('"sharedPaths": ["node_*", "packages/app/node_modules"]')])
  expect(await warnings(['node_*', 'packages/*'], subpath)).toEqual([])
})

it('doctor reports the package-specific fix when run below the package root', async () => {
  mkdirSync(join(main, 'app/src'), { recursive: true })
  mkdirSync(join(main, 'app/node_modules'))
  writeFileSync(join(main, 'app/package.json'), '{}')
  writeFileSync(join(main, '.ccscx.json'), '{"sharedPaths":["node_modules"]}')
  const report = await runDoctor({ cwd: join(main, 'app/src'), env: { PATH: env.PATH, HOME: main, CCSCX_HOME: join(main, '.test-home') } })
  expect(report.checks).toContainEqual({ check: 'ignored dependencies', status: 'warn', text: expect.stringContaining('"sharedPaths": ["node_modules", "app/node_modules"]') })
})
