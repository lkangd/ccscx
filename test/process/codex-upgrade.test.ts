// The bundled Supervisor finds an idle app-server of another Codex version on its socket (left by
// an older ccscx), stops it by its app-server.pid and starts the pinned one (spec §4.6).
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { CODEX_VERSION } from '../../src/codex/pin'
import { ccscxPaths, registryDir, resolveHome } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import { processStartTime } from '../../src/supervisor/lock'
import { connectSupervisor, type SupervisorClient } from '../../src/supervisor/client'
import { bundlePath, bundleScript } from '../helpers/bundle'
import { git, makeRepo, shortTempDir, tempDir } from '../helpers/git'

let fakeBin: string
beforeAll(async () => {
  fakeBin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
})

const pids = new Set<number>()
const clients: SupervisorClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close()
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
  pids.clear()
})

const readPid = (path: string) => (JSON.parse(readFileSync(path, 'utf8')) as { pid: number }).pid

describe('the bundled Supervisor adopting an old-version app-server', () => {
  it('stops the idle old server by its pid file and runs the Task on the pinned one', async () => {
    const repoDir = makeRepo()
    git(repoDir, 'config', 'user.name', 'Repo Person')
    git(repoDir, 'config', 'user.email', 'repo.person@example.invalid')
    const home = shortTempDir()
    const paths = ccscxPaths(home, (await resolveRepo(repoDir)).hash)
    mkdirSync(paths.runDir, { recursive: true, mode: 0o700 })
    mkdirSync(paths.codexHome, { recursive: true })

    // The old server, detached in its own process group, as an older Supervisor would have left it.
    const old = spawn(process.execPath, [fakeBin, 'app-server', '--listen', `unix://${paths.appServerSock}`, '--fake-version', '0.167.0'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CODEX_HOME: paths.codexHome },
    })
    old.unref()
    pids.add(old.pid!)
    await vi.waitFor(() => expect(existsSync(paths.appServerPid)).toBe(true), { timeout: 10_000, interval: 25 })
    const oldPid = readPid(paths.appServerPid)

    const bin = tempDir()
    const wrapper = join(bin, 'codex')
    writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fakeBin}' "$@"\n`)
    chmodSync(wrapper, 0o755)
    const userHome = tempDir()
    mkdirSync(join(userHome, '.codex'))
    writeFileSync(join(userHome, '.codex', 'auth.json'), '{}')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: userHome,
      CCSCX_HOME: home,
      CCSCX_CODEX_PATH: wrapper,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    }
    delete env.CCSCX_TEST_TIMINGS
    delete env.CCSCX_TEST_CRASH_AT

    const client = await connectSupervisor({ cwd: repoDir, env, bundlePath, ownerId: 'owner-1' })
    clients.push(client)
    pids.add(client.hello.pid)
    const r = await client.request<{ task: string }>('launch', { title: 'After the upgrade', prompt: 'Do it.', checkout: repoDir })

    await vi.waitFor(
      async () => expect(await client.request<{ status: string }>('status', { task: r.task })).toMatchObject({ status: 'idle' }),
      { timeout: 15_000, interval: 50 },
    )
    const newPid = readPid(paths.appServerPid)
    pids.add(newPid)
    expect(newPid).not.toBe(oldPid)
    expect(processStartTime(oldPid)).toBeNull()

    const log = readFileSync(join(paths.logsDir, 'supervisor.log'), 'utf8')
    const events = log.trim().split('\n').map((l) => JSON.parse(l) as { event: string; version?: string })
    expect(events.find((e) => e.event === 'app-server.old-version')).toMatchObject({ version: '0.167.0' })
    expect(events.map((e) => e.event)).toContain('app-server.old-stopped')
    const repo = await resolveRepo(repoDir)
    const doc = JSON.parse(readFileSync(join(registryDir(repo.identity, resolveHome(env)), 'tasks', `${r.task}.json`), 'utf8'))
    expect(doc.codexVersion).toBe(CODEX_VERSION)
  })
})
