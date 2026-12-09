import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { ccscxPaths, registryDir, resolveHome } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import type { TaskDoc } from '../../src/registry/types'
import type { TranscriptFrame } from '../../src/supervisor/transcript-protocol'
import { connectFakeControl } from '../fake-app-server/control'
import { bundlePath, bundleScript, runBundle } from '../helpers/bundle'
import { git, makeRepo, shortTempDir, tempDir } from '../helpers/git'

let fakeBin: string
let fakeScript: string
let restartScript: string
beforeAll(async () => {
  fakeBin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
  fakeScript = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-slow.ts', import.meta.url)))
  restartScript = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-transcript-restart.ts', import.meta.url)))
})

const pidFiles: string[] = []
let follower: ChildProcess | undefined
afterEach(() => {
  follower?.kill('SIGKILL')
  follower = undefined
  for (const file of pidFiles.splice(0)) {
    try {
      process.kill(readPid(file), 'SIGKILL')
    } catch {}
  }
})

const WAIT = { timeout: 10_000, interval: 25 }
const readPid = (file: string) => (JSON.parse(readFileSync(file, 'utf8')) as { pid: number }).pid

async function launch(script: string, timings: { supervisorIdleMs?: number } = {}) {
  const cwd = makeRepo()
  git(cwd, 'config', 'user.name', 'Repo Person')
  git(cwd, 'config', 'user.email', 'repo.person@example.invalid')
  const home = shortTempDir()
  const state = tempDir()
  const wrapper = join(tempDir(), 'codex')
  writeFileSync(wrapper, `#!/bin/sh\nCCSCX_FAKE_SCRIPT='${script}' CCSCX_FAKE_STATE='${state}' exec '${process.execPath}' '${fakeBin}' "$@"\n`)
  chmodSync(wrapper, 0o755)
  const env: NodeJS.ProcessEnv = {
    ...process.env, CCSCX_HOME: home, CCSCX_CODEX_PATH: wrapper,
    CCSCX_TEST_TIMINGS: JSON.stringify(timings),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  }
  delete env.CCSCX_TEST_CRASH_AT
  const repo = await resolveRepo(cwd, env)
  const paths = ccscxPaths(home, repo.hash)
  pidFiles.push(paths.supervisorLock, paths.appServerPid)
  const launched = await runBundle(['launch', '--title', 'Saved Task', '--json', 'Think it over.'], { cwd, env })
  expect(launched.code).toBe(0)
  const { task } = JSON.parse(launched.stdout) as { task: string }
  const doc = () => JSON.parse(readFileSync(join(registryDir(repo.identity, resolveHome(env)), 'tasks', `${task}.json`), 'utf8')) as TaskDoc
  return { cwd, env, paths, state, task, doc }
}

function follow({ cwd, env, task }: Awaited<ReturnType<typeof launch>>) {
  const child = spawn(process.execPath, [bundlePath, 'transcript', task, '--follow', '--json'], { cwd, env })
  follower = child
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text))
  child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
  const done = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, stderr }))
  })
  const frames = (): TranscriptFrame[] => stdout.split('\n').slice(0, -1).map((line) => JSON.parse(line))
  const live = (count = 1) => vi.waitFor(() => expect(frames().filter((frame) => frame.type === 'live')).toHaveLength(count), WAIT)
  return { child, done, frames, live }
}

it('starts an idle Task’s Supervisor and app-server on demand and exits 0 on cleanup', async () => {
  const fixture = await launch(fakeScript, { supervisorIdleMs: 500 })
  const { paths, task } = fixture
  await vi.waitFor(() => {
    expect(existsSync(paths.supervisorLock)).toBe(false)
    expect(existsSync(paths.appServerSock)).toBe(false)
  }, WAIT)

  const stream = follow(fixture)
  await stream.live()
  expect(stream.child.exitCode).toBeNull()
  expect((await runBundle(['cleanup', task, '--yes'], fixture)).code).toBe(0)
  expect(await stream.done).toEqual({ code: 0, stderr: '' })
  const frames = stream.frames()
  expect(frames[0]).toEqual({ type: 'hello', seq: 1, v: 1, task })
  expect(frames).toContainEqual(expect.objectContaining({ type: 'item', kind: 'message', turn: 1, text: 'Thought it over.' }))
  expect(frames.at(-1)).toMatchObject({ type: 'end', reason: 'cleaned-up' })
})

it('backfills Turns 1–2 of five without following, starting a stopped Supervisor on demand', async () => {
  const fixture = await launch(fakeScript, { supervisorIdleMs: 500 })
  const { paths, task, doc } = fixture
  for (let turn = 1; turn <= 5; turn++) {
    await vi.waitFor(() => {
      expect(doc().status).toBe('idle')
      expect(doc().turns.at(-1)).toMatchObject({ n: turn, outcome: 'completed' })
    }, WAIT)
    if (turn < 5) expect((await runBundle(['send', task, `Turn ${turn + 1}.`], fixture)).code).toBe(0)
  }
  await vi.waitFor(() => {
    expect(existsSync(paths.supervisorLock)).toBe(false)
    expect(existsSync(paths.appServerSock)).toBe(false)
  }, WAIT)

  const result = await runBundle(['transcript', task, '--turns', '1-2', '--json'], fixture)
  expect(result).toMatchObject({ code: 0, stderr: '' })
  const frames: TranscriptFrame[] = result.stdout.trim().split('\n').map((line) => JSON.parse(line))
  expect(frames).toEqual([
    { type: 'hello', seq: 1, v: 1, task },
    expect.objectContaining({ type: 'item', kind: 'turn', turn: 1, outcome: 'completed' }),
    expect.objectContaining({ type: 'item', kind: 'message', turn: 1, text: 'Thought it over.' }),
    expect.objectContaining({ type: 'item', kind: 'turn', turn: 2, outcome: 'completed' }),
    expect.objectContaining({ type: 'item', kind: 'message', turn: 2, text: 'Thought it over.' }),
  ])
})

it('refills from saved items and follows the same running Turn after a Supervisor restart', async () => {
  const fixture = await launch(restartScript)
  const { paths, task, doc, state } = fixture
  await vi.waitFor(() => expect(doc()).toMatchObject({
    status: 'running', turns: [{ n: 1, codexTurnId: expect.any(String) }],
  }), WAIT)
  const appServerPid = readPid(paths.appServerPid)
  const supervisorPid = readPid(paths.supervisorLock)
  const fake = await connectFakeControl(join(paths.runDir, 'fake-control.sock'))
  try {
    const stream = follow(fixture)
    await stream.live()
    await fake.release('start streaming')
    const partial = await vi.waitFor(() => {
      const frame = stream.frames().filter((entry) => entry.type === 'append').find((entry) => entry.text === 'Before ')
      expect(frame).toMatchObject({ type: 'append', id: expect.any(String), turn: 1 })
      return frame!
    }, WAIT)

    expect(stream.child.kill('SIGSTOP')).toBe(true)
    try {
      process.kill(supervisorPid, 'SIGTERM')
      await vi.waitFor(async () => {
        expect(existsSync(paths.supervisorLock)).toBe(false)
        expect((await fake.status()).connections).toBe(0)
      }, WAIT)
      await fake.release('while down')
      const saved = join(state, `${encodeURIComponent(doc().codexSessionId!)}.json`)
      await vi.waitFor(() => expect(readFileSync(saved, 'utf8')).toContain('Saved entirely during the gap.'), WAIT)
    } finally {
      stream.child.kill('SIGCONT')
    }

    await stream.live(2)
    expect(readPid(paths.supervisorLock)).not.toBe(supervisorPid)
    expect(readPid(paths.appServerPid)).toBe(appServerPid)
    const frames = stream.frames()
    const gap = frames.findIndex((frame) => frame.type === 'gap')
    expect(gap).toBeGreaterThan(0)
    expect(frames[gap]).toEqual({ type: 'gap', seq: frames[gap - 1]!.seq + 1 })
    expect(frames.slice(gap + 1)).toEqual([
      { type: 'hello', seq: 1, v: 1, task },
      expect.objectContaining({ type: 'item', kind: 'turn', turn: 1, endedAt: null }),
      { type: 'item', kind: 'message', seq: 3, turn: 1, id: partial.id, text: 'Before and during the gap.' },
      expect.objectContaining({ type: 'item', kind: 'message', seq: 4, turn: 1, text: 'Saved entirely during the gap.' }),
      { type: 'live', seq: 5 },
    ])

    await fake.release('after refill')
    await vi.waitFor(() => {
      expect(stream.frames().slice(frames.length)).toContainEqual(expect.objectContaining({
        type: 'item', kind: 'message', turn: 1, text: 'Live again.',
      }))
      expect(doc().status).toBe('idle')
    }, WAIT)
    expect((await runBundle(['cleanup', task, '--yes'], fixture)).code).toBe(0)
    expect(await stream.done).toEqual({ code: 0, stderr: '' })
  } finally {
    fake.close()
  }
})
