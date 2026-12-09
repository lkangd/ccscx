import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { ccscxPaths } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import type { TranscriptFrame } from '../../src/supervisor/transcript-protocol'
import { bundlePath, bundleScript, runBundle } from '../helpers/bundle'
import { git, makeRepo, shortTempDir, tempDir } from '../helpers/git'

let fakeBin: string
let fakeScript: string
beforeAll(async () => {
  fakeBin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
  fakeScript = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-slow.ts', import.meta.url)))
})

const pidFiles: string[] = []
let follower: ChildProcess | undefined
afterEach(() => {
  follower?.kill('SIGKILL')
  follower = undefined
  for (const file of pidFiles.splice(0)) {
    try {
      process.kill((JSON.parse(readFileSync(file, 'utf8')) as { pid: number }).pid, 'SIGKILL')
    } catch {}
  }
})

it('starts an idle Task’s Supervisor and app-server on demand and exits 0 on cleanup', async () => {
  const cwd = makeRepo()
  git(cwd, 'config', 'user.name', 'Repo Person')
  git(cwd, 'config', 'user.email', 'repo.person@example.invalid')
  const home = shortTempDir()
  const wrapper = join(tempDir(), 'codex')
  writeFileSync(wrapper, `#!/bin/sh\nCCSCX_FAKE_SCRIPT='${fakeScript}' exec '${process.execPath}' '${fakeBin}' "$@"\n`)
  chmodSync(wrapper, 0o755)
  const env: NodeJS.ProcessEnv = {
    ...process.env, CCSCX_HOME: home, CCSCX_CODEX_PATH: wrapper,
    CCSCX_TEST_TIMINGS: JSON.stringify({ supervisorIdleMs: 500 }),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  }
  delete env.CCSCX_TEST_CRASH_AT
  const paths = ccscxPaths(home, (await resolveRepo(cwd)).hash)
  pidFiles.push(paths.supervisorLock, paths.appServerPid)
  const launched = await runBundle(['launch', '--title', 'Saved Task', '--json', 'Think it over.'], { cwd, env })
  expect(launched.code).toBe(0)
  const { task } = JSON.parse(launched.stdout) as { task: string }
  await vi.waitFor(() => {
    expect(existsSync(paths.supervisorLock)).toBe(false)
    expect(existsSync(paths.appServerSock)).toBe(false)
  }, { timeout: 10_000 })

  const child = spawn(process.execPath, [bundlePath, 'transcript', task, '--follow', '--json'], { cwd, env })
  follower = child
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text))
  child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  await vi.waitFor(() => expect(stdout).toContain('"type":"live"'), { timeout: 10_000 })
  expect(child.exitCode).toBeNull()
  expect((await runBundle(['cleanup', task, '--yes'], { cwd, env })).code).toBe(0)
  expect(await exited).toBe(0)
  expect(stderr).toBe('')
  const frames: TranscriptFrame[] = stdout.trim().split('\n').map((line) => JSON.parse(line))
  expect(frames[0]).toEqual({ type: 'hello', seq: 1, v: 1, task })
  expect(frames).toContainEqual(expect.objectContaining({ type: 'item', kind: 'message', turn: 1, text: 'Thought it over.' }))
  expect(frames.at(-1)).toMatchObject({ type: 'end', reason: 'cleaned-up' })
})
