// The bundled Supervisor starts "Codex" itself: CCSCX_CODEX_PATH points at a wrapper around the
// fake-app-server bin, which must get the fixed launch flags (spec §4.3) and run in its own
// process group (spec §2.1). One launched Task runs a Turn and is committed.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ccscxPaths } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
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

const pgid = (pid: number) => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim())

describe('the bundled Supervisor with CCSCX_CODEX_PATH', () => {
  it('starts the app-server with the fixed flags in its own process group and commits a Turn', async () => {
    const repoDir = makeRepo()
    git(repoDir, 'config', 'user.name', 'Repo Person')
    git(repoDir, 'config', 'user.email', 'repo.person@example.invalid')
    const home = shortTempDir()
    const bin = tempDir()
    const wrapper = join(bin, 'codex')
    // The wrapper records its argv and environment, then runs the fake with its script: the
    // Supervisor strips CCSCX_* from the app-server's environment, so the script can't ride on it.
    writeFileSync(
      wrapper,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(bin, 'argv')}'\nenv > '${join(bin, 'env')}'\nCCSCX_FAKE_SCRIPT='${fakeScript}' exec '${process.execPath}' '${fakeBin}' "$@"\n`,
    )
    chmodSync(wrapper, 0o755)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CCSCX_HOME: home,
      CCSCX_CODEX_PATH: wrapper,
      CLAUDE_CODE_MESSAGING_SOCKET: join(bin, 'inbox.sock'),
      CLAUDE_PROJECT_DIR: repoDir,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    }
    delete env.CCSCX_TEST_TIMINGS
    delete env.CCSCX_TEST_CRASH_AT
    const paths = ccscxPaths(home, (await resolveRepo(repoDir)).hash)

    const client = await connectSupervisor({ cwd: repoDir, env, bundlePath, ownerId: 'owner-1' })
    clients.push(client)
    pids.add(client.hello.pid)
    const r = await client.request<{ task: string; branch: string }>('launch', { title: 'Process tracer', prompt: 'Write the file.', checkout: repoDir })

    await vi.waitFor(
      async () => expect(await client.request<{ status: string }>('status', { task: r.task })).toMatchObject({ status: 'idle' }),
      { timeout: 30_000, interval: 50 },
    )
    const appServer = JSON.parse(readFileSync(paths.appServerPid, 'utf8')) as { pid: number }
    pids.add(appServer.pid)

    expect(readFileSync(join(bin, 'argv'), 'utf8').trim().split('\n')).toEqual([
      'app-server',
      '--listen',
      `unix://${paths.appServerSock}`,
      '--disable',
      'hooks',
      '-c',
      'notify=[]',
      '-c',
      'check_for_update_on_startup=false',
    ])
    expect(pgid(appServer.pid)).toBe(appServer.pid)
    expect(pgid(appServer.pid)).not.toBe(pgid(client.hello.pid))
    expect(existsSync(join(paths.home, 'codex-home'))).toBe(true)

    // Spec §9.3: CLAUDE_* and CCSCX_* never reach Codex or its commands; CODEX_HOME does.
    const childEnv = readFileSync(join(bin, 'env'), 'utf8').split('\n').map((l) => l.slice(0, l.indexOf('=')))
    expect(childEnv.filter((k) => /^(CLAUDE|CCSCX)_/.test(k))).toEqual([])
    expect(childEnv).toContain('CODEX_HOME')
    expect(childEnv).toContain('PATH')

    const message = git(repoDir, 'log', '-1', '--format=%B', r.branch)
    expect(message).toMatch(/^Wrote the turn file\n\n[\s\S]*Ccscx-Task: [\s\S]*Ccscx-Outcome: completed\nCodex-Session: /)
    expect(git(repoDir, 'show', '--name-only', '--format=', r.branch)).toBe('turn-1.txt')
  })
})
