// A cleanup killed after its intent is written (crashPoint `cleanup.after-intent`, spec §13.2) is
// finished by the next Supervisor's startup, from the persisted intent (spec §5.5, §11).
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ccscxPaths, registryDir, resolveHome } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import type { TaskDoc } from '../../src/registry/types'
import { connectSupervisor, type SupervisorClient } from '../../src/supervisor/client'
import { bundlePath, bundleScript } from '../helpers/bundle'
import { git, makeRepo, shortTempDir, tempDir } from '../helpers/git'

let fakeBin: string
let fakeScript: string
beforeAll(async () => {
  fakeBin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
  fakeScript = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-commit.ts', import.meta.url)))
})

const pids = new Set<number>()
const clients: SupervisorClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
  pids.clear()
})

const WAIT = { timeout: 15_000, interval: 50 }

describe('a cleanup cut short by a crash', () => {
  it('is finished by the next startup: stray changes committed, the Worktree removed, the branch kept', async () => {
    const repoDir = makeRepo()
    git(repoDir, 'config', 'user.name', 'Repo Person')
    git(repoDir, 'config', 'user.email', 'repo.person@example.invalid')
    const home = shortTempDir()
    const bin = tempDir()
    const wrapper = join(bin, 'codex')
    writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fakeBin}' "$@"\n`)
    chmodSync(wrapper, 0o755)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CCSCX_HOME: home,
      CCSCX_CODEX_PATH: wrapper,
      CCSCX_FAKE_SCRIPT: fakeScript,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    }
    delete env.CCSCX_TEST_TIMINGS
    delete env.CCSCX_TEST_CRASH_AT
    const repo = await resolveRepo(repoDir)
    const paths = ccscxPaths(home, repo.hash)
    const docOf = (id: string) => JSON.parse(readFileSync(join(registryDir(repo.identity, resolveHome(env)), 'tasks', `${id}.json`), 'utf8')) as TaskDoc

    // The first Supervisor dies right after it writes the cleanup intent.
    const first = await connectSupervisor({ cwd: repoDir, env: { ...env, CCSCX_TEST_CRASH_AT: 'cleanup.after-intent' }, bundlePath, ownerId: null })
    clients.push(first)
    pids.add(first.hello.pid)
    const r = await first.request<{ task: string; branch: string; worktree: string }>('launch', { title: 'Crash test', prompt: 'Write it.', checkout: repoDir })
    await vi.waitFor(async () => expect(await first.request<{ status: string }>('status', { task: r.task })).toMatchObject({ status: 'idle' }), WAIT)
    pids.add((JSON.parse(readFileSync(paths.appServerPid, 'utf8')) as { pid: number }).pid)
    writeFileSync(join(r.worktree, 'notes.md'), 'by hand\n')

    await expect(first.request('cleanup', { task: r.task })).rejects.toThrow()
    await vi.waitFor(() => expect(() => process.kill(first.hello.pid, 0)).toThrow(), WAIT)
    expect(docOf(r.task)).toMatchObject({ status: 'idle', cleanup: { state: 'intent', deleteBranch: false, forced: false } })
    expect(existsSync(r.worktree)).toBe(true)

    // The next one finishes it before it answers anything.
    const second = await connectSupervisor({ cwd: repoDir, env, bundlePath, ownerId: null })
    clients.push(second)
    pids.add(second.hello.pid)
    const status = await second.request<{ status: string }>('status', { task: r.task })
    expect(status.status).toBe('cleaned-up')

    const tip = git(repoDir, 'rev-parse', r.branch)
    expect(git(repoDir, 'log', '-1', '--format=%s', r.branch)).toBe('Changes at cleanup')
    expect(git(repoDir, 'show', '--name-only', '--format=', r.branch)).toBe('notes.md')
    expect(existsSync(r.worktree)).toBe(false)
    expect(git(repoDir, 'worktree', 'list', '--porcelain')).not.toContain(r.worktree)
    expect(docOf(r.task).cleanup).toMatchObject({ state: 'done', branchTip: tip, branchDeleted: false })
  })
})
